import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { Grid } from "@astryxdesign/core/Grid";
import { Text } from "@astryxdesign/core/Text";
import { VStack } from "@astryxdesign/core/Stack";
import { CheckLine, StageHeader } from "../ui";
import { PowerAdvice } from "../PowerAdvice";
import { REVIEW_STAGE, STAGES, type StageStatus } from "../../support";
import { BLOCKED_ROW, checkKindLabel, markBlockedChecks } from "../labels";
import type { ReactNode } from "react";

/** Once, when entry is blocked: focus the retry, which scrolls it and the
 * reason into view. The page is often scrolled to where Continue was (D-06). */
const revealBlock = (el: HTMLElement | null) => el?.querySelector("button")?.focus();

/**
 * The summary, and only the summary.
 *
 * This stage was doing two incompatible jobs. The orchestrator set
 * `currentStage(13)` whenever the entry gate or the readiness report blocked,
 * so a blocked candidate saw the red banner rendered *above* a green
 * "All checks passed, ready to begin". And it auto-advanced on a 3.5s timer
 * regardless, so the flow ran on to stage 14, then 15, then re-evaluated the
 * gate, blocked, and came back here: a silent retry loop about every nine
 * seconds, with no way for the candidate to tell anything was wrong.
 *
 * It no longer advances by itself, and it no longer paints absent results
 * green, a stage that never ran reads "Not run".
 */
