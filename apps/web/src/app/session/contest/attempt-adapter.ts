/**
 * The API's submission shape, in the one the contest room reads.
 *
 * The room was fed `listMySubmissions()` through an `as unknown as` cast. The
 * two types share almost no field names, `uid` vs `id`, `problem_label` vs
 * `problem_id`, `verdict` vs `final_verdict`, so every filter keyed on them
 * matched nothing and the Attempts panel was permanently empty, along with
 * the verdict chips, the question-rail badges, the judging lockout and the
 * late-verdict recovery. TypeScript could not object, because the cast told
 * it not to.
 *
 * Two things the cast was hiding beyond the renames:
 *
 * **Statuses are lowercase on the wire.** `SubmissionStatus` in ams-api is
 * `pending|queued|running|completed|failed`; every check in the room compares
 * against `"QUEUED"`/`"RUNNING"`. Fixing only the field names would have left
 * the judging lockout dead and rendered every un-judged row as an internal
 * error.
 *
 * **`attempt_no` does not exist.** Submissions are contest-scoped server-side
 * and carry no per-problem ordinal, so it is synthesised here, by problem,
 * oldest first.
 */

import type { SubmissionResult, TestcaseResult } from "@/lib/proctor-api";
import type { SubmissionAttemptRecord } from "./submission-state";

/** Wire status → the vocabulary the room speaks. */
export function normalizeStatus(raw: string): string {
  switch (raw.toLowerCase()) {
    case "pending":
    case "queued":
      return "QUEUED";
    case "running":
      return "RUNNING";
    case "completed":
      return "COMPLETED";
    case "failed":
      return "FAILED";
    default:
      // Unknown statuses are *not* mapped to a terminal state. Treating one
      // as finished would show a verdict for a submission still being judged.
      return raw.toUpperCase();
  }
}

/** A submission that has not been judged yet, whatever it is called today. */
export function isPendingStatus(raw: string): boolean {
  const status = normalizeStatus(raw);
  return status === "QUEUED" || status === "RUNNING";
}

export type AttemptRecord = SubmissionAttemptRecord & {
  /** Carried through so the verdict panel can build the per-family breakdown
   * without a second round trip. */
  testcases: TestcaseResult[];
};

/**
 * Adapt a submission list, newest first.
 *
 * `attempt_no` counts from 1 per problem in `created_at` order, so "attempt 3
 * of A" means what a candidate would expect regardless of what they were
 * working on in between.
 */
export function toAttemptRecords(submissions: SubmissionResult[]): AttemptRecord[] {
  const byProblem = new Map<string, SubmissionResult[]>();
  for (const submission of submissions) {
    const label = submission.problem_label ?? "";
    const bucket = byProblem.get(label);
    if (bucket) bucket.push(submission);
    else byProblem.set(label, [submission]);
  }

  const ordinals = new Map<string, number>();
  for (const [, bucket] of byProblem) {
    bucket
      .slice()
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))
      .forEach((submission, index) => ordinals.set(submission.uid, index + 1));
  }

  return submissions
    .map((submission) => ({
      id: submission.uid,
      problem_id: submission.problem_label,
      question_title: null,
      attempt_no: ordinals.get(submission.uid) ?? 1,
      language: submission.language,
      status: normalizeStatus(submission.status),
      final_verdict: submission.verdict,
      score: submission.score,
      total_count: submission.total_count,
      runtime_ms: submission.max_runtime_ms,
      memory_kb: submission.max_memory_kb,
      error_message: submission.error_message ?? null,
      compile_output: submission.compile_output || null,
      source_code: null,
      created_at: submission.created_at,
      started_at: null,
      finished_at: null,
      testcases: submission.testcases ?? [],
    }))
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
}

/**
 * Every submission this session has been told about, by uid.
 *
 * The history endpoint returns a window (the newest 200 at most), so a list
 * built from one reply forgets whatever fell out of it: past the window an
 * accepted problem read as never attempted and attempt numbers stopped
 * counting. Submissions never leave the server, so the room keeps what it has
 * seen and folds each reply in. `backfilled` holds the problems whose own
 * history has been read; see `refreshSubmissionHistory`.
 */
