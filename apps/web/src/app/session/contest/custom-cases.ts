/**
 * The candidate's own test cases, for one problem.
 *
 * Pure, so it can be tested without a DOM. The rules here exist because the
 * judge refuses some shapes and a candidate should learn that at the desk
 * rather than after a round trip:
 *
 * * An empty list cannot be sent. The API reads a present `custom_cases` key
 *   as "run only these", and an empty one as a client bug, so Run Custom
 *   stays disabled rather than producing a 422.
 * * A case with no input at all is dropped. It is almost always a half-typed
 *   row, and sending it costs a sandbox start to print nothing.
 * * Expected output is optional, and the distinction is load-bearing: absent
 *   means "just show me the output", present (even empty) means "judge it".
 */

export type CustomCase = {
  id: string;
  input: string;
  /** null means unjudged. "" is a legitimate expected output. */
  expected: string | null;
};

/** The cap the API enforces. Mirrored here so the UI can stop before the 422. */
export const MAX_CUSTOM_CASES = 20;

export function newCase(): CustomCase {
  return {
    id: `case-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    input: "",
    expected: null,
  };
}

/** Cases worth sending: anything with actual input. */
export function sendable(cases: CustomCase[]): CustomCase[] {
  return cases.filter((c) => c.input.length > 0);
}

/** Something is typed in it, so removing it loses work. */
export function hasContent({ input, expected }: CustomCase): boolean {
  return Boolean(input.trim() || expected?.trim());
}

export function canRun(cases: CustomCase[]): boolean {
  return sendable(cases).length > 0;
}

/** The wire shape. Labels are positional so a result can be matched back. */
export function toWire(cases: CustomCase[]): { label: string; input: string; expected?: string }[] {
  return sendable(cases).map((c, index) => ({
    label: `Case ${index + 1}`,
    input: c.input,
    // Only send `expected` when the candidate asked for a verdict. Sending
    // "" instead would silently judge every case against empty output.
    ...(c.expected === null ? {} : { expected: c.expected }),
  }));
}

export type SentCase = ReturnType<typeof toWire>[number];

/**
 * The input (and expected output) to show beside each row of a custom run.
 *
 * `TestcaseOut` carries neither, so the pane joins rows to cases by the
 * positional label. It joined against the cases as they are now: delete the
 * first case after a run and the old "Case 1" output sat beside what used to be
 * the second case's input. `sent` is what that run was actually given, kept
 * with the run; the present cases are only a fallback for a run with no record.
 */
export function ranCaseExamples(sent: SentCase[] | null | undefined, current: CustomCase[]) {
  return (sent ?? toWire(current)).map((c) => ({
    label: c.label,
    input: c.input,
    // Absent means they never asked for a verdict, so there is nothing to
    // expect. Left undefined rather than "", which would render an empty
    // Expected block.
    output: c.expected,
  }));
}

/** Whether the cases on screen are no longer the ones the run was given. */
export function casesChangedSinceRun(
  sent: SentCase[] | null | undefined,
  current: CustomCase[]
): boolean {
  return Boolean(sent) && JSON.stringify(sent) !== JSON.stringify(toWire(current));
}
