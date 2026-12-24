/**
 * When an optional update may be offered.
 *
 * An update closes the app, so it is offered only when the server has said
 * what this person's contests are and none of them is near. No answer hides
 * the offer: it can wait, a contest cannot.
 */
export const QUIET_BEFORE_CONTEST_MS = 2 * 60 * 60 * 1000;

export type OfferContest = {
  start: string;
  end: string | null;
  practice: boolean;
  status: string;
};

/** "clear": offer it. "contest": one is running or near. "unknown": no answer. */
export type OfferRule = "clear" | "contest" | "unknown";

export function offerRule(
  /** Null while the server has not answered, or could not be asked. */
  contests: readonly OfferContest[] | null,
  /** The server's time, never the computer's own clock. */
  nowMs: number,
  /** False until the server has told us its time. */
  clockKnown: boolean
): OfferRule {
  if (!contests) return "unknown";
  let answer: OfferRule = "clear";
  for (const contest of contests) {
    // Practice is always open and its dates mean nothing; archived is over.
    if (contest.practice || contest.status.toLowerCase() === "archived") continue;
    const start = Date.parse(contest.start);
    const end = contest.end === null ? Infinity : Date.parse(contest.end);
    if (!clockKnown || Number.isNaN(start) || Number.isNaN(end)) answer = "unknown";
    else if (nowMs >= start - QUIET_BEFORE_CONTEST_MS && nowMs < end) return "contest";
  }
  return answer;
}
