// Reads the workflows of this repository for the tests and the release gate.
//
// They are written by hand with one fixed indentation. Reading that needs no
// YAML package, and the tests fail when a file stops fitting.

/** `job name -> its text`, comments left out. */
export function jobsOf(workflow) {
  const body = workflow.replace(/^\s*#.*\n/gm, "").split(/^jobs:\n/m)[1];
  const parts = body.split(/^ {2}([\w-]+):\n/m).slice(1);
  return new Map(parts.flatMap((name, i) => (i % 2 ? [] : [[name, parts[i + 1]]])));
}

/** The text of every step, in order. */
export const stepTextsOf = (job) => job.split(/^ {6}- /m).slice(1);

/** `step name -> its text`, in order. */
export function stepsOf(job) {
  return new Map(
    stepTextsOf(job).map((step) => [step.match(/^name: (.+)/)?.[1] ?? step.split("\n")[0], step])
  );
}
