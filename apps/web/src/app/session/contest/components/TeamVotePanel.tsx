"use client";
import { useEffect, useState } from "react";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading } from "@astryxdesign/core/Heading";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";

import type { LobbyState } from "@/lib/team-lobby";
import { voteRemainingMs, integrationStatus, shownIntegration } from "@/lib/team-vote";
const duration = (ms: number) => {
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const remainder = String(seconds % 60).padStart(2, "0");
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${remainder}`
    : `${minutes}:${remainder}`;
};
/** Parent dialog owns focus/geometry; shared lobby controller owns every request. */
export function TeamVotePanel({
  state,
  onApprove,
  onWithdraw,
  suspended = false,
  onResults,
}: {
  state: LobbyState;
  onApprove: (revision: number) => void;
  onWithdraw: (revision: number) => void;
  suspended?: boolean;
  onResults?: () => void;
}) {
  const board = state.board,
    vote = board?.submission;
  const [now, setNow] = useState(() => performance.now());
  const [seen, setSeen] = useState<{
    team: string;
    revision: number;
    message: string | null;
  } | null>(null);
  useEffect(() => {
    if (!board || !vote) return;
    setSeen((previous) => ({
      team: board.team.uid,
      revision: vote.revision,
      message:
        previous?.team === board.team.uid && previous.revision !== vote.revision
          ? `Revision changed (${previous.revision} → ${vote.revision}); approvals on the previous revision no longer count.`
          : previous?.team === board.team.uid
            ? previous.message
            : null,
    }));
  }, [board?.team.uid, vote?.revision]);
  useEffect(() => {
    if (!vote) return;
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [vote?.deadline]);
  if (!board || !vote) return <Text>Team approval status is unavailable.</Text>;
  const remaining = voteRemainingMs(
    vote,
    board.server_time,
    state.sampledAt,
    now,
    state.sampledWallAt,
    Date.now()
  );
  const submitted = vote.submitted_revision === vote.revision;
  // Staff marked these members absent: their approvals no longer count.
  const members = board.members ?? [];
  const absent = members.filter((m) => m.absent);
  const meAbsent = members.some((m) => m.is_me && m.absent);
  const disabled =
    meAbsent ||
    suspended ||
    state.pending ||
    state.status !== "team" ||
    !board.allocation.locked ||
    vote.revision === 0 ||
    submitted ||
    remaining <= 0;
  const result = shownIntegration(vote),
    inFlight =
      vote.integration && vote.integration.revision !== result?.revision ? vote.integration : null;
  return (
    <VStack gap={3}>
      <Heading level={3}>
        Revision {vote.revision} · {vote.votes} / {vote.needed}{" "}
        {vote.needed === 1 ? "approval" : "approvals"}
      </Heading>
      {seen?.message && <Text role="status">{seen.message}</Text>}
      {meAbsent ? (
        <Text role="status">
          The organizer marked you absent, so your approval does not count. Ask the staff in the
          room if this is a mistake.
        </Text>
      ) : (
        absent.length > 0 && (
          <Text type="supporting">
            {`Marked absent by the organizer: ${absent.map((m) => m.display_name).join(", ")}. Their approvals do not count, so fewer approvals are needed.`}
          </Text>
        )
      )}
      <HStack gap={2} wrap="wrap" vAlign="center">
        <Button
          label={
            state.pending
              ? "Updating approval…"
              : vote.mine
                ? "Withdraw approval"
                : `Approve revision ${vote.revision}`
          }
          isDisabled={disabled}
          tooltip={
            vote.revision === 0 ? "Submit your part before approving a team revision." : undefined
          }
          onClick={() => (vote.mine ? onWithdraw(vote.revision) : onApprove(vote.revision))}
        />
        {vote.revision > 0 && !submitted && (
          <Text>
            {remaining > 0
              ? `Deadline in ${duration(remaining)}`
              : "Deadline reached. Waiting for server confirmation."}
          </Text>
        )}
      </HStack>
      {!submitted && remaining > 0 && vote.revision > 0 && (
        <Text type="supporting">
          The server submits the current revision at the deadline, regardless of approvals.
        </Text>
      )}
      {vote.submitted_revision !== null && (
        <Text role="status">
          Revision {vote.submitted_revision} submitted
          {vote.submitted_by === "deadline"
            ? " at the deadline"
            : vote.submitted_by === "vote"
              ? " by vote"
              : ""}
          .
        </Text>
      )}
      {state.error && <Text role="alert">{state.error}</Text>}
      {inFlight && (
        <Text role="status">
          Revision {inFlight.revision} integration · {integrationStatus(inFlight)}
        </Text>
      )}
      {result && (
        <Button
          variant="secondary"
          label={`Results for revision ${result.revision} · ${integrationStatus(result)}`}
          onClick={onResults}
          isDisabled={!onResults}
        />
      )}
    </VStack>
  );
}
