/**
 * ICPC and IOI rules, in the candidate's words, and the numbers behind them.
 *
 * Mirrors ams-api `services/scoreboard.py` (`_classic`) and cp-judge
 * `judge.py` (`_ioi`): what is written here is what the board and the judge
 * do. Other contest modes get none of it.
 */

import type { CpQuestionInfo, CpSubtask } from "./components/questions";
import type { SubmissionAttemptRecord } from "./submission-state";

export type ClassicMode = "icpc" | "ioi";
/** The contest's own setting, as the API states it. */
export type ContestScoring = { mode: string; penaltyMinutes: number | null };

/** `scoring_mode` and `penalty_minutes`, from whichever contest route sent
 *  them. Null when the server did not say. */
export function readContestScoring(raw: {
  scoring_mode?: unknown;
  penalty_minutes?: unknown;
}): ContestScoring | null {
  if (typeof raw.scoring_mode !== "string" || !raw.scoring_mode) return null;
  const minutes = raw.penalty_minutes;
  return {
    mode: raw.scoring_mode,
    penaltyMinutes: typeof minutes === "number" && minutes >= 0 ? minutes : null,
  };
}

type Scored = { judge_engine?: string; cp?: Pick<CpQuestionInfo, "scoring"> | null };

/** `confirmed` is false when only a problem said "icpc": ams-api writes that
 *  for an AMS contest too, whose rules differ, so less may be claimed. */
export function classicMode(
  scoring: ContestScoring | null | undefined,
  questions: readonly Scored[]
): { mode: ClassicMode | null; confirmed: boolean } {
  const pick = (mode: string | undefined) => (mode === "icpc" || mode === "ioi" ? mode : null);
  if (scoring) return { mode: pick(scoring.mode), confirmed: true };
  const modes = questions.map((q) => (q.judge_engine === "cp" ? q.cp?.scoring : undefined));
  if (modes.includes("ioi")) return { mode: "ioi", confirmed: true };
  return { mode: modes.includes("icpc") ? "icpc" : null, confirmed: false };
}

export const NOT_AUTO_SUBMITTED =
  "Nothing is submitted automatically when time runs out. Only code you sent with Submit is judged.";

export type ReminderStage = "start" | "ten" | "one";

/** Which reminder is due. None without a deadline, and none after the bell,
 *  which has its own notice. */
export function submitReminderStage(remaining: number | null): ReminderStage | null {
  if (remaining === null || remaining <= 0) return null;
  return remaining <= 60_000 ? "one" : remaining <= 10 * 60_000 ? "ten" : "start";
}

export const submitReminderTitle = (stage: ReminderStage): string =>
  stage === "start"
    ? "Press Submit for every solution you want judged"
    : `Less than ${stage === "ten" ? "10 minutes" : "1 minute"} left. Submit your code now`;

const minutesText = (n: number) => `${n} penalty ${n === 1 ? "minute" : "minutes"}`;

/** One paragraph under a problem. */
export function problemRule(
  mode: ClassicMode,
  confirmed: boolean,
  penaltyMinutes: number | null
): string {
  if (mode === "ioi")
    return "Your best single submission counts for this problem. A later, lower score does not replace it, and points from different submissions are not added together.";
  if (!confirmed)
    return "Only a fully accepted solution solves this problem. Rejected submissions can add penalty time.";
  if (penaltyMinutes === 0)
    return "Only a fully accepted solution counts. Rejected submissions add no penalty in this contest.";
  return `Only a fully accepted solution counts. Once you solve this problem, each rejected submission before that adds ${penaltyMinutes === null ? "penalty time" : minutesText(penaltyMinutes)}. Compile errors are free.`;
}

/** The whole contest's rules, for Contest information. */
export function contestRules(
  mode: ClassicMode,
  confirmed: boolean,
  penaltyMinutes: number | null
): string[] {
  if (mode === "ioi")
    return [
      problemRule(mode, confirmed, penaltyMinutes).replace("this problem", "each problem"),
      "Your total is the sum of your best scores. If totals are equal, reaching the total earlier ranks higher.",
      "Submissions that do not raise your score cost nothing. Compile errors are free.",
    ];
  if (!confirmed) return [problemRule(mode, confirmed, penaltyMinutes)];
  return [
    "Ranking is by problems solved, then by lowest penalty time.",
    `Each solved problem adds the minutes from the contest start to your first accepted submission${
      penaltyMinutes === 0
        ? ". Rejected submissions add no penalty in this contest."
        : `, plus ${penaltyMinutes === null ? "a penalty" : minutesText(penaltyMinutes)} for each rejected submission before it.`
    }`,
    "Problems you do not solve add no penalty. Compile errors are free.",
  ];
}

// ── IOI scores ────────────────────────────────────────────────────────────

export type BestScore = { score: number; attemptNo: number };

