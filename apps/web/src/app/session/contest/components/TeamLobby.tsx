"use client";
import { useEffect, useState, type ReactNode } from "react";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading } from "@astryxdesign/core/Heading";
import { Token } from "@astryxdesign/core/Token";
import { Text } from "@astryxdesign/core/Text";
import { VoiceMemberStatus } from "./VoiceMemberStatus";
import { Slider } from "@astryxdesign/core/Slider";
import { voiceMemberRows } from "@/lib/team-voice-members";
import type { TeamVoiceSnapshot } from "@/lib/team-voice-engine";
import { List, ListItem } from "@astryxdesign/core/List";
import { Button } from "@astryxdesign/core/Button";
import { Badge } from "@astryxdesign/core/Badge";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { countdownMs, type LobbyState } from "@/lib/team-lobby";
import { getContest } from "@/lib/proctor-api";
import { contestStartRemaining, watchContestStart } from "@/lib/team-lobby";
const duration = (ms: number) =>
  `${Math.floor(Math.ceil(ms / 1000) / 60)
    .toString()
    .padStart(2, "0")}:${(Math.ceil(ms / 1000) % 60).toString().padStart(2, "0")}`;
/** The contest shell owns security and media. The flexible main column prioritizes
 * phase guidance, voice and part selection; camera and members share the right rail. */
