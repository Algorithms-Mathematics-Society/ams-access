import {
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type Ref,
} from "react";
import { copyFromProblem, dragFromProblem } from "../clipboard-provenance";
import { HStack, VStack, StackItem } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TabList, Tab } from "@astryxdesign/core/TabList";
import { IconButton } from "@astryxdesign/core/IconButton";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { Bookmark } from "lucide-react";
import { type ProblemSectionKey } from "./markdown";
import { problemLetter } from "./problem-letter";
import { type Question } from "./questions";
import { Restrictions } from "./Restrictions";
import { CpDetails } from "./CpDetails";
import { cpTimeLimitLabel } from "../cp-question";
import type { ClassicMode } from "../classic-scoring";

export interface ProblemPaneProps {
  problemPaneWidth: number;
  availableProblemTabs: ProblemSectionKey[];
  activeProblemTab: ProblemSectionKey;
  setProblemTab: (tab: ProblemSectionKey) => void;
  questions: Question[];
  activeQ: number;
  problemBodyHtml: string;
  handleProblemBodyClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  markedQuestionIds: string[];
  toggleQuestionMark: (id: string) => void;
  /** ICPC or IOI scoring, for the Judging section. */
  classicMode?: ClassicMode | null;
  rulesConfirmed?: boolean;
  penaltyMinutes?: number | null;
  /** Some of this problem's images are still on their way. */
  imagesPending?: boolean;
  /** Below the part that scrolls: where the room's notices stand. */
  footRef?: Ref<HTMLDivElement>;
}

