/**
 * A session the server closed at the contest's end, in a contest that is
 * running again (it was extended, or ended by mistake and rescheduled).
 *
 * The heartbeat keeps such a session alive but does not reopen it: it stays
 * `abandoned`, and the server refuses its submissions and drafts. Entering
 * the contest again reopens it, and the entry request is idempotent for the
 * attempt the room already holds, so the room replays that request instead
 * of sending the candidate back through setup. Until the session is active
 * again the editor stays locked: unlocking on the clock alone gave a Submit
 * button that could only fail.
 */
export type ReopenState = "idle" | "reopening" | "failed";

type Live = { status: string; phase: string };

/** Follows each heartbeat reply. One replay at a time; a failure is retried
 * by the next reply that still reports the session closed. */
export function createSessionReopener(onChange: (state: ReopenState) => void) {
  let state: ReopenState = "idle";
  let inFlight = false;
  const set = (next: ReopenState) => {
    if (next === state) return;
    state = next;
    onChange(next);
  };
  return function follow(live: Live, replay: () => Promise<{ status: string }>): void {
    if (live.status !== "abandoned" || live.phase !== "running") {
      if (!inFlight) set("idle");
      return;
    }
    if (inFlight) return;
    inFlight = true;
    if (state === "idle") set("reopening");
    void replay()
      .then(
        (session) => set(session.status === "active" ? "idle" : "failed"),
        () => set("failed")
      )
      .finally(() => {
        inFlight = false;
      });
  };
}

export function reopenNotice(state: ReopenState): string | null {
  if (state === "idle") return null;
  return state === "reopening"
    ? "The contest is running again. Reconnecting your session. Your code is saved on this device."
    : "The contest is running again, but your session could not be reopened yet. AMS Access keeps trying every minute. To rejoin now, choose Leave workspace and enter the contest again from Home. Your code is saved on this device.";
}