export function Stage12_IntegrityConfirmation({
  results: stageResults,
  onPass,
  blocked = false,
  blockReason,
  warningDetails = {},
  platform,
  action,
  recovery,
  blockedKinds = [],
}: {
  results: Record<number, StageStatus>;
  warningDetails?: Record<number, string>;
  onPass(): void;
  /** True when the orchestrator is showing a block. The summary still
   * renders, it is the useful part, but nothing advances. */
  blocked?: boolean;
  blockReason?: string | null;
  /** Device platform from `get_platform`; "macos" shows the stay-on-screen warning. */
  platform?: string | null;
  /** The retry for a blocked entry, shown beside the reason (D-06). */
  action?: ReactNode;
  /** Buttons that put changed system settings back, shown below the reason. */
  recovery?: ReactNode;
  /** Kinds of the checks the native readiness report blocked on (D-06). */
  blockedKinds?: string[];
}) {
  const kinds = blocked ? blockedKinds : [];
  const results = markBlockedChecks(stageResults, kinds);
  // Every stage before this one, this stage is the summary, and the one
  // after it is the secure start, so neither has a result to report.
  const items = STAGES.filter((s) => s.id < REVIEW_STAGE)
    .map((s) => ({
      stage: s.id,
      // Since 65d3964 the rows show the stage name; derived from STAGES so ids match.
      label: s.label,
    }))
    .sort(
      (a, b) =>
        Number(results[b.stage] === "warn" || results[b.stage] === "fail") -
        Number(results[a.stage] === "warn" || results[a.stage] === "fail")
    );

  const warnCount = items.filter(({ stage }) => results[stage] === "warn").length;
  const hasWarns = warnCount > 0;
  const notRun = items.filter(
    ({ stage }) => results[stage] === undefined || results[stage] === "pending"
  ).length;

  // A ready check needs one short line; the others stay full rows above them.
  const attention = items.filter(({ stage }) => results[stage] !== "pass");
  const ready = items.filter(({ stage }) => results[stage] === "pass");

  const hasFailures = items.some(({ stage }) => results[stage] === "fail");
  const hasPending = items.some(({ stage }) => results[stage] === "checking");

  return (
    <VStack gap={5} style={{ width: "100%", minWidth: 0, minHeight: 0, flex: 1 }}>
      <StageHeader label="Review your setup" />
      <Banner
        // A block that arrives here is a new alert, which a screen reader reads out.
        key={blocked ? "blocked" : "review"}
        endContent={
          blocked ? (
            // Keyed so a Retry that arrives later remounts it and takes focus once.
            <span key={action ? 1 : 0} ref={revealBlock}>
              {action}
            </span>
          ) : undefined
        }
        status={
          blocked || hasFailures
            ? "error"
            : hasWarns || notRun > 0 || hasPending
              ? "warning"
              : "success"
        }
        title={
          blocked
            ? "Contest entry is blocked"
            : hasFailures
              ? "Some checks need attention"
              : notRun > 0
                ? `${notRun} check${notRun > 1 ? "s" : ""} did not run`
                : hasPending
                  ? "Some checks are still in progress"
                  : hasWarns
                    ? `${warnCount} advisory warning${warnCount > 1 ? "s" : ""}`
                    : "Your setup checks passed"
        }
        description={
          blocked ? (
            <Text style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
              {blockReason?.trim() ||
                "Contest entry could not be verified. Exit setup and run device checks again. If entry is still blocked, ask your invigilator for help."}
            </Text>
          ) : (
            "Review your results, then continue. Your entry requirements are checked before the workspace opens."
          )
        }
      />
      {blocked && recovery}
      {/* Ten full rows plus a button are taller than a laptop viewport, and
          Continue was the part that fell off the bottom. The page scrolls, not
          this list, so the ready checks are kept short instead. */}
      <VStack gap={0}>
        {/* Blocked checks no setup row re-tests (clock, platform, remote desktop). */}
        {kinds
          .filter((kind) => !BLOCKED_ROW[kind])
          .map((kind, index) => (
            <CheckLine key={`${index}-${kind}`} label={checkKindLabel(kind)} status="fail" />
          ))}
        {attention.map(({ label, stage }) => (
          <VStack
            key={label}
            style={{
              borderBottom: "var(--border-width) solid var(--color-border)",
              paddingBlock: "var(--spacing-1)",
            }}
          >
            <CheckLine
              label={label}
              status={
                results[stage] === undefined || results[stage] === "pending"
                  ? "unknown"
                  : results[stage]
              }
            />
            {results[stage] === "warn" && (
              <Text
                type="supporting"
                color="secondary"
                style={{ paddingInline: "var(--spacing-3)", paddingBottom: "var(--spacing-3)" }}
              >
                {warningDetails[stage] ??
                  WARNING_GUIDANCE[stage] ??
                  "This check completed with a warning. Ask your invigilator if you need help."}
              </Text>
            )}
          </VStack>
        ))}
        <Grid columns={{ minWidth: 220, max: 2 }} columnGap={8}>
          {ready.map(({ label, stage }) => (
            <CheckLine key={stage} label={label} status="pass" />
          ))}
        </Grid>
      </VStack>
      {/* On macOS, switching apps, Spaces or desktops while the secure
          workspace loads can leave AMS Access frozen. */}
      {!blocked && platform?.toLowerCase() === "macos" && (
        <VStack gap={5}>
          <PowerAdvice />
          <Banner
            status="error"
            title="Do not leave this screen"
            description="After clicking Continue, stay on this screen until your contest opens. Do not switch apps, press Cmd+Tab, or swipe to another desktop."
          />
        </VStack>
      )}
      {!blocked && (
        <Button
          type="button"
          variant="primary"
          label="Continue"
          onClick={onPass}
          style={{ flexShrink: 0 }}
        />
      )}
    </VStack>
  );
}

const WARNING_GUIDANCE: Record<number, string> = {
  1: "Full-screen setup needs attention. Keep this app in the foreground; screen controls are checked again before entry.",
  3: "Keyboard controls need attention. Check your system permissions or ask an invigilator. Keyboard controls are verified again before entry.",
  5: "The application check reported a warning. Close other apps before entry. Ask an invigilator if you need help.",
  7: "The face scan used the invigilator review option. Ask an invigilator if you need to confirm your setup.",
  8: "Presence could not be confirmed cleanly. Stay alone in the camera frame with your face clearly visible. Ask an invigilator if you need help.",
  9: "Microphone access was unavailable. Check microphone permissions and close other apps using it, or ask your invigilator.",
  10: "The connection check reported a warning. Check your connection, and ask an invigilator for help with any permission request. Network controls are verified before entry.",
};
