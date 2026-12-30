import { useEffect, useRef, type Dispatch, type SetStateAction, type ReactNode } from "react";
import { Bookmark, Headset } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { CountdownBadge } from "./CountdownBadge";
import { ContestOverlay } from "./ContestOverlay";
import type { ClockSnapshot } from "../session-clock";
import type { FinishSubmitNote } from "../submission-state";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AccessMark } from "@/components/AccessLogo";
import { CutText } from "@/components/CutText";
import { type ContestMeta } from "./questions";
import { ReferenceSheetButton } from "./ReferenceSheet";
import { ContestInformation } from "./ContestInformation";
import { BatteryStatus } from "./BatteryStatus";

export interface FinishQuestionReview {
  id: string;
  title: string;
  submissionCount: number;
  pendingCount: number;
  hasAccepted: boolean;
  /** IOI: the best score so far, such as "163 of 250 points". */
  bestScore?: string;
  /** The last Submit of this problem was not confirmed, or failed. */
  failedSubmit?: FinishSubmitNote | null;
}

export interface TopBarProps {
  contest: ContestMeta | null;
  clock: ClockSnapshot;
  handleContestExpiry: () => void | Promise<void>;
  setShowSupportModal: Dispatch<SetStateAction<boolean>>;
  submitConfirm: boolean;
  setSubmitConfirm: Dispatch<SetStateAction<boolean>>;
  submitError: string | null;
  setSubmitError: Dispatch<SetStateAction<string | null>>;
  handleSubmitConfirmed: () => void | Promise<void>;
  submissionPending?: boolean;
  timeUpState: "idle" | "submitting" | "submitted" | "closed" | "terminated" | "running" | "error";
  finishQuestions: FinishQuestionReview[];
  finishHistoryStatus?: "loading" | "available" | "unavailable" | "stale";
  /** In a team part: "My part is done" can still be pressed, and was not. */
  finishTeamNote?: boolean;
  finishDraftStatus: string;
  finishDraftNeedsAttention: boolean;
  finishReviewSuspended: boolean;
  onReviewQuestion: (index: number) => void;
  markedQuestionIds: string[];
  workspaceControls?: ReactNode;
  /** Connectivity state used by the Finish review. */
  online?: boolean;
  /** ICPC and IOI contests: the rules, shown under Contest info. */
  rules?: readonly string[];
}

