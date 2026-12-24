/**
 * The in-app update, as the page sees it.
 *
 * The native side does the work and decides what may be installed. The page
 * can only say check, download, install and cancel: no command takes a
 * version, an address or a path. An app without these commands (an older
 * build, or a browser) counts as "unavailable", and so does one that never
 * answers.
 */
import { onSetupOpen } from "./setup-open.ts";

const STATES = [
  "unavailable",
  "idle",
  "checking",
  "available",
  "downloading",
  "ready",
  "installing",
  "failed",
] as const;

export type UpdateState = (typeof STATES)[number];

export type UpdateReason =
  | "not_configured"
  | "unsupported_package"
  | "up_to_date"
  | "not_published"
  | "busy_setup"
  | "busy_contest"
  | "busy_restoring"
  | "busy_other"
  | "not_writable"
  | "system_too_old"
  | "no_space"
  | "network"
  | "timeout"
  | "bad_file"
  | "cancelled"
  | "refused"
  | "install_failed";

export type UpdateKind = "nsis" | "msi" | "app" | "appimage";

export type UpdateStatus = {
  state: UpdateState;
  /** A newer app may send one this page does not know. */
  reason: UpdateReason | null;
  current: string;
  version: string | null;
  kind: UpdateKind | null;
  size_bytes: number | null;
  downloaded_bytes: number | null;
};

export type UpdaterBridge = {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  listen: (event: string, handler: (payload: unknown) => void) => Promise<unknown>;
};

export const UNAVAILABLE: UpdateStatus = {
  state: "unavailable",
  reason: null,
  current: "",
  version: null,
  kind: null,
  size_bytes: null,
  downloaded_bytes: null,
};

/** How long each command may take before the page stops waiting for it.
 * `update_install` has none: when it works, the app closes instead. */
const DEADLINE_MS = {
  update_status: 3_000,
  update_check: 45_000,
  update_download: 15_000,
  update_cancel: 5_000,
} as const;

/** Behind the event, in case one is missed. */
const POLL_MS = 3_000;

const text = (value: unknown) => (typeof value === "string" && value ? value : null);
const bytes = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/** What came over the bridge, or null if it is not a status. */
export function readStatus(raw: unknown): UpdateStatus | null {
  const body = raw as Partial<Record<keyof UpdateStatus, unknown>> | null | undefined;
  if (!body || !STATES.includes(body.state as UpdateState)) return null;
  return {
    state: body.state as UpdateState,
    reason: text(body.reason) as UpdateReason | null,
    current: text(body.current) ?? "",
    version: text(body.version),
    kind: text(body.kind) as UpdateKind | null,
    size_bytes: bytes(body.size_bytes),
    downloaded_bytes: bytes(body.downloaded_bytes),
  };
}

/** Downloading, waiting to be installed, or being installed. */
export const updateInProgress = (status: UpdateStatus | null) =>
  status !== null && ["downloading", "ready", "installing"].includes(status.state);

