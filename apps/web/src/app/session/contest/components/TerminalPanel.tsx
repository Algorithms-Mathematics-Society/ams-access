import { dateTimeFormatter } from "@/lib/date-time-format";
import { copyFromOutput, registerOutput } from "../clipboard-provenance";
import type { CompilerDiagnostic } from "../compiler-diagnostics";
import { attemptLanguageLabel } from "./language";
import { memoryLabel } from "../memory-label";
import { casesChangedSinceRun, ranCaseExamples, type SentCase } from "../custom-cases";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { TabList, Tab } from "@astryxdesign/core/TabList";
import { ChevronUp, ChevronDown } from "lucide-react";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Button } from "@astryxdesign/core/Button";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { Badge } from "@astryxdesign/core/Badge";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Banner } from "@astryxdesign/core/Banner";
import { CodeBlock } from "@astryxdesign/core/CodeBlock";
import {
  isPendingSubmissionStatus,
  type RunAttempt,
  type SubmissionAttemptRecord,
} from "../submission-state";
import { CustomCasesPanel } from "./CustomCasesPanel";
import { ResultsPanel } from "./ResultsPanel";
import type { CustomCase } from "../custom-cases";
import { VerdictBadge } from "@/lib/VerdictBadge";
import { isPublicSample, outputText } from "../execution-output";
import { failedTestNote, failedTestTitle } from "../result-summary";
import { emptyRunHint } from "../run-hint";
import { outOf, passedTests, type BestScore } from "../classic-scoring";
import type { VerdictCode } from "@/lib/verdict";

type RunStatusView = {
  label: string;
  color: string;
  bg: string;
  border: string;
  icon: "error" | "pending" | "loading" | "dot";
} | null;

export interface TerminalPanelProps {
  resultSelection?: { source: "run" | "submission" };
  submissionPending?: boolean;
  runBusy?: boolean;
  /** The candidate's own cases for the active problem, and how to change
   *  and run them. Rendered here rather than beside the editor so the cases
   *  and the output they produced stay in one place. */
  runMode: "all" | "custom";
  customCases: CustomCase[];
  onCustomCasesChange: (next: (previous: CustomCase[]) => CustomCase[]) => void;
  onRunCustom: () => void;
  /** Re-run one sample through the custom path, which returns stdout. */
  onRunSampleAsCustom?: (input: string, expected: string | null) => void;
  /** Editing is locked (session ended, or the heartbeat said so). */
  readOnly: boolean;
  /** Something lies over the room: no question of this panel may lie over it. */
  suspended?: boolean;
  /** Why judging is unavailable, if it is. Disables Run custom with a reason. */
  judgingUnavailableReason: string | null;
  compilerDiagnostic?: CompilerDiagnostic | null;
  onJumpToCompilerError?: () => void;
  outputHeightPercent?: number;
  terminalCollapsed: boolean;
  setTerminalCollapsed: Dispatch<SetStateAction<boolean>>;
  shouldShowRunProgress: boolean;
  runResult: RunAttempt | null;
  isRunning: boolean;
  runTimedOut: boolean;
  /** Re-polls the timed-out run by uid. Never starts a new run. */
  onCheckRunAgain: (mode: "all" | "custom") => void;
  runResultAttemptId: string | null;
  runSampleTests: any[] | null;
  /** The active problem's worked examples, for pairing with judged samples. */
  sampleExamples?: { label?: string; input: string; output: string }[];
  /** A Polygon (cp-judge) problem: name the failing test, show IOI points. */
  cpScoring?: "icpc" | "ioi" | null;
  /** IOI: the best submission of this problem, and what the problem is worth. */
  bestScore?: BestScore | null;
  worth?: number | null;
  /** Which test numbers are the samples (`cp.sample_tests`). */
  sampleTests?: readonly number[];
  cpInteractive?: boolean;
  /** How many tests the package marks as samples (`cp.sample_count`). */
  sampleTestCount?: number;
  runError: string | null;
  isEditorEmpty: boolean;
  submissionsList: SubmissionAttemptRecord[];
  /** The active problem's label. The Attempts list is scoped to one problem,
   *  so the empty state has to say which, otherwise a candidate who has
   *  submitted on A and switched to B reads "no attempts" as lost work. */
  problemLabel: string;
  loadingSubmissions: boolean;
  expandedAttemptId: string | null;
  toggleExpandAttempt: (attemptId: string) => void;
  testResults: Record<string, any[]>;
  testResultFilter: "all" | "failed" | "passed";
  setTestResultFilter: Dispatch<SetStateAction<"all" | "failed" | "passed">>;
  latestAttempt: SubmissionAttemptRecord | null;
  /** The attempts were read and none is unconfirmed: a missing one means none. */
  attemptsKnown: boolean;
  latestAttemptTests: any[] | null | undefined;
  latestAttemptPending: boolean;
  latestAttemptPassed: number;
  latestAttemptFirstFailed: any | null;
  runStatus: RunStatusView;
  /** One view per kind of run. The two tabs are separate questions with
   *  separate answers, so each reads its own rather than both reading
   *  whichever ran last. */
  runViews: {
    all: {
      sourceChanged?: boolean;
      result: any;
      error: string | null;
      timedOut: boolean;
      tests: any[] | null;
      status: RunStatusView;
    };
    custom: {
      /** The cases this run was given, for the pane to show beside its rows. */
      sentCases?: SentCase[];
      sourceChanged?: boolean;
      result: any;
      error: string | null;
      timedOut: boolean;
      tests: any[] | null;
      status: RunStatusView;
    };
  };
  runMetrics: string;
  runProgressSteps: string[];
  runProgressPhase: number;
  terminalUnread: boolean;
}