export const ProblemPane = memo(function ProblemPane({
  problemPaneWidth,
  availableProblemTabs,
  activeProblemTab,
  setProblemTab,
  questions,
  activeQ,
  problemBodyHtml,
  handleProblemBodyClick,
  markedQuestionIds,
  toggleQuestionMark,
  classicMode,
  rulesConfirmed,
  penaltyMinutes,
  imagesPending = false,
  footRef,
}: ProblemPaneProps) {
  // One object for one text: React builds the statement again for a new object.
  const statementHtml = useMemo(() => ({ __html: problemBodyHtml }), [problemBodyHtml]);
  const question = questions[activeQ];
  // Every problem has its own place in this one box: a new one starts at its title, and
  // one that was read before is where it was left.
  const boxRef = useRef<HTMLDivElement>(null);
  const placesRef = useRef(new Map<string, number>());
  const questionId = question?.id ?? "";
  useLayoutEffect(() => {
    if (boxRef.current) boxRef.current.scrollTop = placesRef.current.get(questionId) ?? 0;
  }, [questionId]);
  const marked = question ? markedQuestionIds.includes(question.id) : false;
  const hasPoints =
    typeof question?.points === "number" &&
    Number.isFinite(question.points) &&
    question.points >= 0;
  const hasTimeLimit =
    typeof question?.time_limit_ms === "number" &&
    Number.isFinite(question.time_limit_ms) &&
    question.time_limit_ms > 0;
  // Null when the problem carries no usable limit: no line, never "0 s".
  const cpTimeLimit =
    question?.judge_engine === "cp" && question.cp ? cpTimeLimitLabel(question.cp) : null;
  const hasMemoryLimit =
    typeof question?.memory_limit_mb === "number" &&
    Number.isFinite(question.memory_limit_mb) &&
    question.memory_limit_mb > 0;
  return (
    <VStack
      className="contest-problem-pane"
      onCopy={(event) => copyFromProblem(event, window.getSelection())}
      onDragStart={(event) => dragFromProblem(event, window.getSelection())}
      width={`${problemPaneWidth}%`}
      style={{
        minWidth: "calc(var(--spacing-10) * 6 + var(--spacing-5))",
        flexShrink: 1,
        minHeight: 0,
        borderRight: "var(--border-width) solid var(--color-border)",
        background: "var(--color-background-body)",
      }}
    >
      <HStack
        paddingInline={5}
        gap={3}
        align="center"
        justify="between"
        minHeight="var(--spacing-12)"
        style={{ flexShrink: 0, borderBottom: "var(--border-width) solid var(--color-border)" }}
      >
        <Text type="label">
          Problem {problemLetter(question, question?.order_index ?? activeQ)}
        </Text>
        <Text type="supporting" color="secondary" hasTabularNumbers>
          {activeQ + 1} of {questions.length}
        </Text>
      </HStack>
      <StackItem
        ref={boxRef}
        size="fill"
        isScrollable
        onScroll={(event) => placesRef.current.set(questionId, event.currentTarget.scrollTop)}
      >
        <VStack
          as="article"
          gap={6}
          padding={5}
          className="contest-problem-article"
          style={{ overflowWrap: "anywhere", paddingBottom: "var(--spacing-8)" }}
        >
          <VStack gap={4}>
            <HStack gap={3} justify="between" align="start">
              <Heading level={2} accessibilityLevel={1} style={{ flex: 1, minWidth: 0 }}>
                {question?.title}
              </Heading>
              {question && (
                <IconButton
                  label={marked ? "Marked for later" : "Mark for later"}
                  aria-pressed={marked}
                  tooltip={marked ? "Marked for later: remove reminder" : "Mark for later"}
                  variant="secondary"
                  size="sm"
                  icon={
                    <Bookmark
                      size={16}
                      fill={marked ? "currentColor" : "none"}
                      aria-hidden="true"
                    />
                  }
                  onClick={() => toggleQuestionMark(question.id)}
                  style={{ flexShrink: 0 }}
                />
              )}
            </HStack>
            {(hasPoints || hasTimeLimit || hasMemoryLimit || Boolean(cpTimeLimit)) && (
              <MetadataList
                columns={3}
                label={{ position: "top" }}
                className="contest-problem-limits"
                style={{
                  padding: "var(--spacing-4)",
                  background: "var(--color-background-surface)",
                  borderRadius: "var(--radius-element)",
                }}
              >
                {hasPoints && (
                  <MetadataListItem label="Points">
                    <Text weight="medium" hasTabularNumbers>
                      {question.points}
                    </Text>
                  </MetadataListItem>
                )}
                {hasTimeLimit && question.judge_engine !== "cp" && (
                  <MetadataListItem label="Time limit">
                    <Text weight="medium" hasTabularNumbers>
                      {question.time_limit_ms! / 1000} s
                    </Text>
                  </MetadataListItem>
                )}
                {cpTimeLimit && (
                  <MetadataListItem label="Time limit">
                    <Text weight="medium" hasTabularNumbers>
                      {cpTimeLimit}
                    </Text>
                  </MetadataListItem>
                )}
                {hasMemoryLimit && (
                  <MetadataListItem label="Memory limit">
                    <Text weight="medium" hasTabularNumbers>
                      {question.memory_limit_mb} MB
                    </Text>
                  </MetadataListItem>
                )}
              </MetadataList>
            )}
          </VStack>
          {availableProblemTabs.length > 1 && (
            <TabList
              value={activeProblemTab}
              onChange={(tab) => setProblemTab(tab as ProblemSectionKey)}
              size="sm"
              layout="fill"
              hasDivider
              aria-label="Problem sections"
            >
              {availableProblemTabs.map((tab) => (
                <Tab
                  key={tab}
                  value={tab}
                  label={
                    tab === "statement"
                      ? "Statement"
                      : tab === "examples"
                        ? "Examples"
                        : "Constraints"
                  }
                />
              ))}
            </TabList>
          )}
          {imagesPending && (
            <Text type="supporting" role="status">
              The images of this problem are still loading.
            </Text>
          )}
          {/* Sanitized HTML is a content sink, not a layout wrapper. Keep its native event target. */}
          <div
            className="pb-body pb-body-editorial"
            onClick={handleProblemBodyClick}
            dangerouslySetInnerHTML={statementHtml}
          />
          {activeProblemTab === "statement" &&
            questions[activeQ] &&
            (questions[activeQ].judge_engine === "cp" ? (
              <CpDetails
                question={questions[activeQ]}
                mode={classicMode}
                confirmed={rulesConfirmed}
                penaltyMinutes={penaltyMinutes}
              />
            ) : (
              <Restrictions question={questions[activeQ]} />
            ))}
        </VStack>
      </StackItem>
      <VStack ref={footRef} gap={0} style={{ flexShrink: 0 }} />
    </VStack>
  );
});
