export type NetworkHelperProgress = {
  phase: "checking" | "installing" | "pass" | "warn";
  message: string;
};

type HelperOptions = {
  invoke: (command: string) => Promise<unknown>;
  signal: AbortSignal;
  onProgress: (progress: NetworkHelperProgress) => void;
};

// This is the native informational worker's admission error, not evidence
// that the daemon is missing. Retry only this known transient failure.
const BUSY = "Device checks are busy. Retry shortly.";
const READY = "Network lockdown helper ready";
const UPDATE =
  "AMS Access brings a newer network helper with repairs. Enter the administrator password to update it, or cancel to keep the one you have";
const KEPT = "Network lockdown helper ready. It was not updated, and you can continue with it.";

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error ?? "helper check failed");
}

const GO_ON = ", or continue with warning.";
/** Each part of a native error, and what to tell the candidate. The first match counts. */
const REASONS = {
  admin_auth_cancelled: `Administrator approval was cancelled. Retry when you are ready${GO_ON}`,
  admin_auth_failed:
    "Administrator approval failed. Check the credentials or ask an organizer for help, then retry.",
  helper_account_refused: `This Mac account may not use the network helper. Ask an organizer${GO_ON}`,
  pkexec_not_available: `Administrator authorization is unavailable. Ask an organizer to install the helper${GO_ON}`,
  systemd_not_available: `The required system service manager is unavailable. Ask an organizer for a supported installation${GO_ON}`,
  "helper_(binary|unit)_missing":
    "This app package is missing network helper files. Ask an organizer for a complete supported package.",
  "helper_startup_timeout|socket not ready":
    "The network helper was installed but did not become ready. Retry, or ask an organizer to check the service.",
  helper_install_unanswered: `The administrator approval prompt may still be open. Answer it, then retry the connection check${GO_ON}`,
  "installation is already running":
    "Another network helper installation is still running. Wait for it to finish, then retry.",
};

export function networkHelperFailureMessage(error: unknown): string {
  const message = errorMessage(error);
  if (message === BUSY) return "Device checks are still busy. Retry the connection check.";
  for (const [part, reason] of Object.entries(REASONS)) if (message.match(part)) return reason;
  return `Could not verify the network lockdown helper. Retry the connection check${GO_ON}`;
}

// A native call that never answers must not hold the stage on its spinner.
// The deadline ends the wait, not the native work: a prompt left open can
// still be answered, and Retry then finds the helper running.
const PROBE_MS = 10_000;
const INSTALL_MS = 30_000;
const UNANSWERED = "helper_install_unanswered";
// An installation the deadline stopped waiting for, so Retry waits on that
// same prompt (answered late or still open) instead of opening a second one.
const installs = new WeakMap<object, Promise<unknown>>();
// Asked once: whoever keeps the old helper is not asked again on Retry.
const updateDeclined = new WeakSet<object>();

function bounded<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Prepare the daemon using strict bridge results. Only a measured `false`
 * authorizes installation; busy, failed and malformed responses never do.
 * Cancellation cannot stop an already launched native installer, but it stops
 * further probes, installation attempts and UI updates after leaving the stage.
 */
export async function ensureNetworkHelper({
  invoke,
  signal,
  onProgress,
}: HelperOptions): Promise<boolean> {
  // AbortSignal.throwIfAborted is unavailable in the earliest supported macOS WebKit.
  const assertActive = () => {
    if (signal.aborted) throw new Error("Helper check cancelled");
  };
  const update = (progress: NetworkHelperProgress) => {
    if (!signal.aborted) onProgress(progress);
  };
  const checkRunning = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      assertActive();
      try {
        const running = await bounded(invoke("network_helper_running"), PROBE_MS, "timeout");
        assertActive();
        if (typeof running !== "boolean") throw new Error("Invalid helper status");
        return running;
      } catch (error) {
        if (signal.aborted || errorMessage(error) !== BUSY || attempt === 2) throw error;
        update({ phase: "checking", message: "Device checks are busy. Retrying helper check…" });
        await waitForRetry(250 * (attempt + 1), signal);
      }
    }
    throw new Error("Helper check attempts exhausted");
  };

  try {
    assertActive();
    const platform = (await bounded(invoke("get_platform"), PROBE_MS, "timeout")) as {
      os?: unknown;
    } | null;
    assertActive();
    if (platform?.os === "windows") return true;
    if (platform?.os !== "macos" && platform?.os !== "linux") {
      throw new Error("Unknown platform");
    }
    update({ phase: "checking", message: "Checking network lockdown helper" });
    const running = await checkRunning();
    // A helper that works but is older than this app. Not knowing counts as
    // current: it works, and a password for nothing would only worry people.
    const outdated =
      running &&
      platform.os === "linux" &&
      !updateDeclined.has(invoke) &&
      (await bounded(invoke("network_helper_outdated"), PROBE_MS, "timeout").catch(() => false)) ===
        true;
    if (running && !outdated) {
      update({ phase: "pass", message: updateDeclined.has(invoke) ? KEPT : READY });
      return true;
    }

    assertActive();
    update({
      phase: "installing",
      message: outdated ? UPDATE : "Administrator approval requested",
    });
    let install = installs.get(invoke);
    if (!install) {
      install = invoke("install_network_helper").finally(() => installs.delete(invoke));
      installs.set(invoke, install);
    }
    try {
      await bounded(install, INSTALL_MS, UNANSWERED);
    } catch (error) {
      // An open prompt has to be answered first. After any other failure the
      // old helper is still in place: go on with it, if it still answers.
      if (!outdated || errorMessage(error) === UNANSWERED) throw error;
      updateDeclined.add(invoke);
      if (!(await checkRunning())) throw error;
      update({ phase: "pass", message: KEPT });
      return true;
    }
    assertActive();
    const ready = await checkRunning();
    update({
      phase: ready ? "pass" : "warn",
      message: ready ? READY : "Network lockdown helper unavailable",
    });
    return ready;
  } catch (error) {
    if (signal.aborted) return false;
    update({
      phase: "warn",
      message: networkHelperFailureMessage(error),
    });
    return false;
  }
}
