import { memo, type ComponentProps, type Dispatch, type SetStateAction } from "react";
import { BookOpen, Bookmark, Camera, ChevronLeft, MessageCircle } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { useTooltip } from "@astryxdesign/core/Tooltip";
import { Text } from "@astryxdesign/core/Text";
import { CutText } from "@/components/CutText";
import { problemLetter, titleWithoutLabel } from "./problem-letter";
import { type Question } from "./questions";

export interface QuestionStatus {
  label: string;
  shortLabel: string;
  color: string;
  bg: string;
  border: string;
  /** IOI: the best score so far, such as "163 of 250 points". */
  points?: string;
}

export interface QuestionRailProps {
  questions: Question[];
  teamPartLabels?: Record<string, string>;
  activeQ: number;
  switchQuestion: (idx: number) => void;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: Dispatch<SetStateAction<boolean>>;
  questionStatusMap: Record<string, QuestionStatus>;
  acceptedQuestionCount: number;
  /** IOI: the sum of the best scores, such as "413 of 1000 points". */
  totalScore?: string | null;
  markedQuestionIds: string[];
  cameraPreviewAvailable: boolean;
  cameraPreviewVisible: boolean;
  onToggleCameraPreview: () => void;
  /** Whether the full-screen C++ reference is showing instead of the split view. */
  referenceOpen: boolean;
  onToggleReference: () => void;
  /** The documentation assistant chat, opened beside this rail. */
  assistantOpen?: boolean;
  onToggleAssistant?: () => void;
}