/** The best single submission, as the board counts it: judged attempts only,
 *  and the first of equal scores. */
export function bestScore(attempts: readonly SubmissionAttemptRecord[]): BestScore | null {
  let best: BestScore | null = null;
  for (const a of attempts) {
    const verdict = String(a.final_verdict ?? "").toUpperCase();
    if (a.status !== "COMPLETED" || !verdict || verdict === "SE" || verdict === "IE") continue;
    const score = Number.isFinite(a.score) ? Math.max(a.score, 0) : 0;
    if (!best || score > best.score || (score === best.score && a.attempt_no < best.attemptNo))
      best = { score, attemptNo: a.attempt_no };
  }
  return best;
}

/** "163 of 250 points", or "163 points" when the problem's worth is unknown. */
export function outOf(score: number, worth: number | null | undefined): string {
  if (typeof worth === "number" && worth > 0) return `${score} of ${worth} points`;
  return `${score} ${score === 1 ? "point" : "points"}`;
}

export type SubtaskRow = { name: string; points: string; tests: string; rule: string };

const two = (n: number) => String(Math.floor(n * 100 + 1e-7) / 100);

/** The package's groups, in this contest's points. ams-api scales the
 *  package total to the problem's worth, so the rows are scaled the same way. */
export function subtaskRows(cp: CpQuestionInfo, worth: number | null | undefined): SubtaskRow[] {
  const scale = cp.max_score > 0 && typeof worth === "number" ? worth / cp.max_score : 1;
  const testCount = (tests: CpSubtask["tests"]) =>
    typeof tests === "number" ? tests : tests.length;
  const rows = cp.subtasks.map((s, i) => {
    const needs = s.dependencies ?? [];
    const policy =
      s.policy === "each-test"
        ? "Each passed test scores"
        : s.policy === "complete-group"
          ? "All tests must pass"
          : "Not stated";
    return {
      name: s.name || String(i + 1),
      points: s.points === null ? "-" : two(s.points * scale),
      tests: String(testCount(s.tests)),
      rule: needs.length
        ? `${policy}. Judged only if every test in ${needs.length === 1 ? "subtask" : "subtasks"} ${needs.join(", ")} passes`
        : policy,
    };
  });
  // Tests outside every group score one by one.
  const points = cp.subtasks.reduce((sum, s) => sum + (s.points ?? 0), 0);
  const tests = cp.subtasks.reduce((sum, s) => sum + testCount(s.tests), 0);
  if (rows.length && cp.max_score - points > 1e-6 && cp.test_count > tests)
    rows.push({
      name: "Other tests",
      points: two((cp.max_score - points) * scale),
      tests: String(cp.test_count - tests),
      rule: "Each passed test scores",
    });
  return rows;
}

// ── one result ────────────────────────────────────────────────────────────

type Row = { verdict?: string | null; testcase_no?: number };
const isVerdict = (row: Row, code: string) => String(row.verdict ?? "").toUpperCase() === code;

/** A test the judge never ran: an IOI subtask already lost, or one whose
 *  required subtask did not pass. */
export const isSkipped = (row: Row): boolean => isVerdict(row, "SK");

export const SKIPPED_TITLE = "This test was not run.";
export const SKIPPED_NOTE =
  "An earlier test of its subtask failed, or a subtask it depends on did not pass, so it could not earn points. This is normal and needs no help.";

/** How many tests passed, out of the problem's real test count. An ICPC judge
 *  stops at the first failure, so the rows alone say "2/3" of a 50 test set. */
export function passedTests(
  mode: ClassicMode,
  rows: readonly Row[],
  totalCount: number | null | undefined
): string {
  const passed = rows.filter((row) => isVerdict(row, "AC")).length;
  const total = Math.max(totalCount ?? 0, rows.length);
  if (mode === "ioi") {
    const skipped = rows.filter(isSkipped).length;
    return `${passed} of ${total} tests passed${skipped ? `, ${skipped} not run` : ""}`;
  }
  if (passed === rows.length || total > rows.length)
    return passed === total
      ? `${passed} of ${total} tests passed`
      : `${passed} of ${total} tests passed, then judging stopped`;
  // An older server without the count: do not present the rows as the total.
  return totalCount
    ? `${passed} of ${total} tests passed`
    : `${passed} ${passed === 1 ? "test" : "tests"} passed before the first failure`;
}

/** The statement's example behind one judged test, or null for a hidden test.
 *  By test number, because a package's samples need not be its first tests. */
export function sampleOfTest<T>(
  row: Row,
  sampleTests: readonly number[],
  examples: readonly T[] | null | undefined
): T | null {
  if (!examples || examples.length !== sampleTests.length) return null;
  return examples[sampleTests.indexOf(row.testcase_no ?? -1)] ?? null;
}