export function TerminalPanel({
  resultSelection,
  submissionPending = false,
  runBusy = false,
  runMode,
  customCases,
  onCustomCasesChange,
  onRunCustom,
  onRunSampleAsCustom,
  readOnly,
  suspended = false,
  judgingUnavailableReason,
  compilerDiagnostic,
  onJumpToCompilerError,
  outputHeightPercent = 34,
  terminalCollapsed,
  setTerminalCollapsed,
  shouldShowRunProgress,
  runResult,
  isRunning,
  runTimedOut,
  onCheckRunAgain,
  runResultAttemptId,
  runSampleTests,
  sampleExamples,
  cpScoring = null,
  bestScore = null,
  worth = null,
  sampleTests,
  cpInteractive = false,
  sampleTestCount = 0,
  runError,
  isEditorEmpty,
  submissionsList,
  problemLabel,
  loadingSubmissions,
  expandedAttemptId,
  toggleExpandAttempt,
  testResults,
  testResultFilter,
  setTestResultFilter,
  latestAttempt,
  attemptsKnown,
  latestAttemptTests,
  latestAttemptPending,
  latestAttemptPassed,
  latestAttemptFirstFailed,
  runStatus,
  runViews,
  runMetrics,
  runProgressSteps,
  runProgressPhase,
  terminalUnread,
}: TerminalPanelProps) {
  const [activeTab, setActiveTab] = useState<"all" | "custom" | "attempts">("all");
  useEffect(() => {
    // Only a candidate action selects output. Poll replies must not replace
    // a newer submission with an older Run or pull them out of another tab.
    setActiveTab(resultSelection?.source === "run" ? runMode : "all");
  }, [resultSelection, problemLabel, runMode]);

  // The results of the own cases stand below the cases. When such a run ends they
  // are scrolled into the panel, unless the candidate is typing in a case.
  const outputBodyRef = useRef<HTMLDivElement>(null);
  const customResultRef = useRef<HTMLDivElement>(null);
  const customRunOf = useRef<string | null>(null);
  const customRunLive = isRunning && runMode === "custom";
  useLayoutEffect(() => {
    const ended = !customRunLive && customRunOf.current === problemLabel;
    customRunOf.current = customRunLive ? problemLabel : null;
    const panel = outputBodyRef.current;
    const result = customResultRef.current;
    if (!ended || activeTab !== "custom" || !panel || !result) return;
    const focused = document.activeElement;
    if (panel.contains(focused) && focused?.matches("textarea")) return;
    if (panel.scrollTop + panel.clientHeight >= panel.scrollHeight) return;
    panel.scrollTop += result.getBoundingClientRect().top - panel.getBoundingClientRect().top;
  }, [customRunLive, problemLabel, activeTab]);

  // Loaded and empty: the problem has no sample tests (audit D-04).
  const noSamples = Array.isArray(sampleExamples) && sampleExamples.length === 0;
  const viewingRun = (resultSelection?.source ?? (latestAttempt ? "submission" : "run")) === "run";
  // The custom tab is always about the run that was started from it. A
  // submission's results belong under "Test Result", not beneath the inputs
  // that did not produce them -- and `resultSource` can still say
  // "submission" when a candidate submits and then opens custom cases.
  // A custom run has no worked example to borrow. Its cases are `kind: "io"`
  // like a sample, so `sampleOrdinals`/`exampleFor` paired "Case 1" with the
  // statement's example 1 positionally, and ResultsPanel rendered that
  // example's output as "Expected" -- for input the candidate typed
  // themselves. It read as a verified answer when nothing had been checked,
  // and with different input it would show an expectation belonging to an
  // entirely different case. A candidate who does supply expected output
  // still gets it: that arrives on the row itself.
  // Stand the candidate's own cases in for worked examples: the ones this run
  // was given, not the ones on screen now. See `ranCaseExamples`.
  const sentCases = runViews.custom.sentCases;
  const customExamples = useMemo(
    () => ranCaseExamples(sentCases, customCases),
    [sentCases, customCases]
  );
  // Attempts-list filter (ALL / FAILED / PASSED). Judged attempts split on the
  // final verdict; still-judging attempts only appear under ALL.
  const attemptMatchesFilter = (sub: SubmissionAttemptRecord) => {
    if (testResultFilter === "all") return true;
    if (sub.status === "QUEUED" || sub.status === "RUNNING") return false;
    const verdict = sub.final_verdict ?? sub.status;
    return testResultFilter === "passed" ? verdict === "AC" : verdict !== "AC";
  };
  const visibleAttempts =
    activeTab === "attempts" ? submissionsList.filter(attemptMatchesFilter) : [];

  return (
    <VStack
      className="contest-terminal-panel"
      gap={0}
      role="region"
      aria-label="Test results and custom cases"
      onCopy={(event) => copyFromOutput(event.target, window.getSelection())}
      onDragStart={(event) => copyFromOutput(event.target, window.getSelection())}
      style={{
        // The limit is what the page has room for: WorkspaceResizeHandle.
        height: terminalCollapsed
          ? "var(--spacing-10)"
          : `min(${outputHeightPercent}%, var(--contest-output-limit, 100%))`,
        minHeight: terminalCollapsed ? "var(--spacing-10)" : "calc(var(--spacing-10) * 3)",
        flexShrink: 0,
        minWidth: 0,
        background: "var(--color-background-surface)",
        overflow: "hidden",
      }}
    >
      <HStack
        gap={2}
        align="center"
        paddingInline={3}
        style={{
          flexShrink: 0,
          minHeight: "var(--spacing-10)",
          borderBottom: "var(--border-width) solid var(--color-border)",
        }}
      >
        <HStack gap={2} align="center" style={{ flex: 1, minWidth: 0 }}>
          <Text type="supporting" weight="medium">
            Test Results
          </Text>
          {/* The count is attempts, not tests. Beside the words "Test
              Results" a bare number reads as a number of tests, so a
              candidate on their thirteenth attempt was told they had 13
              tests on a problem with two. */}
          {submissionsList.length > 0 && (
            <Badge
              label={`${submissionsList.length} ${submissionsList.length === 1 ? "attempt" : "attempts"}`}
              variant="neutral"
            />
          )}
          {bestScore && (
            <Text type="supporting" weight="medium" hasTabularNumbers>
              Best score: {outOf(bestScore.score, worth)} (attempt #{bestScore.attemptNo})
            </Text>
          )}
          {(submissionPending || latestAttemptPending || isRunning) && (
            <Text type="supporting" color="secondary" role="status">
              {submissionPending
                ? "Submitting…"
                : latestAttemptPending
                  ? "Submission judging…"
                  : "Run in progress…"}
            </Text>
          )}
        </HStack>
        <IconButton
          label={
            terminalCollapsed
              ? terminalUnread
                ? "Expand output panel. Output updated"
                : "Expand output panel"
              : "Collapse output panel"
          }
          {...{ title: terminalCollapsed ? "Expand output panel" : "Collapse output panel" }}
          variant="secondary"
          size="sm"
          aria-expanded={!terminalCollapsed}
          aria-controls="contest-output-body"
          onClick={() => setTerminalCollapsed((c) => !c)}
          icon={
            terminalCollapsed ? (
              <ChevronUp size={16} aria-hidden="true" />
            ) : (
              <ChevronDown size={16} aria-hidden="true" />
            )
          }
          style={{
            color: terminalUnread ? "var(--color-text-primary)" : "var(--color-text-secondary)",
          }}
        />
        {terminalCollapsed && terminalUnread && (
          <Text type="supporting" weight="medium">
            New
          </Text>
        )}
      </HStack>
      <VStack gap={0} style={{ display: terminalCollapsed ? "none" : "flex", flexShrink: 0 }}>
        <TabList
          value={activeTab}
          onChange={(value) => setActiveTab(value as "all" | "custom" | "attempts")}
          size="sm"
          hasDivider
          role="tablist"
          aria-label="Test result sections"
        >
          {(
            [
              { value: "all", label: "Test Result" },
              { value: "custom", label: "Testcase" },
              // History, out of the results scroll. It used to sit below the
              // verdict, so scrolling a failed run led straight into the
              // results of an attempt from twenty minutes earlier with
              // nothing to tell them apart.
              { value: "attempts", label: "Attempts" },
            ] as const
          ).map((tab) => (
            <Tab
              key={tab.value}
              value={tab.value}
              label={tab.label}
              id={`contest-output-tab-${tab.value}`}
              role="tab"
              ref={(node) => {
                node?.removeAttribute("aria-current");
              }}
              aria-selected={activeTab === tab.value}
              aria-controls="contest-output-body"
            />
          ))}
        </TabList>
      </VStack>
      <VStack
        ref={outputBodyRef}
        gap={0}
        role="tabpanel"
        aria-labelledby={`contest-output-tab-${activeTab}`}
        tabIndex={0}
        id="contest-output-body"
        style={{
          display: terminalCollapsed ? "none" : "flex",
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          overflowWrap: "anywhere",
        }}
      >
        {activeTab === "custom" && (
          <CustomCasesPanel
            cases={customCases}
            onChange={onCustomCasesChange}
            onRun={onRunCustom}
            interactive={cpInteractive}
            isRunning={isRunning}
            readOnly={readOnly}
            suspended={suspended}
            runDisabledReason={
              judgingUnavailableReason ??
              (runBusy && !isRunning ? "A run is still in progress on another problem." : null)
            }
          />
        )}
        {activeTab === "custom" && <div ref={customResultRef} />}
        {/* The active tab's own run. "Test Result" is the official one --
            samples and submissions; "Testcase" is the candidate's own. Two
            questions, two answers, so neither pane reads the other's. */}
        {(() => {
          const custom = activeTab === "custom";
          const view = custom ? runViews.custom : runViews.all;
          // The custom pane is always about its run. The official pane shows
          // the submission once one supersedes the run.
          const showRun = custom ? true : viewingRun;
          // Diagnostics must belong to the displayed attempt, not the last
          // run in another tab or a run superseded by a submission.
          const compilerText = showRun
            ? view.result?.compile_output
            : latestAttempt?.compile_output;
          const compilerIsError = showRun
            ? view.result?.status === "CE"
            : (latestAttempt?.final_verdict ?? latestAttempt?.status) === "CE";
          const outputOnly =
            custom &&
            view.result?.status === "AC" &&
            (view.tests?.length ?? 0) > 0 &&
            view.tests?.every((row) => !row.verdict) === true;
          const status = outputOnly ? null : view.status;
          const paneLive = activeTab === runMode && isRunning;

          if (activeTab !== "all" && !custom) return null;

          return (
            <>
              {showRun && view.result && view.sourceChanged && (
                <Banner
                  status="warning"
                  container="section"
                  title="Code changed since this run"
                  description="These results belong to the earlier code. Run the active file again to check your changes."
                />
              )}
              {custom && view.result && casesChangedSinceRun(sentCases, customCases) && (
                <Banner
                  status="warning"
                  container="section"
                  title="Test cases changed since this run"
                  description="These results show the cases as they were when you ran them. Run again to check the cases above."
                />
              )}
              {/* The run's own status, distinct from a verdict: "Couldn't
                  reach the judge" and "Still running..." are not things
                  ResultsPanel can say. Computed since this pane was written
                  and never rendered, so a run that timed out stopped its
                  spinner and showed nothing at all. "Still running..." is
                  also the truthful message -- the worker is allowed far
                  longer than the client waits. */}
              {showRun && status && (view.result || paneLive || view.error || view.timedOut) && (
                <HStack
                  gap={2}
                  align="center"
                  paddingInline={4}
                  paddingBlock={2}
                  style={{
                    background: status.bg,
                    borderBottom: `var(--border-width) solid ${status.border}`,
                  }}
                >
                  <Text type="supporting" weight="medium" style={{ color: status.color }}>
                    {status.label}
                  </Text>
                  {view.timedOut && (
                    // The run is still on the judge, so re-polling is the
                    // fix. This handler existed with no control attached to
                    // it, leaving a candidate who ran out of polling budget
                    // no way back to their own result.
                    <Button
                      size="sm"
                      variant="secondary"
                      label="Check again"
                      onClick={() => onCheckRunAgain(custom ? "custom" : "all")}
                    />
                  )}
                </HStack>
              )}
              <ResultsPanel
                // Distinct instances: rendered at one position they shared a
                // component, so the selected case carried from one tab to
                // the other.
                key={custom ? "results-custom" : "results-official"}
                tests={showRun ? view.tests : latestAttemptTests}
                verdict={
                  showRun
                    ? (view.result?.status ?? null)
                    : ((latestAttempt?.final_verdict ?? latestAttempt?.status) as string | null)
                }
                runtimeMs={showRun ? view.result?.runtime_ms : latestAttempt?.runtime_ms}
                memoryKb={showRun ? view.result?.memory_kb : latestAttempt?.memory_kb}
                isRunning={showRun ? paneLive : submissionPending || latestAttemptPending}
                submitted={!showRun}
                neverSubmitted={attemptsKnown && !latestAttempt}
                outputOnly={outputOnly}
                customRun={custom}
                progressLabel={
                  showRun
                    ? (runProgressSteps[runProgressPhase] ?? runMetrics)
                    : submissionPending
                      ? "Submitting…"
                      : "Judging…"
                }
                error={
                  !showRun
                    ? null
                    : view.timedOut
                      ? "Still running on the judge. Press Check again in a moment."
                      : view.error
                }
                compilerText={showRun ? view.result?.compile_output : latestAttempt?.compile_output}
                compilerIsError={
                  showRun
                    ? view.result?.status === "CE"
                    : (latestAttempt?.final_verdict ?? latestAttempt?.status) === "CE"
                }
                onJumpToCompilerError={
                  showRun && activeTab === runMode ? onJumpToCompilerError : undefined
                }
                examples={custom ? customExamples : sampleExamples}
                cpScoring={cpScoring}
                points={!showRun && cpScoring === "ioi" ? (latestAttempt?.score ?? null) : null}
                totalTests={showRun ? null : latestAttempt?.total_count}
                sampleTests={sampleTests}
                failureNote={latestAttempt?.error_message}
                stale={showRun && Boolean(view.sourceChanged)}
                noSamples={noSamples}
                emptyHint={emptyRunHint({
                  custom,
                  showRun,
                  noExamples: noSamples,
                  sampleTests: sampleTestCount,
                  cp: cpScoring !== null,
                  attemptsKnown,
                })}
                onRunAsCustom={custom ? undefined : onRunSampleAsCustom}
              />
            </>
          );
        })()}
        {activeTab === "attempts" && (
          <VStack gap={4} padding={4}>
            <HStack gap={3} align="center" justify="between" wrap="wrap">
              <Text type="supporting" color="secondary" weight="medium">
                {problemLabel ? `Attempts · ${problemLabel}` : "Attempts"}
              </Text>
              <SegmentedControl
                label="Filter attempts and tests"
                value={testResultFilter}
                onChange={(value) => setTestResultFilter(value as "all" | "failed" | "passed")}
                size="sm"
              >
                <SegmentedControlItem value="all" label="All" />
                <SegmentedControlItem value="failed" label="Failed" />
                <SegmentedControlItem value="passed" label="Passed" />
              </SegmentedControl>
            </HStack>
            {latestAttempt && (
              <VStack
                gap={3}
                paddingBlock={3}
                style={{ borderBottom: "var(--border-width) solid var(--color-border)" }}
              >
                <HStack gap={3} align="center" wrap="wrap">
                  <VerdictBadge
                    variant="full"
                    code={(latestAttempt.final_verdict ?? latestAttempt.status) as VerdictCode}
                  />
                  <Text type="supporting" color="secondary">
                    Attempt #{latestAttempt.attempt_no}
                  </Text>
                </HStack>
                <HStack gap={3} wrap="wrap">
                  <Text type="supporting" color="secondary">
                    {latestAttemptTests
                      ? cpScoring && !latestAttemptPending && latestAttemptTests.length
                        ? passedTests(cpScoring, latestAttemptTests, latestAttempt.total_count)
                        : `${latestAttemptPassed} / ${latestAttemptTests.length} passed`
                      : latestAttemptPending
                        ? "Judging in progress"
                        : "Loading test results"}
                  </Text>
                  <Text type="supporting" color="secondary">
                    Score: {latestAttempt.score ?? "N/A"}
                  </Text>
                  <Text type="supporting" color="secondary">
                    {latestAttempt.runtime_ms != null
                      ? `${latestAttempt.runtime_ms}ms`
                      : "Runtime N/A"}
                  </Text>
                  {memoryLabel(latestAttempt.memory_kb) && (
                    <Text type="supporting" color="secondary">
                      {memoryLabel(latestAttempt.memory_kb)}
                    </Text>
                  )}
                </HStack>
                {latestAttemptFirstFailed ? (
                  <Banner
                    status="error"
                    title={failedTestTitle(latestAttemptFirstFailed)}
                    description={
                      <Text type="supporting">
                        {latestAttemptFirstFailed.verdict ?? "Failed"}
                        {latestAttemptFirstFailed.runtime_ms != null &&
                          ` · ${latestAttemptFirstFailed.runtime_ms}ms`}
                        {memoryLabel(latestAttemptFirstFailed.memory_kb) &&
                          ` · ${memoryLabel(latestAttemptFirstFailed.memory_kb)}`}
                        {failedTestNote(latestAttemptFirstFailed) &&
                          ` · ${failedTestNote(latestAttemptFirstFailed)}`}
                      </Text>
                    }
                  />
                ) : latestAttemptTests?.length &&
                  latestAttemptPassed === latestAttemptTests.length ? (
                  <Text type="supporting" style={{ color: "var(--color-text-green)" }}>
                    {latestAttemptPending
                      ? "All tests back so far passed. Judging is still in progress."
                      : "All visible tests passed."}
                  </Text>
                ) : (
                  <Text type="supporting" color="secondary">
                    {latestAttempt.error_message ||
                      (latestAttemptPending
                        ? "Judging is still in progress. Tests appear in the attempt below as they finish."
                        : latestAttemptTests?.length
                          ? `${latestAttemptTests.length - latestAttemptPassed} of ${latestAttemptTests.length} tests did not get a pass or fail verdict. Each test is listed in the attempt below.`
                          : "Test-case details will appear here when the judge returns them.")}
                  </Text>
                )}
              </VStack>
            )}
            {loadingSubmissions && submissionsList.length === 0 ? (
              <HStack gap={2} align="center" role="status">
                <Spinner size="sm" />
                <Text color="secondary">Loading submissions…</Text>
              </HStack>
            ) : submissionsList.length === 0 ? (
              <VStack gap={2} paddingBlock={3}>
                <Text weight="medium">
                  {problemLabel ? `No attempts on ${problemLabel} yet` : "No attempts yet"}
                </Text>
                <Text type="supporting" color="secondary">
                  Press Submit to send your code to the judge. This list shows only{" "}
                  {problemLabel ? `problem ${problemLabel}` : "this problem"}. Each attempt is
                  scored independently.
                </Text>
              </VStack>
            ) : (
              <VStack gap={0}>
                {visibleAttempts.length === 0 && (
                  <Text color="secondary">No {testResultFilter} attempts yet.</Text>
                )}
                {visibleAttempts.map((sub) => (
                  <AttemptRow
                    key={sub.id}
                    sub={sub}
                    isExpanded={expandedAttemptId === sub.id}
                    tests={testResults[sub.id]}
                    testResultFilter={testResultFilter}
                    toggleExpandAttempt={toggleExpandAttempt}
                    cpScoring={cpScoring}
                    isBest={bestScore?.attemptNo === sub.attempt_no}
                  />
                ))}
              </VStack>
            )}
          </VStack>
        )}
      </VStack>
    </VStack>
  );
}

const AttemptRow = memo(function AttemptRow({
  sub,
  isExpanded,
  tests,
  testResultFilter,
  toggleExpandAttempt,
  cpScoring = null,
  isBest = false,
}: {
  sub: SubmissionAttemptRecord;
  isExpanded: boolean;
  tests: any[] | undefined;
  testResultFilter: TerminalPanelProps["testResultFilter"];
  toggleExpandAttempt: TerminalPanelProps["toggleExpandAttempt"];
  cpScoring?: TerminalPanelProps["cpScoring"];
  /** IOI: this is the attempt that counts. */
  isBest?: boolean;
}) {
  const isPending = sub.status === "QUEUED" || sub.status === "RUNNING";
  const createdAt = new Date(sub.created_at);
  const createdAtLabel = Number.isFinite(createdAt.getTime())
    ? dateTimeFormatter({ hour: "numeric", minute: "numeric", second: "numeric" }).format(createdAt)
    : "Invalid Date";
  const { passedCount, visibleTests } = useMemo(() => {
    if (!isExpanded || !tests) return { passedCount: 0, visibleTests: [] };
    return {
      passedCount: tests.filter((tr) => tr.verdict === "AC").length,
      visibleTests: tests
        .map((tr, originalIndex) => ({ tr, originalIndex }))
        .filter(
          ({ tr }) =>
            testResultFilter === "all" ||
            (testResultFilter === "passed" ? tr.verdict === "AC" : tr.verdict !== "AC")
        ),
    };
  }, [isExpanded, tests, testResultFilter]);
  return (
    <VStack
      gap={2}
      paddingBlock={3}
      style={{ borderBottom: "var(--border-width) solid var(--color-border)" }}
    >
      <Button
        label={`Attempt #${sub.attempt_no}`}
        variant="ghost"
        aria-expanded={isExpanded}
        onClick={() => toggleExpandAttempt(sub.id)}
        style={{
          height: "auto",
          minHeight: "var(--spacing-8)",
          width: "100%",
          paddingInline: 0,
          justifyContent: "space-between",
          textAlign: "start",
        }}
        endContent={
          isExpanded ? (
            <ChevronUp size={14} aria-hidden="true" />
          ) : (
            <ChevronDown size={14} aria-hidden="true" />
          )
        }
      >
        <HStack as="span" gap={3} align="center" wrap="wrap">
          <VerdictBadge
            variant="chip"
            code={(isPending ? sub.status : (sub.final_verdict ?? sub.status)) as VerdictCode}
          />
          <Text type="supporting">Attempt #{sub.attempt_no}</Text>
          <Text type="supporting" color="secondary">
            {attemptLanguageLabel(sub.language)}
          </Text>
          <Text type="supporting" color="secondary" hasTabularNumbers>
            {createdAtLabel}
          </Text>
          {cpScoring === "ioi" && !isPending && (
            <Text type="supporting" weight={isBest ? "medium" : undefined} hasTabularNumbers>
              {outOf(sub.score, null)}
              {isBest ? " · Best, this one counts" : ""}
            </Text>
          )}
        </HStack>
      </Button>
      {isExpanded && (
        <VStack
          gap={3}
          padding={3}
          style={{
            borderInlineStart: "var(--border-width) solid var(--color-border)",
          }}
        >
          {isPending ? (
            <Text type="supporting" color="secondary">
              Grading in progress... Live results will update automatically.
            </Text>
          ) : (
            <>
              <HStack gap={3} wrap="wrap">
                <Text type="supporting" color="secondary">
                  Runtime: {sub.runtime_ms !== null ? `${sub.runtime_ms} ms` : "N/A"}
                </Text>
                {memoryLabel(sub.memory_kb) && (
                  <Text type="supporting" color="secondary">
                    Memory: {memoryLabel(sub.memory_kb)}
                  </Text>
                )}
                <Text type="supporting" color="secondary">
                  Score: {sub.score}
                </Text>
              </HStack>
              {tests ? (
                <VStack gap={2}>
                  <Text type="supporting" color="secondary">
                    {cpScoring && tests.length > 0
                      ? passedTests(cpScoring, tests, sub.total_count)
                      : `${passedCount} / ${tests.length} test cases passed`}
                  </Text>
                  {visibleTests.map(({ tr, originalIndex }: any, idx: number) => {
                    const testNumber = tr.testcase_no ?? tr.test_number ?? originalIndex + 1;
                    return (
                      <HStack
                        key={`${sub.id}-${testNumber}-${idx}`}
                        gap={3}
                        align="center"
                        wrap="wrap"
                        paddingBlock={1}
                      >
                        <Text type="supporting">Test {testNumber}</Text>
                        <VerdictBadge
                          variant="chip"
                          code={(tr.verdict ?? tr.status) as VerdictCode}
                        />
                        {tr.runtime_ms != null && (
                          <Text type="supporting" color="secondary" hasTabularNumbers>
                            {tr.runtime_ms}ms
                          </Text>
                        )}
                        {memoryLabel(tr.memory_kb) && (
                          <Text type="supporting" color="secondary" hasTabularNumbers>
                            {memoryLabel(tr.memory_kb)}
                          </Text>
                        )}
                      </HStack>
                    );
                  })}
                  {tests.length === 0 &&
                    sub.compile_output &&
                    (sub.final_verdict ?? sub.status) === "CE" && (
                      <VStack gap={2}>
                        <Text type="supporting" weight="medium">
                          Compiler output
                        </Text>
                        <CodeBlock
                          code={sub.compile_output}
                          language="text"
                          // Its button writes to the clipboard without an event.
                          onCopy={() => registerOutput(sub.compile_output ?? "")}
                        />
                      </VStack>
                    )}
                  {visibleTests.length === 0 && (
                    <Text type="supporting" color="secondary">
                      {tests.length === 0 && sub.compile_output
                        ? "No tests ran: the code did not compile."
                        : `No ${testResultFilter === "all" ? "" : `${testResultFilter} `}tests in this attempt.`}
                    </Text>
                  )}
                </VStack>
              ) : (
                <Text type="supporting" color="secondary">
                  Loading test results...
                </Text>
              )}
            </>
          )}
        </VStack>
      )}
    </VStack>
  );
});
