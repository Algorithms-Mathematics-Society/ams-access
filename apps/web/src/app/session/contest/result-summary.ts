/** A testcase subset is evidence, not an authoritative overall verdict. */
const WORDS: Record<string, string> = {
  AC: "Accepted",
  WA: "Wrong answer",
  CE: "Compile error",
  RE: "Runtime error",
  TLE: "Time limit exceeded",
  MLE: "Memory limit exceeded",
  OLE: "Output limit exceeded",
  PE: "Presentation error",
  ILE: "Idleness limit exceeded",
};
/** Under a Run the judge could not finish. Nothing was submitted, so there is
 *  no attempt to count and nothing to ask an invigilator about. */
export const RUN_FAILED_NOTE =
  "The judge could not finish this run. Nothing was submitted and nothing counts against you. Run your code again.";

/** The headline of a Run that passed. "Accepted" is the word for a submission,
 * and a candidate who reads it under a Run may never press Submit.
 * `neverSubmitted` is only true once the list of attempts was read: telling
 * someone who did submit otherwise could cost a needless second attempt. */
export function runPassedTitle(run: {
  customRun: boolean;
  noSamples: boolean;
  neverSubmitted: boolean;
}) {
  const passed = run.customRun
    ? "Your tests passed."
    : run.noSamples
      ? "This run passed."
      : "Samples passed.";
  return `${passed} ${run.neverSubmitted ? "Not submitted yet." : "A run is not a submission."}`;
}

/**
 * `failureNote` is what to say when judging never completed: the server's own
 * sentence for a FAILED submission (`error_message`: it was not counted, submit
 * again), or `RUN_FAILED_NOTE` under a Run. The client's fallback used to tell
 * the candidate to ask before resubmitting because it "may count as another
 * attempt", the opposite of what the server says about that same row.
 */
export function resultSummary(
  verdict: string | null | undefined,
  compileFailed = false,
  failureNote?: string | null
) {
  const code = String(verdict ?? "")
    .trim()
    .toUpperCase();
  if (["SE", "IE", "FAILED"].includes(code))
    return {
      title: "Judging could not be completed",
      tone: "unknown" as const,
      explanation:
        failureNote?.trim() ||
        "This is not a verdict that your code is wrong. Keep your work and check the result again. If it stays like this, ask an invigilator.",
    };
  if (["QUEUED", "PENDING", "RUNNING"].includes(code))
    return {
      title: "Judging in progress",
      tone: "unknown" as const,
      explanation:
        "No final verdict is available yet. Passing individual checks does not confirm the overall result.",
    };
  const known = WORDS[code];
  if (known)
    return {
      title: known,
      tone: code === "AC" ? ("success" as const) : ("failure" as const),
      explanation:
        code === "RE"
          ? "The judge reported a runtime error for this attempt. Passed checks do not override the overall verdict; review the available diagnostics."
          : "",
    };
  if (compileFailed)
    return {
      title: "Compile error",
      tone: "failure" as const,
      explanation: "Review the compiler diagnostics for this attempt.",
    };
  return {
    title: "Overall verdict unavailable",
    tone: "unknown" as const,
    explanation:
      "The available checks do not establish the overall result. Check again or ask an invigilator; do not assume the code passed or failed.",
  };
}

export function candidateCheckFailed(verdict: string | null | undefined): boolean {
  return ["WA", "RE", "CE", "TLE", "MLE", "OLE", "PE", "ILE", "FAIL"].includes(
    String(verdict ?? "")
      .trim()
      .toUpperCase()
  );
}

/** One judged row as ams-api sends it (`TestcaseOut`: `testcase_no`,
 *  `checker_message`), read with the names the room used before ams-api so a
 *  stored row still renders. */
type JudgedRow = {
  verdict?: string | null;
  testcase_no?: number | null;
  checker_message?: string | null;
  [legacy: string]: unknown;
};

/** The first row the candidate's code failed. A row with no verdict (an
 *  output-only custom case, a row not judged yet) is not a failure. */
export function firstFailedTest<T extends JudgedRow>(tests: readonly T[] | null | undefined) {
  return tests?.find((row) => candidateCheckFailed(row.verdict)) ?? null;
}

export function failedTestTitle(row: JudgedRow): string {
  const number = row.testcase_no ?? row.test_number;
  return row.hidden || row.is_hidden
    ? `Hidden test ${number ?? ""} failed`
    : `Test ${number ?? "?"} failed`;
}

/** The judge's comment on a row, or "" when it sent none. */
export function failedTestNote(row: JudgedRow): string {
  const note = row.checker_message || row.message || row.status_message || row.error;
  return typeof note === "string" ? note : "";
}

/** The points an IOI attempt earned, or null when the value is not a score.
 *  Two places at most, cut and never rounded up: a shown score must not
 *  reach a figure the real one did not (99.995 is not "100 points"). */
export function pointsLabel(points: unknown): string | null {
  if (typeof points !== "number" || !Number.isFinite(points) || points < 0) return null;
  // The epsilon is for scores that are exact in decimal and not in binary:
  // 0.29 * 100 is 28.999999999999996, and must still read 0.29.
  const shown = Math.floor(points * 100 + 1e-7) / 100;
  if (shown === 0 && points > 0) return "less than 0.01 points";
  return `${shown} ${shown === 1 ? "point" : "points"}`;
}
