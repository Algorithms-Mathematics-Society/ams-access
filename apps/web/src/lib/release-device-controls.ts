import type { RestoreStatus } from "@ams/api-client";

export type ReleaseStep = {
  id: string;
  label: string;
  state: "confirmed" | "failed" | "unknown";
};
export type LocalReleaseResult = {
  outcome: "confirmed" | "partial" | "unknown" | "browser";
  steps: ReleaseStep[];
  restoreStatus: RestoreStatus | null;
};
type NativeBridge = NonNullable<Window["__TAURI__"]>;

/** Each deadline bounds presentation only; it never cancels a native command. */
export function createDeviceRelease(getBridge: () => NativeBridge | undefined, stepMs = 1000) {
  let active: Promise<LocalReleaseResult> | null = null;
  return function release(): Promise<LocalReleaseResult> {
    if (active) return active;
    const outstanding: Promise<unknown>[] = [];
    const run = async (): Promise<LocalReleaseResult> => {
      const bridge = getBridge();
      if (!bridge) return { outcome: "browser", steps: [], restoreStatus: null };
      const steps: ReleaseStep[] = [];
      async function attempt<T>(
        id: string,
        label: string,
        work: () => Promise<T>,
        budgetMs = stepMs
      ): Promise<T | undefined> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const native = Promise.resolve().then(work);
        // Retain even timed-out work so Retry cannot issue conflicting duplicate calls.
        outstanding.push(native.catch(() => undefined));
        const result = await Promise.race([
          native.then(
            (value) => ({ state: "confirmed" as const, value }),
            () => ({ state: "failed" as const })
          ),
          new Promise<{ state: "unknown" }>((resolve) => {
            timer = setTimeout(() => resolve({ state: "unknown" }), budgetMs);
          }),
        ]);
        clearTimeout(timer);
        steps.push({ id, label, state: result.state });
        return "value" in result ? result.value : undefined;
      }
      // Platform is needed because simple fullscreen is macOS-only. Failure to
      // identify it is not a passed check; still attempt its independent release.
      const platform = await attempt("platform", "Platform verification", () =>
        bridge.core.invoke<{ os: string }>("get_platform")
      );
      if (!platform || !["windows", "linux", "macos"].includes(platform.os)) {
        steps[steps.length - 1].state = "unknown";
      }
      const win = () => bridge.window.getCurrentWindow();
      await attempt("fullscreen", "Fullscreen", () => win().setFullscreen(false));
      if (
        !platform ||
        !["windows", "linux", "macos"].includes(platform.os) ||
        platform.os === "macos"
      ) {
        await attempt("simple-fullscreen", "macOS fullscreen", () =>
          win().setSimpleFullscreen(false)
        );
      }
      await attempt("topmost", "Window priority", () => win().setAlwaysOnTop(false));
      await attempt("decorations", "Window controls", () => win().setDecorations(true));
      // unlock_desktop does the whole native restore and has 20 s for it (on
      // Linux several programs per shortcut), so a shorter wait reports a slow
      // success as "not verified" (a Mac takes about 1.3 s). After it,
      // disable_keyboard_intercept waits for the same native lock and finds the
      // work done, so both share one allowance.
      const inputLimit = stepMs * 22;
      const inputBegan = performance.now();
      await attempt(
        "desktop",
        "Desktop settings",
        () => bridge.core.invoke("unlock_desktop"),
        inputLimit
      );
      await attempt(
        "keyboard",
        "Keyboard controls",
        () => bridge.core.invoke("disable_keyboard_intercept"),
        Math.max(stepMs, inputLimit - (performance.now() - inputBegan))
      );
      // The network helper has 8 s for its commands (several programs in a
      // row), so one second reported a slow computer's clean exit as unverified.
      await attempt(
        "network",
        "Network restrictions",
        () => bridge.core.invoke("disable_network_lockdown"),
        stepMs * 12
      );
      const status = await attempt("verification", "Restoration verification", () =>
        bridge.core.invoke<RestoreStatus>("get_lockdown_restore_status")
      );
      const validStatus =
        status &&
        typeof status.pending === "boolean" &&
        Array.isArray(status.items) &&
        status.items.every(
          (item) => item && typeof item.label === "string" && typeof item.fix_command === "string"
        );
      const restoreStatus = validStatus ? status : null;
      if (!restoreStatus) steps[steps.length - 1].state = "unknown";
      const incomplete =
        steps.some((step) => step.state !== "confirmed") || !restoreStatus || restoreStatus.pending;
      return {
        outcome: !incomplete
          ? "confirmed"
          : steps.some((step) => step.state === "failed") || restoreStatus?.pending
            ? "partial"
            : "unknown",
        steps,
        restoreStatus,
      };
    };
    const current = run();
    active = current;
    // A timeout returns an actionable unknown result while the native work stays
    // owned. Clear only once every native operation has really settled.
    void current.then(
      async () => {
        await Promise.all(outstanding);
        if (active === current) active = null;
      },
      () => {
        if (active === current) active = null;
      }
    );
    return current;
  };
}

const releaseNative = createDeviceRelease(() =>
  typeof window === "undefined" ? undefined : window.__TAURI__
);
let lastRelease: LocalReleaseResult | null = null;
export function getLastReleaseResult(): LocalReleaseResult | null {
  return lastRelease;
}
export async function releaseDeviceControls(): Promise<LocalReleaseResult> {
  const result = await releaseNative();
  lastRelease = result;
  return result;
}

/** Desktop verification does not cover network or window failures. */
export function releaseRestoreStatus(result: LocalReleaseResult): RestoreStatus | null {
  if (result.outcome === "confirmed" || result.outcome === "browser") return null;
  return {
    pending: true,
    items: [
      ...(result.restoreStatus?.items ?? []),
      ...result.steps
        .filter((step) => step.state !== "confirmed")
        .map((step) => ({
          label: `${step.label}: ${step.state === "failed" ? "could not be restored" : "not verified"}`,
          fix_command: "",
        })),
    ],
  };
}

/** The address that exitToHome and the exam room send the student to Home with. */
export const recoveryIsPending = () =>
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("restore") === "pending";

/** True while Settings has the notice that some of the computer's settings are
 * still changed. It is on the page "Permissions", so Settings opens there. */
export function opensOnRestoreNotice(): boolean {
  return lastRelease ? releaseRestoreStatus(lastRelease) !== null : recoveryIsPending();
}
