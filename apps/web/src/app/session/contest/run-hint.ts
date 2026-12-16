/** The results panel's text before anything has run or been submitted.
 *
 * A statement with no worked examples (an interactive cp problem) may still
 * have tests the package marks as samples (`cp.sample_tests`): a Run then
 * shows only those (ams-api participant.py `_sample_only`). With none, a Run
 * shows the verdict of the hidden tests. */
export function emptyRunHint({
  custom,
  showRun,
  noExamples,
  sampleTests,
}: {
  custom: boolean;
  showRun: boolean;
  /** The statement shows no worked examples. */
  noExamples: boolean;
  /** How many tests the package marks as samples (`cp.sample_count`). */
  sampleTests: number;
}): string {
  if (custom) return "Run your custom cases to see their output.";
  if (!showRun) return "Nothing submitted for this problem yet.";
  if (!noExamples) return "Run your code to check it against the sample cases.";
  if (sampleTests > 0)
    return "This problem shows no examples. Run checks your code against its sample tests and is not a submission; Submit to score.";
  return "This problem has no sample tests. Run checks your code against the hidden tests and is not a submission; Submit to score.";
}