export function createAppUpdater(bridge: UpdaterBridge) {
  let status: UpdateStatus | null = null;
  // Raised by every new action, by Cancel and when setup opens. Work that
  // started under an older number is dropped when it comes back.
  let epoch = 0;
  // Whether the person has asked for this update. Until then a check that
  // failed is not their concern.
  let asked = false;
  // Whether the native side is at work on it, so that its reports count. False
  // between "Update now" and the download command, and again after Cancel.
  let following = false;
  // While the download command is out, "nothing is going on" is old news.
  let starting = false;
  // Counts reports, so an answer sent before a later report cannot undo it.
  let reports = 0;
  let listening = false;
  let cancelling: Promise<unknown> = Promise.resolve();
  let poll: ReturnType<typeof setInterval> | undefined;
  const subscribers = new Set<() => void>();

  function pollWhileNeeded() {
    if (subscribers.size > 0 && following) poll ??= setInterval(() => void ask(), POLL_MS);
    else {
      clearInterval(poll);
      poll = undefined;
    }
  }

  function set(next: UpdateStatus | null) {
    status = next;
    pollWhileNeeded();
    for (const subscriber of subscribers) subscriber();
  }

  /** What the native side said. A field it left out keeps what is known. */
  function take(next: UpdateStatus) {
    following = updateInProgress(next);
    set({
      ...next,
      current: next.current || (status?.current ?? ""),
      version: next.version ?? status?.version ?? null,
      kind: next.kind ?? status?.kind ?? null,
      size_bytes: next.size_bytes ?? status?.size_bytes ?? null,
    });
  }

  const fail = (reason: UpdateReason | null) =>
    take({ ...(status ?? UNAVAILABLE), state: "failed", reason });

  /** The status a command answers with; "timeout" or "error" when it does not. */
  async function call(
    command: keyof typeof DEADLINE_MS
  ): Promise<UpdateStatus | "timeout" | "error"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        bridge.invoke(command).then((raw) => readStatus(raw) ?? ("error" as const)),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), DEADLINE_MS[command]);
        }),
      ]);
    } catch {
      return "error";
    } finally {
      clearTimeout(timer);
    }
  }

  function listen() {
    if (listening) return;
    listening = true;
    // Without the event, the poll carries on alone.
    bridge
      .listen("update-status", (payload) => {
        const next = readStatus(payload);
        // One sent just before Cancel must not bring the progress bar back.
        if (!next || !following) return;
        const about = updateInProgress(next) || next.state === "failed";
        // Anything else may be left over from an earlier try: ask instead.
        if (!about || next.reason === "cancelled") return void ask();
        reports++;
        take(next);
      })
      .catch(() => {});
  }

  /** Read where things stand, unless something newer happens meanwhile. */
  async function ask() {
    const mine = epoch;
    const seen = reports;
    const early = starting;
    const answer = await call("update_status");
    if (mine !== epoch || seen !== reports || (updateInProgress(status) && !following)) return;
    if (typeof answer === "string") {
      if (status === null) set(UNAVAILABLE);
      return;
    }
    if (early && !updateInProgress(answer)) return;
    // "Update cancelled" stays on screen: the native side only says "idle".
    // A check someone else began (before a reload) will not report back here.
    const resting = answer.state === "idle" || answer.state === "checking";
    if (resting && status !== null && !following) return;
    take(resting ? { ...answer, state: "idle" } : answer);
    if (answer.state !== "unavailable") listen();
  }

  /** The first question on every screen that shows an update. */
  async function refresh() {
    await cancelling;
    await ask();
  }

  /** Ask whether the server's version can be installed from here. */
  async function check() {
    if (updateInProgress(status) || status?.state === "checking") return;
    const mine = ++epoch;
    set({ ...(status ?? UNAVAILABLE), state: "checking", reason: null });
    const answer = await call("update_check");
    if (mine !== epoch) return;
    if (typeof answer === "string") fail(answer === "timeout" ? "timeout" : null);
    else take(answer);
  }

  /** "Update now", and "Try again" after a failure. */
  async function start() {
    if (updateInProgress(status) || status?.state === "checking") return;
    asked = true;
    const needsCheck = status?.state !== "available";
    const mine = ++epoch;
    // At once, so a second click finds the work already begun.
    set({
      ...(status ?? UNAVAILABLE),
      state: "downloading",
      reason: null,
      downloaded_bytes: 0,
    });
    listen();
    await cancelling;
    if (mine !== epoch) return;
    if (needsCheck) {
      const answer = await call("update_check");
      if (mine !== epoch) return;
      if (typeof answer === "string") return fail(answer === "timeout" ? "timeout" : null);
      if (answer.state !== "available") return take(answer);
      take({ ...answer, state: "downloading", downloaded_bytes: 0 });
    }
    following = true;
    pollWhileNeeded();
    const seen = reports;
    starting = true;
    const answer = await call("update_download");
    starting = false;
    if (mine !== epoch || seen !== reports) return;
    if (typeof answer !== "string") return take(answer);
    // It may still have started, and must not wait there unseen.
    cancelling = call("update_cancel");
    fail(answer === "timeout" ? "timeout" : null);
  }

  /** Works on screen at once, whatever the native side answers. */
  function cancel() {
    if (!status || !updateInProgress(status) || status.state === "installing") return;
    epoch++;
    following = false;
    set({ ...status, state: "idle", reason: "cancelled", downloaded_bytes: null });
    cancelling = call("update_cancel");
  }

  async function install() {
    if (status?.state !== "ready") return;
    const mine = ++epoch;
    following = false;
    set({ ...status, state: "installing", reason: null });
    // When this works the app closes and there is no answer.
    const answer = await bridge.invoke("update_install").then(readStatus, () => null);
    if (mine !== epoch) return;
    if (!answer || answer.state === "installing") fail("install_failed");
    else take(answer);
  }

  onSetupOpen(() => {
    // Setup sends the cancel itself. Here the steps still to come are
    // dropped, and the next screen that shows an update asks again.
    epoch++;
    following = false;
    asked = false;
    set(null);
  });

  return {
    status: () => status,
    asked: () => asked,
    subscribe(subscriber: () => void) {
      subscribers.add(subscriber);
      pollWhileNeeded();
      return () => {
        subscribers.delete(subscriber);
        pollWhileNeeded();
      };
    },
    refresh,
    check,
    start,
    cancel,
    install,
  };
}

export type AppUpdater = ReturnType<typeof createAppUpdater>;