export function TeamLobby({
  state,
  contestUid,
  onClaim,
  onRelease,
  onReady,
  onEnter,
  canEnter = true,
  actions,
  voiceTargetRef,
}: {
  state: LobbyState;
  contestUid: string;
  onClaim: (label: string) => void;
  onRelease: () => void;
  onReady: () => void;
  onEnter: () => void;
  canEnter?: boolean;
  actions?: ReactNode;
  voiceTargetRef?: (node: HTMLElement | null) => void;
}) {
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const hasBoard = Boolean(state.board);
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!hasBoard) return;
    const timer = setInterval(() => setNow(performance.now()), 250);
    return () => clearInterval(timer);
  }, [hasBoard]);
  const [startsAt, setStartsAt] = useState<string | null>(null);
  const [startConfirmed, setStartConfirmed] = useState(false);
  const [scheduleError, setScheduleError] = useState(false);
  const [scheduleAttempt, setScheduleAttempt] = useState(0);
  const hasProjectedStart = Boolean(state.board?.phase.starts_at);
  // Current APIs carry the schedule on existing board polls. Older APIs use
  // bounded metadata refresh while waiting, independent of the faster board polls.
  useEffect(() => {
    if (!hasBoard || hasProjectedStart) return;
    setStartsAt(null);
    setStartConfirmed(false);
    setScheduleError(false);
    return watchContestStart({
      request: () => getContest(contestUid, { includeReference: false }),
      onValue: (start, started) => {
        setStartsAt(start);
        setStartConfirmed(started);
      },
      onError: () => {
        setStartsAt(null);
        setStartConfirmed(false);
        setScheduleError(true);
      },
    });
  }, [contestUid, scheduleAttempt, hasBoard, hasProjectedStart]);
  const board = state.board;
  const own = board?.parts.find((p) => p.holder_is_me);
  const startRemaining = board
    ? contestStartRemaining(startsAt, board, state.sampledAt, now)
    : null;
  const scheduleReady = hasProjectedStart || startConfirmed;
  const enterReady = Boolean(
    canEnter &&
    state.status === "team" &&
    !state.pending &&
    own &&
    board?.phase.name === "locked" &&
    board.allocation.locked &&
    scheduleReady &&
    startRemaining === 0
  );
  if (!board)
    return (
      <VStack gap={4} style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        <HStack gap={3} wrap="wrap" align="center" justify="between">
          <Heading level={1}>Team lobby</Heading>
          {actions}
        </HStack>
        <Text role="status">
          {state.status === "denied"
            ? "Team access unavailable"
            : state.status === "unpublished"
              ? // Say who acts and that nobody here has to. An unexplained
                // "soon" with no retry reads as a broken screen, and a live
                // round spent it ringing invigilators over a working wait.
                "Your team has not been published yet. An invigilator does that when the round is set up. This page keeps checking and fills in on its own."
              : state.status === "error"
                ? `${state.error ?? "Team status unavailable."} Reconnecting…`
                : "Loading your team…"}
        </Text>
        {/* An error status already shows its message above; say it once. */}
        {state.error && state.status !== "error" && <Text role="alert">{state.error}</Text>}
      </VStack>
    );
  const remaining = countdownMs(board, state.sampledAt, now);
  const clock = remaining === null ? null : duration(remaining);
  const phase = board.phase.name;
  const choosing =
    canEnter &&
    state.status === "team" &&
    phase === "choosing" &&
    !board.allocation.locked &&
    remaining !== 0;
  const supportsReadiness = board.readiness_supported === true;
  return (
    <VStack
      gap={2}
      className="team-lobby-content"
      style={{ minWidth: 0, overflowWrap: "anywhere" }}
    >
      <HStack gap={3} wrap="wrap" align="center" justify="between">
        <Heading level={1}>{board.team.name}</Heading>
        {actions}
      </HStack>
      <VStack gap={2} aria-label="Team selection phase">
        <Heading level={2}>
          {phase === "waiting"
            ? remaining === 0
              ? "Team lobby"
              : clock
                ? `Your team lobby opens in ${clock}`
                : "Your team lobby opens soon"
            : phase === "discussion"
              ? board.phase.prompt
              : phase === "choosing"
                ? "Choose your part"
                : "Parts are locked"}
        </Heading>
        {phase === "discussion" && remaining !== 0 && <Text>Claims open in {clock}</Text>}
        {phase === "choosing" && clock !== null && remaining !== 0 && (
          <Text>Parts lock in {clock}</Text>
        )}
        {remaining === 0 && phase !== "locked" && (
          <Text role="status">Checking the next phase…</Text>
        )}
      </VStack>
      {/* The rule about not turning up, said while it can still change what
          someone does. On 3 Dec it was real but unwritten, so every team that
          lost a member learned it by messaging the organizer mid-round, and
          the organizer spent the first half hour being told names.

          Only before parts are locked: once the team is working, an absence
          notice is noise on a screen they are reading for other reasons. */}
      {board.phase.absence_notice && (phase === "waiting" || phase === "discussion") && (
        <VStack gap={1} className="team-lobby-absence" aria-label="If someone does not arrive">
          <HStack gap={2} align="center" wrap="wrap">
            <Badge variant="warning" label="If someone does not arrive" />
          </HStack>
          <Text type="supporting">{board.phase.absence_notice}</Text>
        </VStack>
      )}
      <VStack ref={voiceTargetRef} gap={0} className="team-lobby-voice" />
      {phase === "choosing" && supportsReadiness && (
        <VStack gap={2} className="team-lobby-readiness">
          <ProgressBar
            label={`${board.readiness?.ready ?? 0} of ${board.readiness?.needed ?? 0} locked in`}
            value={board.readiness?.ready ?? 0}
            max={Math.max(1, board.readiness?.needed ?? 1)}
            hasValueLabel
            formatValueLabel={() =>
              `${board.readiness?.ready ?? 0} of ${board.readiness?.needed ?? 0} locked in`
            }
            variant={
              (board.readiness?.ready ?? 0) >= (board.readiness?.needed ?? 1) ? "success" : "accent"
            }
          />
          <HStack gap={3} align="center" wrap="wrap">
            {/* One action, named for what it does. "Ready" meant two
                different things on two screens, and neither said which. */}
            <Button
              variant="primary"
              // Fixed text on purpose: a label that changes with state
              // changes the button's width, and this row sits above a list
              // people are reading. The bar beside it carries the state.
              label="Lock in my part"
              isDisabled={
                !choosing ||
                !own ||
                state.pending ||
                !board.readiness?.can_ready ||
                board.readiness?.mine
              }
              onClick={() => {
                setPendingAction("Locking you in…");
                onReady();
              }}
            />
            <Text type="supporting">
              {board.allocation.locks_at
                ? "Changing part unlocks you. Anything still unpicked is handed out when the timer ends."
                : "Changing part unlocks you."}
            </Text>
          </HStack>
        </VStack>
      )}
      {phase === "locked" && (
        <VStack gap={2}>
          <HStack gap={2} align="center" wrap="wrap">
            <Text>
              {own
                ? `You have part ${own.label}, ${own.title || own.problem_label}.`
                : "Waiting for your assignment."}
            </Text>
            {own && <Badge variant="success" label="Assigned" />}
          </HStack>
          <Button
            variant="primary"
            isDisabled={!enterReady}
            onClick={() => {
              if (enterReady) onEnter();
            }}
            label="Enter workspace"
          />
          {startRemaining !== null && startRemaining > 0 && (
            <Text>Contest starts in {duration(startRemaining)}</Text>
          )}
          {(startRemaining === null || (startRemaining === 0 && !scheduleReady)) && (
            <Text role="status">
              {scheduleError
                ? "Contest start time unavailable. Retry or use Help."
                : "Checking the contest start time…"}
            </Text>
          )}
          {scheduleError && !hasProjectedStart && (
            <Button
              label="Retry start time"
              variant="secondary"
              onClick={() => setScheduleAttempt((attempt) => attempt + 1)}
            />
          )}
        </VStack>
      )}
      <VStack gap={0} className="team-lobby-feedback">
        {/* A failed poll keeps the last good board: say it is stale, as the
            no-board view does, since the voice panel may show other notices. */}
        {state.status === "error" ? (
          <Text role="status">{`${state.error ?? "Team status unavailable."} Reconnecting…`}</Text>
        ) : (
          state.error && <Text role="alert">{state.error}</Text>
        )}
        {state.pending && <Text role="status">{pendingAction ?? "Updating your part…"}</Text>}
      </VStack>
      <VStack gap={2}>
        <Heading level={2}>Parts</Heading>
        {/* A part is a choice, so each one is the control that takes it --
            not a row with the action parked at its far edge and the thing you
            need to read in order to choose hidden behind "Details". */}
        <div className="team-lobby-parts" role="group" aria-label="Parts">
          {board.parts.map((part) => {
            const mine = part.holder_is_me;
            const taken = part.holder !== null && !mine;
            const pick = () => {
              if (!choosing || state.pending || taken) return;
              if (mine) {
                setPendingAction(`Releasing part ${part.label}…`);
                onRelease();
              } else {
                setPendingAction(`Claiming part ${part.label}…`);
                onClaim(part.label);
              }
            };
            return (
              <button
                key={part.label}
                type="button"
                aria-pressed={mine}
                aria-label={
                  mine
                    ? `Release part ${part.label}`
                    : taken
                      ? `Part ${part.label}, held by ${part.holder}`
                      : `Claim part ${part.label}`
                }
                disabled={!choosing || state.pending || taken}
                onClick={pick}
                className="team-lobby-part-card"
                data-state={mine ? "mine" : taken ? "taken" : "open"}
              >
                <HStack gap={2} align="center" style={{ width: "100%", minWidth: 0 }}>
                  <Text type="label" style={{ flexShrink: 0 }}>
                    {part.problem_label || part.label}
                  </Text>
                  <Text
                    style={{
                      // The title gives way first, then the name beside it.
                      flex: "1 9999 auto",
                      minWidth: 0,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      textAlign: "start",
                    }}
                  >
                    {part.title || part.problem_label}
                  </Text>
                  {mine ? (
                    <Badge variant="success" label="Yours" />
                  ) : taken ? (
                    <Badge
                      variant="neutral"
                      style={{ minWidth: 0 }}
                      // The list of members beside the cards has the name whole.
                      label={
                        <span
                          title={part.holder ?? undefined}
                          style={{
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {part.holder ?? "Taken"}
                        </span>
                      }
                    />
                  ) : (
                    <Badge variant="info" label="Open" />
                  )}
                </HStack>
                {part.summary && (
                  <Text type="supporting" style={{ textAlign: "start" }}>
                    {part.summary}
                  </Text>
                )}
                {mine && (
                  <Text type="supporting" style={{ textAlign: "start" }}>
                    Select again to let it go
                  </Text>
                )}
              </button>
            );
          })}
        </div>
      </VStack>
    </VStack>
  );
}

/** One assignment roster in the shell's right column, below its stable camera. */
export function TeamLobbyMembers({
  state,
  snapshot = null,
  onVolume,
}: {
  state: LobbyState;
  snapshot?: TeamVoiceSnapshot | null;
  onVolume?: (uid: string, volume: number) => void;
}) {
  if (!state.board) return null;
  return (
    <VStack
      as="aside"
      aria-label="Team members and assignments"
      className="team-lobby-members"
      gap={0}
      style={{ minWidth: 0, overflowWrap: "anywhere" }}
    >
      <List density="compact" hasDividers header={<Heading level={2}>Members</Heading>}>
        {voiceMemberRows(state.board, snapshot).map(({ member, key, peer, status }) => (
          <ListItem
            key={key}
            // A node label wraps; a plain string would truncate long names unreadably.
            label={<Text>{`${member.display_name}${member.is_me ? " (you)" : ""}`}</Text>}
            description={
              <Text>{member.part_label ? `Part ${member.part_label}` : "No part selected"}</Text>
            }
            endContent={
              <HStack gap={2} align="center">
                <VoiceMemberStatus name={member.display_name} status={status} />
                {peer && onVolume && (
                  <Slider
                    label={`${member.display_name} volume`}
                    isLabelHidden
                    valueDisplay="none"
                    value={peer.volume * 100}
                    min={0}
                    max={100}
                    // The thumb reaches past both ends of the track.
                    style={{
                      width: "calc(var(--spacing-8) * 2)",
                      marginInline: "var(--spacing-1)",
                    }}
                    onChange={(value: number) => onVolume(peer.memberUid, value / 100)}
                  />
                )}
                {member.absent ? (
                  <Token label="Absent" />
                ) : state.board?.readiness_supported === true &&
                  state.board.phase.name === "choosing" ? (
                  <Token label={member.ready ? "Ready" : "Not ready"} />
                ) : member.assigned_by === "auto" ? (
                  <Token label="Auto-assigned" />
                ) : null}
              </HStack>
            }
          />
        ))}
      </List>
    </VStack>
  );
}
