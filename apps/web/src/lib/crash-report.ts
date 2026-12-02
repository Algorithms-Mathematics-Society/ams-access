/** What a candidate can read out, and what an engineer can act on, from a
 * crash that has no other trace. The screen only had "Something went wrong",
 * so a live round cost an hour of guessing at a stack nobody could see.
 *
 * Pure, and exported on its own, so the shape is tested rather than inspected
 * on a machine that has already failed.
 */
export function crashReport(
  error: unknown,
  context: { version?: string; path?: string; at?: Date } = {}
): string {
  const err = error as { name?: unknown; message?: unknown; digest?: unknown; stack?: unknown };
  const name = typeof err?.name === "string" && err.name ? err.name : "Error";
  const message = typeof err?.message === "string" && err.message ? err.message : String(error);
  const digest = typeof err?.digest === "string" ? err.digest : "";
  // Two frames: enough to name the component, short enough to read aloud.
  const frames =
    typeof err?.stack === "string"
      ? err.stack
          .split("\n")
          .filter((line) => /^\s+at\s/.test(line))
          .slice(0, 2)
          .map((line) => line.trim())
      : [];
  return [
    `${name}: ${message}`.slice(0, 400),
    digest && `digest ${digest}`,
    context.version && `build ${context.version}`,
    context.path && `path ${context.path}`,
    context.at && context.at.toISOString(),
    ...frames,
  ]
    .filter(Boolean)
    .join("\n");
}
