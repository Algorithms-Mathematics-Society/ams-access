// What a run's status poll should do with an error. A run that is still on
// the judge may answer later, so timeouts, network errors, 429 and 5xx keep
// polling. A 404 (the server no longer has this run) and a 401 (the room's
// sign-in check owns it) are definitive: another poll cannot change them.
export type RunPollOutcome = "gone" | "auth" | "transient";

export function classifyRunPollError(error: unknown): RunPollOutcome {
  const status =
    typeof error === "object" && error !== null ? (error as { status?: unknown }).status : null;
  if (status === 404) return "gone";
  if (status === 401) return "auth";
  return "transient";
}

export const RUN_GONE_LABEL = "Result not available";
export const RUN_GONE_MESSAGE =
  "The result of this run is not available from the judge. Press Run to run it again.";
