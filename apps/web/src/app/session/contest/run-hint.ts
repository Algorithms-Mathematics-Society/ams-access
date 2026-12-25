/** The results panel's text before anything has run or been submitted.
 *
 * A statement with no worked examples (an interactive cp problem) may still
 * have tests the package marks as samples (`cp.sample_tests`): a Run then
 * shows only those (ams-api participant.py `_sample_only`). With none, a Run
 * shows the verdict of the hidden tests: all of them from cxxprobe, the first
 * one from cp-judge (judge.py `_icpc`, `samples_only`). */
export function emptyRunHint({
  custom,
  showRun,
  noExamples,
  sampleTests,
  cp = false,
  attemptsKnown = true,
}: {
  custom: boolean;
  showRun: boolean;
  /** The statement shows no worked examples. */
  noExamples: boolean;
  /** How many tests the package marks as samples (`cp.sample_count`). */
  sampleTests: number;
  /** A Polygon problem: with no sample tests, cp-judge runs test 1 only. */
  cp?: boolean;
  /** False while a submission may exist that this list does not show. */
  attemptsKnown?: boolean;
}): string {
  if (custom) return "Run your custom cases to see their output.";
  if (!showRun)
    return attemptsKnown
      ? "Nothing submitted for this problem yet."
      : "No submission of this problem is confirmed yet.";
  if (!noExamples) return "Run your code to check it against the sample cases.";
  if (sampleTests > 0)
    return "This problem shows no examples. Run checks your code against its sample tests and is not a submission; Submit to score.";
  if (cp)
    return "This problem has no sample tests. Run checks your code on the first test only and is not a submission; Submit to have every test judged.";
  return "This problem has no sample tests. Run checks your code against the hidden tests and is not a submission; Submit to score.";
}
