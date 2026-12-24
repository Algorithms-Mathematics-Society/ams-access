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

/** The names under which GitHub shows the jobs of a workflow, one for each computer of a matrix. */
export function checkNamesOf(workflow) {
  return [...jobsOf(workflow)].flatMap(([id, job]) => {
    const name = job.match(/^ {4}name: (.+)$/m)?.[1] ?? id;
    const key = name.match(/\$\{\{ matrix\.([\w-]+) \}\}/);
    if (key === null) return [name];
    const values = [...job.matchAll(new RegExp(`^ {10}- ${key[1]}: (.+)$`, "gm"))];
    if (values.length === 0) throw new Error(`no matrix values for the job ${id}`);
    return values.map((value) => name.replace(key[0], value[1]));
  });
}
