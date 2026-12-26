import { type EntryAttempts, EntryCancelledError } from "./entry-attempt";
import { getNetworkLockdownAllowlistHost, tauriWindow } from "./support";

/**
 * The end of a practice run: try the network protection, so that a missing
 * permission shows, then give every device control back. The answer is how the
 * trial went, or null in a browser. It never creates a session.
 */
export async function finishPractice(
  attempts: EntryAttempts,
  attempt: number,
  bridge: Window["__TAURI__"]
): Promise<"ok" | "failed" | null> {
  let outcome: "ok" | "failed" | null = null;
  if (bridge) {
    try {
      await attempts.recoverResource(attempt, "practice network lockdown");
      const ok = await attempts.runResource(
        attempt,
        "practice network lockdown",
        () =>
          bridge.core.invoke<boolean>("enable_network_lockdown", {
            allowedDomains: [getNetworkLockdownAllowlistHost()],
          }),
        15000,
        () => bridge.core.invoke<void>("disable_network_lockdown")
      );
      outcome = ok ? "ok" : "failed";
    } catch (error) {
      if (error instanceof EntryCancelledError || !attempts.current(attempt)) throw error;
      outcome = "failed";
    }
    // Always release, a rehearsal must never leave the machine locked down.
    await bridge.core.invoke("disable_network_lockdown").catch(() => {});
  }

  const win = await tauriWindow();
  if (win) {
    await win.setFullscreen(false).catch(() => {});
    await win.setSimpleFullscreen(false).catch(() => {});
    await win.setAlwaysOnTop(false).catch(() => {});
    await win.setDecorations(true).catch(() => {});
  }
  await bridge?.core.invoke("unlock_desktop").catch(() => {});
  await bridge?.core.invoke("disable_keyboard_intercept").catch(() => {});
  return outcome;
}