export const QuestionRail = memo(function QuestionRail({
  questions,
  teamPartLabels,
  activeQ,
  switchQuestion,
  sidebarCollapsed,
  setSidebarCollapsed,
  questionStatusMap,
  acceptedQuestionCount,
  totalScore = null,
  markedQuestionIds,
  cameraPreviewAvailable,
  cameraPreviewVisible,
  onToggleCameraPreview,
  referenceOpen,
  onToggleReference,
  assistantOpen = false,
  onToggleAssistant,
}: QuestionRailProps) {
  const markedCount = questions.filter((question) =>
    markedQuestionIds.includes(question.id)
  ).length;
  return (
    <VStack
      as="aside"
      className="contest-question-rail"
      aria-label="Contest questions"
      width={sidebarCollapsed ? "calc(var(--spacing-10) + var(--spacing-4))" : 220}
      style={{
        flexShrink: 0,
        paddingBottom:
          !sidebarCollapsed && cameraPreviewAvailable ? "calc(var(--spacing-10) * 4)" : 0,
        minHeight: 0,
        minWidth: 0,
        overflow: "hidden",
        borderRight: "var(--border-width) solid var(--color-border)",
        background: "var(--color-background-body)",
      }}
    >
      <HStack
        padding={sidebarCollapsed ? 2 : 4}
        gap={2}
        align="center"
        justify={sidebarCollapsed ? "center" : "between"}
        style={{ flexShrink: 0, borderBottom: "var(--border-width) solid var(--color-border)" }}
      >
        {!sidebarCollapsed && (
          <VStack gap={2} style={{ flex: 1, minWidth: 0 }}>
            <Text type="label">Questions</Text>
            <Text type="supporting" hasTabularNumbers>
              {acceptedQuestionCount} of {questions.length} accepted
            </Text>
            {totalScore && (
              <Text type="supporting" weight="medium" hasTabularNumbers>
                Total: {totalScore}
              </Text>
            )}
            {markedCount > 0 && (
              <Text type="supporting" color="secondary" hasTabularNumbers aria-live="polite">
                {markedCount} for later
              </Text>
            )}
          </VStack>
        )}
        <IconButton
          label={sidebarCollapsed ? "Expand questions list" : "Collapse questions list"}
          tooltip={sidebarCollapsed ? "Expand questions list" : "Collapse questions list"}
          variant="secondary"
          size="sm"
          // One icon that turns: WebKit tells a button nothing about a pointer that leaves
          // once a press has taken the icon under it away, and the hint would stay open.
          icon={
            <ChevronLeft
              size={16}
              style={{ transform: sidebarCollapsed ? "rotate(180deg)" : undefined }}
            />
          }
          onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
        />
      </HStack>
      {/* Side by side when the rail is open; stacked icons when it is collapsed. */}
      {(() => {
        const toggles = (
          <>
            <RailToggle
              label="C++ reference"
              text="Reference"
              tooltip="References"
              // Beside it is the other toggle, unless the two are stacked.
              placement={sidebarCollapsed ? "end" : "above"}
              icon={BookOpen}
              isOn={referenceOpen}
              collapsed={sidebarCollapsed}
              onClick={onToggleReference}
            />
            {onToggleAssistant && (
              <RailToggle
                label="Docs assistant"
                text="Ask docs"
                tooltip="Ask Docs"
                icon={MessageCircle}
                isOn={assistantOpen}
                collapsed={sidebarCollapsed}
                onClick={onToggleAssistant}
              />
            )}
          </>
        );
        return sidebarCollapsed ? (
          // Same padding as the question list below, so both columns line up.
          <VStack gap={1} padding={2} style={{ flexShrink: 0, paddingBottom: 0 }}>
            {toggles}
          </VStack>
        ) : (
          <HStack gap={1} padding={2} style={{ flexShrink: 0, paddingBottom: 0 }}>
            {toggles}
          </HStack>
        );
      })()}
      <VStack
        as="nav"
        aria-label="Choose a question"
        gap={1}
        padding={2}
        isScrollable
        style={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          overflowX: "hidden",
          overflowY: "auto",
        }}
      >
        {questions.length === 0 && !sidebarCollapsed && <Text type="supporting">No questions</Text>}
        {questions.map((q, i) => {
          const qStatus = questionStatusMap[q.id];
          const letter = problemLetter(q, i);
          const displayTitle = titleWithoutLabel(q.title, letter);
          const accepted = qStatus.shortLabel === "AC";
          const rejected = qStatus.shortLabel === "Review";
          const statusColor = accepted
            ? "var(--verdict-ac)"
            : rejected
              ? "var(--verdict-wa)"
              : "var(--color-text-secondary)";
          const marked = markedQuestionIds.includes(q.id);
          // Led by the label: the collapsed rail may show only part of it.
          const accessibleLabel = `${displayTitle ? `${letter}. ${displayTitle}` : letter}${teamPartLabels?.[q.id] ? ` · ${teamPartLabels[q.id]}` : ""} · ${qStatus.label}${marked ? " · Marked for later" : ""}`;
          return (
            <HintButton
              key={q.id}
              className="contest-question-button"
              label={accessibleLabel}
              hint={accessibleLabel}
              aria-current={activeQ === i ? "page" : undefined}
              variant={activeQ === i ? "secondary" : "ghost"}
              onClick={() => switchQuestion(i)}
              width={sidebarCollapsed ? "var(--spacing-10)" : "100%"}
              style={{
                position: "relative",
                background:
                  activeQ === i
                    ? "var(--color-background-question-active)"
                    : accepted
                      ? "var(--color-background-question-accepted)"
                      : rejected
                        ? "var(--color-background-question-review)"
                        : undefined,
                height: sidebarCollapsed ? "var(--spacing-10)" : "auto",
                minHeight: "var(--spacing-10)",
                textAlign: sidebarCollapsed ? "center" : "left",
                alignItems: "center",
                flexShrink: 0,
                padding: sidebarCollapsed ? 0 : "var(--spacing-2)",
                justifyContent: sidebarCollapsed ? "center" : "start",
              }}
            >
              {marked && (
                <Bookmark
                  size={10}
                  fill="currentColor"
                  aria-hidden="true"
                  style={{
                    position: "absolute",
                    top: "var(--spacing-1)",
                    right: "var(--spacing-1)",
                    color: "var(--color-text-primary)",
                  }}
                />
              )}
              {sidebarCollapsed ? (
                <HStack
                  gap={0}
                  align="center"
                  justify="center"
                  style={{
                    position: "relative",
                    width: "var(--spacing-10)",
                    height: "var(--spacing-10)",
                    flexShrink: 0,
                  }}
                >
                  <Text
                    type="label"
                    style={{
                      color: accepted || rejected ? statusColor : undefined,
                      lineHeight: 1,
                      // A label is up to 8 characters; the box is 40 px. One
                      // line, cut with an ellipsis; the tooltip has it whole.
                      display: "block",
                      minWidth: 0,
                      maxWidth: "100%",
                      paddingInline: letter.length > 3 ? "var(--spacing-1)" : undefined,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {letter}
                  </Text>
                </HStack>
              ) : (
                <HStack
                  gap={3}
                  align="center"
                  width="100%"
                  style={{ paddingRight: marked ? "var(--spacing-2)" : undefined }}
                >
                  <HStack
                    align="center"
                    justify="center"
                    style={{
                      flexShrink: 0,
                      // A label is up to 8 characters: the box grows, never clips.
                      minWidth: "var(--spacing-8)",
                      paddingInline: letter.length > 2 ? "var(--spacing-1)" : undefined,
                      height: "var(--spacing-8)",
                      borderRadius: "var(--radius-element)",
                      color: statusColor,
                      background: "var(--color-background-body)",
                    }}
                  >
                    <Text type="label" style={{ color: "inherit" }}>
                      {letter}
                    </Text>
                  </HStack>
                  <VStack gap={0.5} style={{ flex: 1, minWidth: 0 }}>
                    <CutText type="label" maxLines={1} hasTruncateTooltip={false}>
                      {displayTitle}
                    </CutText>
                    {qStatus.points && (
                      <Text type="supporting" color="secondary" hasTabularNumbers>
                        {qStatus.points}
                      </Text>
                    )}
                    {teamPartLabels?.[q.id] && (
                      <Text type="supporting" style={{ overflowWrap: "anywhere" }}>
                        {teamPartLabels[q.id]}
                      </Text>
                    )}
                  </VStack>
                </HStack>
              )}
            </HintButton>
          );
        })}
      </VStack>
      {sidebarCollapsed && (
        <HStack
          padding={2}
          style={{
            flexShrink: 0,
            borderTop: "var(--border-width) solid var(--color-border)",
          }}
        >
          <HintButton
            label={cameraPreviewVisible ? "Hide camera preview" : "Show camera preview"}
            hint={
              cameraPreviewAvailable
                ? cameraPreviewVisible
                  ? "Hide camera preview"
                  : "Show camera preview"
                : "Camera preview is not available yet"
            }
            icon={<Camera size={16} />}
            isIconOnly
            variant="secondary"
            size="sm"
            aria-expanded={cameraPreviewVisible}
            aria-controls="contest-camera-preview"
            isDisabled={!cameraPreviewAvailable}
            onClick={onToggleCameraPreview}
            style={{
              width: "100%",
              height: "var(--spacing-8)",
              aspectRatio: "auto",
              border: "var(--border-width) solid var(--color-border)",
            }}
          />
        </HStack>
      )}
    </VStack>
  );
});

/** The library's Button shows its hint above itself: in a column that is over the next
 * button, where it takes the press meant for that one. This one shows it at the side. */
function HintButton({
  hint,
  placement = "end",
  ...button
}: ComponentProps<typeof Button> & { hint: string; placement?: "above" | "end" }) {
  const tooltip = useTooltip({ placement });
  // A hint that repeats the name is not read out a second time.
  const describedBy = hint === button.label ? undefined : tooltip.describedBy;
  return (
    <>
      <Button
        {...button}
        ref={tooltip.ref}
        aria-describedby={describedBy}
        // A disabled button with a tooltip, even an empty one, can still be reached.
        tooltip={button.isDisabled ? "" : undefined}
      />
      {tooltip.renderTooltip(hint)}
    </>
  );
}

function RailToggle({
  label,
  text,
  tooltip,
  placement,
  icon: Icon,
  isOn,
  collapsed,
  onClick,
}: {
  label: string;
  text: string;
  tooltip: string;
  placement?: "above" | "end";
  icon: typeof BookOpen;
  isOn: boolean;
  collapsed: boolean;
  onClick: () => void;
}) {
  return (
    <HintButton
      label={label}
      hint={tooltip}
      placement={placement}
      variant={isOn ? "primary" : "secondary"}
      size="sm"
      onClick={onClick}
      aria-pressed={isOn}
      style={{
        width: "100%",
        // Shares the row with the other toggle; stacked when collapsed.
        ...(collapsed ? {} : { flex: 1, minWidth: 0 }),
        height: "var(--spacing-10)",
        padding: collapsed ? 0 : "var(--spacing-1)",
        justifyContent: "center",
      }}
    >
      {collapsed ? (
        <HStack gap={0} align="center" justify="center" style={{ flexShrink: 0 }}>
          <Icon size={16} aria-hidden="true" />
        </HStack>
      ) : (
        <HStack gap={1} align="center" justify="center" style={{ minWidth: 0 }}>
          <Icon size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
          <CutText
            type="label"
            color={isOn ? "inherit" : undefined}
            maxLines={1}
            hasTruncateTooltip={false}
          >
            {text}
          </CutText>
        </HStack>
      )}
    </HintButton>
  );
}