export function TopBar({
  contest,
  clock,
  handleContestExpiry,
  setShowSupportModal,
  submitConfirm,
  setSubmitConfirm,
  submitError,
  setSubmitError,
  handleSubmitConfirmed,
  submissionPending = false,
  timeUpState,
  finishQuestions,
  finishHistoryStatus = "available",
  finishTeamNote = false,
  finishDraftStatus,
  finishDraftNeedsAttention,
  finishReviewSuspended,
  onReviewQuestion,
  markedQuestionIds,
  online = true,
  workspaceControls,
  rules,
}: TopBarProps) {
  const reviewRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const active = submitConfirm && !finishReviewSuspended && timeUpState === "idle";
  const latest = useRef({
    submitConfirm,
    finishReviewSuspended,
    timeUpState,
    setSubmitConfirm,
    setSubmitError,
  });
  latest.current = {
    submitConfirm,
    finishReviewSuspended,
    timeUpState,
    setSubmitConfirm,
    setSubmitError,
  };

  // This stays in the normal DOM so mandatory security overlays retain priority.
  // Do not restore focus when a higher-priority overlay takes over the screen.
  useEffect(() => {
    if (!active) return;
    const root = reviewRef.current;
    if (!root) return;
    (root.querySelector<HTMLElement>("[data-finish-cancel]") ?? root).focus({
      preventScroll: true,
    });
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        latest.current.setSubmitConfirm(false);
        latest.current.setSubmitError(null);
        return;
      }
      if (event.key !== "Tab") return;
      const items = Array.from(
        root.querySelectorAll<HTMLElement>(
          'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'
        )
      ).filter(
        (item) => item.getClientRects().length > 0 && item.getAttribute("aria-disabled") !== "true"
      );
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) {
        event.preventDefault();
        root.focus({ preventScroll: true });
      } else if (!root.contains(document.activeElement)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === root)
      ) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    // The existing lockdown handler stops Escape propagation at window. Listen
    // on that same target: its preventDefault/security restrictions still run,
    // while Escape can dismiss only this ordinary review dialog.
    window.addEventListener("keydown", handleKey, true);
    return () => {
      window.removeEventListener("keydown", handleKey, true);
      if (
        !latest.current.submitConfirm &&
        !latest.current.finishReviewSuspended &&
        latest.current.timeUpState === "idle"
      ) {
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
  }, [active]);

  const cancelReview = () => {
    setSubmitConfirm(false);
    setSubmitError(null);
  };
  const submittedQuestions = finishQuestions.filter(
    (question) => question.submissionCount > 0
  ).length;
  const pendingCount = finishQuestions.reduce(
    (count, question) => count + question.pendingCount,
    0
  );
  const failedSubmits = finishQuestions.filter((question) => question.failedSubmit);
  const historyKnown = finishHistoryStatus === "available" || finishHistoryStatus === "stale";
  return (
    <HStack
      as="header"
      className="contest-topbar"
      gap={3}
      align="center"
      wrap="wrap"
      paddingInline={4}
      minHeight="calc(var(--spacing-8) * 2)"
      style={{
        flexShrink: 0,
        borderBottom: "var(--border-width) solid var(--color-border)",
        background: "var(--color-background-body)",
        paddingBlock: "var(--spacing-2)",
      }}
    >
      <HStack gap={2} align="center" style={{ flex: "1 1 0", minWidth: 0 }}>
        <AccessMark />
        <CutText type="label" maxLines={1}>
          {contest?.title ?? "Contest"}
        </CutText>
      </HStack>
      <CountdownBadge clock={clock} onExpiry={handleContestExpiry} />
      <HStack
        gap={2}
        align="center"
        justify="end"
        wrap="nowrap"
        className="contest-topbar-actions"
        // Grows like the left group, so the timer between them sits centred.
        style={{ flex: "1 1 0", minWidth: 0, maxWidth: "100%", marginInlineStart: "auto" }}
      >
        <BatteryStatus />
        <ThemeToggle />
        <ContestInformation
          contest={contest}
          rules={rules}
          suspended={finishReviewSuspended || submitConfirm || timeUpState !== "idle"}
        />

        {workspaceControls}
        {contest?.reference_sheet && (
          <ReferenceSheetButton
            key={contest.id}
            sheet={contest.reference_sheet}
            clock={clock}
            suspended={finishReviewSuspended || submitConfirm || timeUpState !== "idle"}
          />
        )}
        <IconButton
          label="Help"
          tooltip="Help"
          variant="secondary"
          icon={<Headset size={16} />}
          onClick={() => setShowSupportModal(true)}
        />
        <Button
          ref={triggerRef}
          label="Finish contest"
          aria-label="Review and finish contest"
          variant="secondary"
          onClick={() => setSubmitConfirm(true)}
          isDisabled={timeUpState !== "idle"}
        />
        {active && (
          <ContestOverlay labelId="finish-review-title" dialogRef={reviewRef} wide>
            <VStack gap={2}>
              <Heading id="finish-review-title" level={3} accessibilityLevel={2}>
                Review before finishing
              </Heading>
              <Text color="secondary">
                Use Submit in the editor for each solution you want judged. Finishing closes this
                workspace.
              </Text>
            </VStack>
            <VStack gap={2}>
              <Text type="label">
                {historyKnown
                  ? `${submittedQuestions} of ${finishQuestions.length} questions have a submission`
                  : finishHistoryStatus === "loading"
                    ? "Checking submission history…"
                    : "Submission history unavailable"}
              </Text>
              {finishHistoryStatus === "stale" && (
                <Text type="supporting" color="secondary">
                  Showing the last loaded history. Recent submissions or results may not appear yet.
                </Text>
              )}
              {finishHistoryStatus === "unavailable" && (
                <Text type="supporting" color="secondary">
                  We could not load your submissions. A missing history does not mean nothing was
                  submitted.
                </Text>
              )}
              {historyKnown && pendingCount > 0 && (
                <Text type="supporting" color="secondary">
                  {pendingCount} {pendingCount === 1 ? "submission is" : "submissions are"} still
                  awaiting a result.
                </Text>
              )}
              <VStack
                as="ul"
                gap={0}
                aria-label="Question submission review"
                style={{
                  listStyle: "none",
                  margin: 0,
                  padding: 0,
                  borderTop: "var(--border-width) solid var(--color-border)",
                }}
              >
                {finishQuestions.map((question, index) => (
                  <HStack
                    as="li"
                    key={question.id}
                    gap={3}
                    align="center"
                    paddingBlock={3}
                    style={{
                      borderBottom: "var(--border-width) solid var(--color-border)",
                      minWidth: 0,
                    }}
                  >
                    <VStack gap={1} style={{ flex: 1, minWidth: 0 }}>
                      <Text type="label" style={{ overflowWrap: "anywhere" }}>
                        {index + 1}. {question.title}
                      </Text>
                      {markedQuestionIds.includes(question.id) && (
                        <HStack gap={1.5} align="center">
                          <Bookmark size={12} fill="currentColor" aria-hidden="true" />
                          <Text type="supporting">Marked for later · Your reminder</Text>
                        </HStack>
                      )}
                      <Text type="supporting" color="secondary">
                        {!historyKnown
                          ? "Submission status not confirmed"
                          : question.submissionCount === 0
                            ? "No submitted attempt"
                            : `${question.submissionCount} submitted ${question.submissionCount === 1 ? "attempt" : "attempts"}`}
                        {historyKnown && question.hasAccepted ? " · Accepted attempt recorded" : ""}
                        {historyKnown && question.bestScore ? ` · Best: ${question.bestScore}` : ""}
                        {historyKnown && question.pendingCount > 0
                          ? ` · ${question.pendingCount} awaiting result`
                          : ""}
                      </Text>
                      {question.failedSubmit && (
                        <Text type="supporting" style={{ color: "var(--color-text-red)" }}>
                          {question.failedSubmit.short}
                        </Text>
                      )}
                    </VStack>
                    <Button
                      label="Review"
                      aria-label={`Review question ${index + 1}: ${question.title}`}
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        cancelReview();
                        onReviewQuestion(index);
                      }}
                    />
                  </HStack>
                ))}
              </VStack>
            </VStack>
            {finishTeamNote && (
              <Text style={{ color: "var(--color-text-yellow)" }}>
                You have not said that your part is done. Open Team and press "My part is done"
                before you finish, or your team waits until the deadline.
              </Text>
            )}
            <VStack gap={2}>
              <Text type="label">Current draft</Text>
              <Text
                style={{
                  color: finishDraftNeedsAttention
                    ? "var(--color-text-red)"
                    : "var(--color-text-secondary)",
                }}
              >
                {finishDraftStatus}
              </Text>
              <Text type="supporting" color="secondary">
                Saving a draft does not submit it for judging. Submission history refers to earlier
                attempts, not necessarily your current code.
              </Text>
            </VStack>
            {submissionPending && (
              <Text role="status" color="secondary">
                Waiting for your solution submission before finishing the attempt. You can still go
                back and contact your invigilator.
              </Text>
            )}
            {failedSubmits.length > 0 && (
              <VStack gap={1} role="alert">
                {failedSubmits.map((question) => (
                  <Text key={question.id} style={{ color: "var(--color-text-red)" }}>
                    {question.failedSubmit!.sentence}
                  </Text>
                ))}
              </VStack>
            )}
            {submitError && (
              <Text role="alert" style={{ color: "var(--color-text-red)" }}>
                {submitError}
              </Text>
            )}
            <HStack gap={2} justify="end" wrap="wrap">
              <Button
                data-finish-cancel
                label="Back to contest"
                variant="secondary"
                onClick={cancelReview}
              />
              <Button
                label="Finish and exit"
                variant="destructive"
                onClick={handleSubmitConfirmed}
                isDisabled={submissionPending}
              />
            </HStack>
          </ContestOverlay>
        )}
      </HStack>
    </HStack>
  );
}
