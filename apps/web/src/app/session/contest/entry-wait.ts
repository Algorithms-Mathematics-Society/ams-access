import type { PaperProgress } from "./load-contest-problems";

/**
 * What to say while entry is queued, by how long the candidate has waited.
 *
 * A thousand people pressing Enter at the same second queue behind each
 * other, and the slowest were measured at around half a minute. For that
 * whole time the screen used to show one unchanging "Loading contest..."
 * and then, at twenty seconds, an error telling them to check their
 * connection -- for a server that was working and about to answer. The
 * predictable response was to retry, which lengthened the queue that was
 * the problem.
 *
 * These lines say the true thing at each point: we are waiting, it is
 * normal, nothing is lost. No progress bar and no queue position, because
 * the client knows neither and inventing one would be a lie that a
 * candidate makes decisions on.
 */
export const ENTRY_WAIT_PHASES: ReadonlyArray<{ after: number; label: string; detail: string }> = [
  {
    after: 0,
    label: "Letting you in...",
    detail: "Setting up your contest workspace.",
  },
  {
    after: 6_000,
    label: "Letting you in...",
    detail:
      "A few moments more. Everyone is entering at the same time, so this can take longer than usual.",
  },
  {
    after: 18_000,
    label: "Still letting you in...",
    detail:
      "You have not lost your place and nothing has gone wrong. Please keep this window open rather than retrying.",
  },
  {
    after: 35_000,
    label: "Still letting you in...",
    detail:
      "This is taking longer than we would like. If it does not open shortly, tell an invigilator -- your place is held.",
  },
];

/** The phase for a given wait, in milliseconds. */
export function entryWaitPhase(elapsedMs: number) {
  let phase = ENTRY_WAIT_PHASES[0];
  for (const candidate of ENTRY_WAIT_PHASES) {
    if (elapsedMs >= candidate.after) phase = candidate;
  }
  return phase;
}

/** What the boot screen says while the paper itself is on its way. `null`
 * progress is the wait for this candidate's own moment (`start-slot.ts`). */
export function paperWaitCopy(progress: PaperProgress | null): { label: string; detail: string } {
  const label = "Loading the paper...";
  if (!progress)
    return {
      label,
      detail:
        "The contest has started. Your problems open in a few seconds: everyone is let in one after another during the first 15 seconds. Keep this window open.",
    };
  const { loaded, total, trouble } = progress;
  const count = total ? `${loaded} of ${total} problems loaded. ` : "";
  if (trouble === "busy")
    return {
      label,
      detail: `${count}The exam server is busy. Trying again by itself: keep this window open.`,
    };
  if (trouble === "offline")
    return {
      label,
      detail: `${count}Cannot reach the exam server. Check the connection. This keeps trying by itself.`,
    };
  return { label, detail: count || "Reading the problem list." };
}

/**
 * How the load gate presents its message. A session the server has not opened
 * yet, or a contest that has not started, is a wait and not a failure: the
 * same sentence under a red "load error" heading read as something broken.
 * The loader's automatic reload is bounded, so a wait also says what to do
 * once it stops.
 */
export function loadGateCopy(message: string): {
  status: "info" | "error";
  heading: string;
  title: string;
  hint: string | null;
} {
  return /^Waiting for the server to open your session|^The contest has not started yet/.test(
    message
  )
    ? {
        status: "info",
        heading: "Waiting for your contest to open",
        title: "Not open yet",
        hint: "This page keeps checking for a few minutes. If it is still waiting after that, press Retry.",
      }
    : {
        status: "error",
        heading: "Unable to open your contest",
        title: "Contest load error",
        hint: null,
      };
}

/** The same when the room was left, but the computer is not certainly given back.
 * `pending`: some settings are known to be changed still. */
export function leaveGateCopy(pending: boolean): {
  status: "warning";
  heading: string;
  title: string;
  hint: null;
} {
  return {
    status: "warning",
    heading: pending
      ? "Some device settings are still changed"
      : "Device cleanup could not be confirmed",
    title: "Restoration is incomplete or could not be verified.",
    hint: null,
  };
}
