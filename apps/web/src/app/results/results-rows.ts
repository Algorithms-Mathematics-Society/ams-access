/**
 * The Results page's rows: every problem with the attempts the server holds.
 *
 * The page read only the session-wide history, which is the newest 200
 * submissions. An accepted problem behind 200 newer attempts on another one
 * read "0 attempts, Not submitted". It now reads history the way the contest
 * room does (`refreshSubmissionHistory`): when the session-wide reply is full,
 * each problem's own history once. A problem that still could not be read is
 * marked `incomplete`, so the page can say so rather than "Not submitted".
 */
import type { SubmissionResult } from "@/lib/proctor-api";
import {
  newSubmissionHistory,
  refreshSubmissionHistory,
  toAttemptRecords,
  type AttemptRecord,
} from "../session/contest/attempt-adapter.ts";

export type ProblemRow = {
  label: string;
  title: string;
  attempts: AttemptRecord[];
  /** Its own history could not be read, or held more than one reply: there
   * may be attempts not shown, so counts and attempt numbers are not exact. */
  incomplete: boolean;
};

export async function resultRows(
  problems: readonly { label: string; title: string }[],
  limit: number,
  list: (problemLabel?: string) => Promise<SubmissionResult[]>
): Promise<ProblemRow[]> {
  const history = newSubmissionHistory();
  // A problem's own reply is a window too: a full one may not be all of it.
  const fullProblems = new Set<string>();
  const submissions = await refreshSubmissionHistory(
    history,
    problems.map((problem) => problem.label),
    limit,
    async (label) => {
      const page = await list(label);
      if (label && page.length >= limit) fullProblems.add(label);
      return page;
    }
  );
  // A fresh history holds at least `limit` rows exactly when the session-wide
  // reply was full, which is when per-problem reads were needed.
  const windowFull = submissions.length >= limit;
  const byProblem = new Map<string, AttemptRecord[]>();
  for (const attempt of toAttemptRecords(submissions)) {
    const group = byProblem.get(attempt.problem_id);
    if (group) group.push(attempt);
    else byProblem.set(attempt.problem_id, [attempt]);
  }
  return problems.map((problem) => ({
    label: problem.label,
    title: problem.title,
    attempts: byProblem.get(problem.label) ?? [],
    incomplete:
      windowFull && (!history.backfilled.has(problem.label) || fullProblems.has(problem.label)),
  }));
}

/** An attempt's heading. Attempt numbers are counted from the rows read, so
 * an incomplete row shows none rather than wrong ones. */
export function attemptHeading(attempt: AttemptRecord, incomplete: boolean, latest = true): string {
  if (!incomplete) return `Attempt ${attempt.attempt_no}`;
  return latest ? "Latest attempt" : "Earlier attempt";
}
