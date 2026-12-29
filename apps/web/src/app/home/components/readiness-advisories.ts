import type { CheckKind, ReadinessCheck, ReadinessReport } from "@ams/api-client";
import { CHECK_KINDS, contestMayAllow } from "./readiness-blocking.ts";
import type { ReadinessState } from "./types";

/** Use exactly the same population as the summary, including unknown probes. */
export function advisoryReportChecks(report?: ReadinessReport | null) {
  if (!report) return [];
  return (report.decision === "blocked" ? report.optional_checks : report.checks).filter(
    (check) => check.outcome !== "pass"
  );
}

/** A check that has to be fixed before setup lets the student in, in every
 * contest or, with `contestDecides`, in most of them. */
export type ReadinessFix = {
  kind: CheckKind;
  /** Its row on Home, which opens the guide. Not every check has one. */
  key?: keyof ReadinessState;
  /** What was found and what comes next, for a check without a guide. */
  detail: string | null;
  /** Some contests allow it, and Home does not know which one comes. */
  contestDecides?: boolean;
};

/** One wording for every place that shows such a check. */
export const fixLabel = (contestDecides = false) =>
  contestDecides ? "Not allowed in most contests" : "Must fix";

const ROW_OF = new Map(
  Object.entries(CHECK_KINDS).map(([key, kind]) => [kind, key as keyof ReadinessState])
);

/**
 * Only the whole scan measures checks without a row: when Home opens, or after
 * "Check again". Until then the finding stays, also when it has been dealt with.
 * The native text may be a bare phrase.
 */
function withoutGuide(found: string | null, contestDecides: boolean) {
  const text = found?.trim() ?? "";
  const sentence =
    text && text[0].toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? " " : ". ");
  return `${sentence}Setup checks this again${contestDecides ? " and decides by the contest’s rules" : ""}.`;
}

/**
 * What the last checks found, each finding once: to fix, or a warning.
 *
 * `blocks` is the answer of `checkBlocksEntry`, because Home's own report calls
 * nearly everything a warning. A check with a row in `readiness` counts with its
 * newest result: an app can be closed, or a camera tested, after the report.
 */
export function readinessFindings(
  readiness: ReadinessState,
  report: ReadinessReport | null | undefined,
  blocks: (key: string) => boolean
) {
  // Home belongs to no contest yet, and setup always opens with one.
  const matters = (check: ReadinessCheck) => check.kind !== "contest_id" && blocks(check.kind);
  const noResult = (check: ReadinessCheck) =>
    check.outcome === "unknown" || check.reason === "probe_unavailable";
  const refused = (check: ReadinessCheck) =>
    check.outcome !== "pass" && (check.blocking || (matters(check) && !noResult(check)));

  const fixes: ReadinessFix[] = [];
  for (const [kind, key] of ROW_OF) {
    const check = report?.checks.find((item) => item.kind === kind);
    const status = readiness[key];
    if (
      status === "fail"
        ? blocks(key)
        : (status === "warn" || status === "unavailable") && check && refused(check)
    )
      fixes.push({ kind, key, detail: null });
  }
  for (const check of report?.checks ?? [])
    if (!ROW_OF.has(check.kind) && refused(check)) {
      // A contest's own report knows its settings already.
      const contestDecides =
        !check.blocking &&
        report?.policy_profile !== "strict_contest" &&
        contestMayAllow(check.kind);
      const detail = withoutGuide(check.detail, contestDecides);
      fixes.push({ kind: check.kind, detail, contestDecides });
    }

  const open = advisoryReportChecks(report).filter((check) => {
    const key = ROW_OF.get(check.kind);
    return !refused(check) && !(key && ["ok", "fail"].includes(readiness[key]));
  });
  const failed = [...ROW_OF.values()].filter((key) => readiness[key] === "fail" && !blocks(key));
  return {
    fixes,
    /** The report's warnings that have no row of their own on Home. */
    warnings: open.filter((check) => {
      const key = ROW_OF.get(check.kind);
      return !key || !["unavailable", "checking"].includes(readiness[key]);
    }),
    warningCount: open.length + failed.length,
    /** A check that can keep the student out has no result: neither to fix nor fine. */
    undecided: open.some((check) => noResult(check) && matters(check)),
  };
}
