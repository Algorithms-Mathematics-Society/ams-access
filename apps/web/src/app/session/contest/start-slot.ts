/**
 * Each candidate's own moment in the first seconds of a contest.
 *
 * Everyone in the waiting room is let in by the same second, and 5,000 of
 * them asking the server at once is more than it can answer. Setup therefore
 * draws one moment in the first 15 seconds and leaves it here for the room.
 * It is a time and not a duration: someone who arrives or restarts after it
 * has nothing left to wait for, and nobody can wait twice.
 */
const START_KEY = "ams_contest_start";
export const START_SPREAD_MS = 15_000;

type ContestStart = {
  contestId: string;
  /** Server time, epoch ms. Null when the start is not known: no wait. */
  turnAt: number | null;
  /** The server told setup that this contest is not a team round. */
  solo: boolean;
};

export function noteStart(contestId: string, startsAt: string | undefined, solo: boolean): void {
  const turnAt = Date.parse(startsAt ?? "") + Math.random() * START_SPREAD_MS;
  try {
    sessionStorage.setItem(START_KEY, JSON.stringify({ contestId, turnAt, solo }));
  } catch {
    // Without the note the room enters as it always did.
  }
}

export function readStart(contestId: string): ContestStart | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(START_KEY) ?? "null");
    return saved?.contestId === contestId ? saved : null;
  } catch {
    return null;
  }
}

/** How long is left until this candidate's moment, by the server's clock. */
export function startWaitMs(start: ContestStart | null, nowMs: number): number {
  const left = (start?.turnAt ?? 0) - nowMs;
  // Further away than the spread is not this start: a practice contest, whose
  // times mean nothing, or a clock that moved. The slack is for a room that
  // opened a moment before the server's second.
  return left > 0 && left <= START_SPREAD_MS + 2_000 ? Math.min(left, START_SPREAD_MS) : 0;
}
