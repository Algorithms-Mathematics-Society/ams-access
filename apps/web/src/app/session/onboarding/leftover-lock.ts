import type { LocalReleaseResult } from "../../../lib/release-device-controls.ts";

/**
 * Setup never opens on a computer it has locked itself, unless its page ended
 * after the lock came on (while it waited for the start) and was loaded again.
 * The lock belongs to the app and is still on then, and the checks of this new
 * setup would be refused for that reason, each time.
 *
 * Gives the computer back as Exit setup does. Resolves to false only if that did
 * not work. When nobody answers whether there is a lock, setup goes on as always.
 * One at a time: a second mount of the page waits for the release of the first.
 */
export function createLeftoverLock({
  isEngaged,
  release,
  askMs = 5000,
}: {
  isEngaged: () => Promise<boolean>;
  release: () => Promise<LocalReleaseResult>;
  askMs?: number;
}) {
  let running: Promise<boolean> | null = null;

  async function giveBack() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const engaged = await Promise.race([
      isEngaged().catch(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), askMs);
      }),
    ]);
    clearTimeout(timer);
    return !engaged || (await release()).outcome === "confirmed";
  }

  return function giveBackLeftoverLock(): Promise<boolean> {
    running ??= giveBack().finally(() => {
      running = null;
    });
    return running;
  };
}

/** The native side refused the scan because a session is locked: it has taken
 * nothing, and giving the keyboard back would open the shortcuts of that session. */
export const scanWasRefused = (error: unknown) =>
  /secure session owns desktop controls/i.test(
    error instanceof Error ? error.message : String(error)
  );