export type SubmissionHistory = {
  rows: Map<string, SubmissionResult>;
  backfilled: Set<string>;
  /** The problem last re-read for a pending row (V-03); the next is the one
   * after it in paper order, so a changing list cannot skip one. */
  lastRecheck: string | null;
  /** Pending rows no read can reach any more: their problem's own reply was
   * full and did not hold them. Not re-read again. */
  unreachable: Set<string>;
};

export function newSubmissionHistory(): SubmissionHistory {
  return { rows: new Map(), backfilled: new Set(), lastRecheck: null, unreachable: new Set() };
}

/**
 * One refresh: the session's newest rows, folded into `history`.
 *
 * `list()` is the session-wide request and `list(label)` the same request
 * narrowed to one problem, each answering at most `limit` rows. A full
 * session-wide reply means older rows may be missing, which is the one time a
 * per-problem read is needed. Then every problem not yet read is read once, in
 * order, one request at a time; whether a per-problem reply is itself full is
 * not looked at. The first read that fails ends the pass, and that problem and
 * the ones after it are read on a later refresh whose session-wide reply is
 * again full, so this cannot become a burst.
 *
 * A remembered row that is still pending and was not in this reply would
 * never change: it is outside the newest rows, and its problem was read once.
 * So when no per-problem read was made above, one problem with such a row is
 * read again, in turn, one request per refresh; the verdict poll's cadence
 * (`shouldPollVerdicts`) keeps refreshing while the row is pending, and the
 * re-reads stop once it settles. A failed re-read is left to the next refresh.
 * A row its own problem's full reply no longer holds cannot be reached by any
 * read, so it is not re-read again; it keeps the last status read.
 *
 * What is left: more than `limit` submissions on a single problem, read after
 * a restart. The API has no way to page past that.
 */
export async function refreshSubmissionHistory(
  history: SubmissionHistory,
  problemLabels: readonly string[],
  limit: number,
  list: (problemLabel?: string) => Promise<SubmissionResult[]>
): Promise<SubmissionResult[]> {
  const fold = (page: SubmissionResult[]) => {
    for (const row of page) history.rows.set(row.uid, row);
  };
  const page = await list();
  fold(page);
  let asked = false;
  if (page.length >= limit) {
    for (const label of problemLabels) {
      if (!label || history.backfilled.has(label)) continue;
      asked = true;
      try {
        fold(await list(label));
      } catch {
        break;
      }
      history.backfilled.add(label);
    }
  }
  if (!asked) {
    const inPage = new Set(page.map((row) => row.uid));
    const waiting = (label: string) =>
      [...history.rows.values()].filter(
        (row) =>
          row.problem_label === label &&
          !inPage.has(row.uid) &&
          !history.unreachable.has(row.uid) &&
          isPendingStatus(row.status)
      );
    const stale = problemLabels.filter((label) => waiting(label).length > 0);
    if (stale.length) {
      const after = problemLabels.indexOf(history.lastRecheck ?? "");
      const label = stale.find((candidate) => problemLabels.indexOf(candidate) > after) ?? stale[0];
      history.lastRecheck = label;
      try {
        const own = await list(label);
        fold(own);
        // A full reply without the row: nothing more can be learned about it.
        if (own.length >= limit) {
          const held = new Set(own.map((row) => row.uid));
          for (const row of waiting(label))
            if (!held.has(row.uid)) history.unreachable.add(row.uid);
        }
      } catch {
        // Tried again on the next refresh.
      }
    }
  }
  return [...history.rows.values()];
}

/**
 * The verdict poll's read: only the problems with a pending row, and only as
 * many of their newest rows as it takes to reach the oldest pending one. A
 * session's full history is up to 200 judged rows with their tests, which is
 * what every two seconds of waiting used to cost.
 *
 * `accepted` are receipts no history reply has included yet; they are the
 * newest of their problem. False when a pending row was not in the reply (the
 * same candidate submitted from another device, or the row is out of reach):
 * the caller then reads the whole history, which knows how to settle those.
 */
