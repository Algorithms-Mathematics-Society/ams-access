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
  /** "contest": it ended or moved, and the student has nothing to fix. */
  blocked: boolean | "contest" = false,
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
  if ((active && blocked) || failed) return { active, label: "Must fix", variant: "error" as const };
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
