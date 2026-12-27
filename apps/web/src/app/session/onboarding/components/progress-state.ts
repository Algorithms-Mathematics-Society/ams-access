import { ENDED_MESSAGE, TOO_EARLY_MESSAGE, WINDOW_UNREAD_MESSAGE } from "../entry-gate.ts";
import type { StageStatus } from "../support";

/** Display only: a retry starts a new pass through the current and later steps.
 * Preserve the orchestrator's stored results, but do not present those old
 * results as completion of the checks that are now being run again.
 */
export function setupProgress(
  current: number,
  results: Record<number, StageStatus>,
  total: number,
  waiting = false,
) {
  const step = Math.min(Math.max(current, 1), total);
  if (waiting) return { step, completed: total };
  const completed = Object.entries(results).filter(([id, status]) =>
    Number(id) >= 1 && Number(id) < step && (status === "pass" || status === "warn")
  ).length;
  return { step, completed };
}

/** "contest": it ended or moved, and the student has nothing to fix. "server": its
 * times could not be read, and only asking again helps. */
export type BlockedBy = "contest" | "server" | "device" | null;

/** What stops the entry, and where the student reads it. `policyBlock` is the
 * refusal of an entry, `entryBlockedMessage` what the contest's times say now;
 * a contest that ended or moved can arrive as either or as both.
 *
 * It is said in one place, with one exception: when check-in is not open yet,
 * the step's card counts down, and the page's banner stays beside it, because
 * only the banner says that the screen lets the student in by itself. */
export function entryBlock({
  policyBlock,
  entryBlockedMessage,
  reviewOnScreen,
}: {
  policyBlock: string | null;
  entryBlockedMessage: string | null;
  reviewOnScreen: boolean;
}) {
  const reason = policyBlock || entryBlockedMessage || null;
  let by: BlockedBy = null;
  if (entryBlockedMessage || reason === ENDED_MESSAGE || reason === TOO_EARLY_MESSAGE) by = "contest";
  else if (reason === WINDOW_UNREAD_MESSAGE) by = "server";
  else if (reason) by = "device";
  // The step's card says that the contest ended, with the way home, as soon as the
  // contest's times say it, so a refused entry does not repeat it above. Without a
  // refused entry the card is the only place anyway.
  const inBanner = policyBlock && entryBlockedMessage !== ENDED_MESSAGE;
  const shownIn = !reason ? null : reviewOnScreen ? "review" as const : inBanner ? "banner" as const : "card" as const;
  return {
    by,
    reason,
    shownIn,
    // The review has its own. A retry does not open an ended contest, and the page
    // asks by itself again when check-in is not open yet.
    retryInBanner: shownIn === "banner" && by !== "contest",
  };
}

/** Everything the student can do is done, and only the start is missing. A check
 * that ended with a warning is done; one without a result is not. */
export function waitsForStart({
  ready,
  practice,
  blocked,
  waitMs,
  results,
  checks,
}: {
  ready: boolean;
  practice: boolean;
  blocked: boolean;
  waitMs: number;
  results: Record<number, StageStatus>;
  /** The checks are the steps 1 to this one. */
  checks: number;
}) {
  if (!ready || practice || blocked || waitMs <= 0) return false;
  return Array.from({ length: checks }, (_, i) => results[i + 1]).every(
    status => status === "pass" || status === "warn",
  );
}

export function setupPhase(
  phase: { start: number; end: number },
  current: number,
  results: Record<number, StageStatus>,
  blocked: BlockedBy = null,
  waiting = false,
) {
  const active = current >= phase.start && current <= phase.end;
  const statuses = Array.from({ length: phase.end - phase.start + 1 }, (_, i) => {
    const id = phase.start + i;
    return id < current ? results[id] : undefined;
  });
  const failed = statuses.some(status => status === "fail");
  const warned = statuses.some(status => status === "warn");
  const allResolved = statuses.every(status => status === "pass" || status === "warn");
  if (active && blocked === "contest") return { active, label: "Cannot continue", variant: "error" as const };
  if ((active && blocked === "device") || failed) return { active, label: "Must fix", variant: "error" as const };
  if (active && blocked === "server") return { active, label: "Try again", variant: "error" as const };
  if (active) return {
    active,
    label: (waiting ? "Waiting for the start" : "In progress") + (warned ? " · warning recorded" : ""),
    variant: warned ? "warning" as const : "accent" as const,
  };
  if (phase.start > current) return { active, label: "Upcoming", variant: "neutral" as const };
  if (!allResolved) return { active, label: "Not fully checked", variant: "neutral" as const };
  return {
    active,
    label: warned ? "Complete with warnings" : "Complete",
    variant: warned ? "warning" as const : "success" as const,
  };
}