export async function refreshPendingSubmissions(
  history: SubmissionHistory,
  accepted: readonly { id: string; problem_id: string }[],
  limit: number,
  list: (problemLabel: string, limit: number) => Promise<SubmissionResult[]>
): Promise<boolean> {
  const rows = [...history.rows.values()];
  const unseen = accepted.filter((receipt) => !history.rows.has(receipt.id));
  const pending = rows.filter(
    (row) => isPendingStatus(row.status) && !history.unreachable.has(row.uid)
  );
  const labels = new Set([
    ...pending.map((row) => row.problem_label ?? ""),
    ...unseen.map((receipt) => receipt.problem_id),
  ]);
  let complete = true;
  for (const label of labels) {
    if (!label) return false;
    const own = pending.filter((row) => row.problem_label === label);
    const oldest = Math.min(...own.map((row) => Date.parse(row.created_at)));
    const fresh = unseen.filter((receipt) => receipt.problem_id === label);
    const newer = rows.filter(
      (row) => row.problem_label === label && Date.parse(row.created_at) >= oldest
    );
    const wanted = Math.min(limit, Math.max(1, newer.length + fresh.length));
    const page = await list(label, wanted);
    for (const row of page) history.rows.set(row.uid, row);
    const held = new Set(page.map((row) => row.uid));
    if (own.some((row) => !held.has(row.uid)) || fresh.some((receipt) => !held.has(receipt.id)))
      complete = false;
  }
  return complete;
}

/**
 * Staff replaced a problem's version, so attempts already judged may be judged
 * again. A read narrowed to the pending ones cannot notice that (see
 * `session_submissions` in ams-api): the next one reads everything, the
 * problems whose older attempts were read once included.
 *
 * False when nothing here has been judged, so there is nothing to ask about.
 */
export function expectRejudge(owner: { fullAt: number | null; history: SubmissionHistory }) {
  if (owner.history.rows.size === 0) return false;
  owner.fullAt = null;
  owner.history.backfilled.clear();
  return true;
}

const sameRow = (a: TestcaseResult, b: TestcaseResult) =>
  a.kind === b.kind &&
  a.testcase_no === b.testcase_no &&
  a.label === b.label &&
  a.verdict === b.verdict &&
  a.runtime_ms === b.runtime_ms &&
  a.memory_kb === b.memory_kb &&
  a.checker_message === b.checker_message &&
  a.stdout_text === b.stdout_text &&
  a.stderr_text === b.stderr_text;
const sameRows = (a: readonly TestcaseResult[], b: readonly TestcaseResult[]) =>
  a.length === b.length && a.every((row, i) => sameRow(row, b[i]));

type ShownAttempt = SubmissionAttemptRecord & { testcases?: TestcaseResult[] };
/** Whether two attempt lists look the same on screen. Every field counts, also
 * one that is added later. */
export function sameAttempts(a: readonly ShownAttempt[], b: readonly ShownAttempt[]): boolean {
  const same = (one: ShownAttempt, other: ShownAttempt) =>
    ([...Object.keys(one), ...Object.keys(other)] as (keyof ShownAttempt)[]).every((key) =>
      key === "testcases"
        ? sameRows(one.testcases ?? [], other.testcases ?? [])
        : one[key] === other[key]
    );
  return a.length === b.length && a.every((one, i) => same(one, b[i]));
}

/** Reuse results from list refreshes without discarding separately polled runs. */
export function mergeAttemptTestResults(
  previous: Record<string, TestcaseResult[]>,
  attempts: AttemptRecord[]
): Record<string, TestcaseResult[]> {
  const next = { ...previous };
  let changed = false;
  for (const attempt of attempts) {
    const cached = previous[attempt.id];
    const incoming = attempt.testcases;
    // Preserve selection in ResultsPanel on equivalent polling snapshots, but
    // publish changes to diagnostics, ordering or any displayed result field.
    if (cached && sameRows(cached, incoming)) continue;
    next[attempt.id] = incoming;
    changed = true;
  }
  // The same object when nothing is new, so that nothing is drawn for it.
  return changed ? next : previous;
}
