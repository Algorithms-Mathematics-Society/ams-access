"use client";
import { useEffect, useState } from "react";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Spinner } from "@astryxdesign/core/Spinner";

import type { LobbyState } from "@/lib/team-lobby";
import { voteRemainingMs, integrationStatus, shownIntegration } from "@/lib/team-vote";
const clock = (ms: number) => {
  const seconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${rest}`
    : `${minutes}:${rest}`;
};
/** The parent dialog owns focus and geometry; the lobby controller owns every
 *  request. This is the one control that sends the team's work. */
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
  const board = state.board;
  const vote = board?.submission;
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!vote) return;
    const timer = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(timer);
  }, [vote?.deadline]);
  if (!board || !vote) return <Text>Approval status is unavailable.</Text>;
  const remaining = voteRemainingMs(
    vote,
    board.server_time,
    state.sampledAt,
    now,
    state.sampledWallAt,
    Date.now()
  );
  const submitted = vote.submitted_revision === vote.revision;
  const members = board.members ?? [];
  const absent = members.filter((m) => m.absent);
  const meAbsent = members.some((m) => m.is_me && m.absent);
  const nothingYet = vote.revision === 0;
  const disabled =
    meAbsent ||
    suspended ||
    state.pending ||
    state.status !== "team" ||
    !board.allocation.locked ||
    nothingYet ||
    submitted ||
    remaining <= 0;
  // A greyed button says only that it cannot be pressed, never why, and on
  // 4 December a team read that as the app being broken. Every reason is
  // already known here, so say it. Ordered by what a member can act on.
  // Only the reasons nothing else already shows: the deadline has its own
  // line, an empty revision its own button label, and a sent revision its
  // own badge. These four said nothing at all.
  const blockedBecause = meAbsent
    ? "You are marked absent, so your approval is not counted. Ask an invigilator to mark you present."
    : !board.allocation.locked
      ? "Parts are not locked yet. This opens once your team has chosen."
      : suspended
        ? "Your session is paused."
        : state.status !== "team"
          ? "Reconnecting to your team\u2026"
          : null;

  const result = shownIntegration(vote);
  const running =
    vote.integration && vote.integration.revision !== result?.revision ? vote.integration : null;
  return (
    <VStack
      gap={3}
      style={{
        padding: "var(--spacing-4)",
        borderRadius: "var(--radius-container)",
        background: "var(--color-background-surface)",
      }}
    >
      <ProgressBar
        label={`${vote.votes} of ${vote.needed} done`}
        value={vote.votes}
        max={Math.max(1, vote.needed)}
        hasValueLabel
        formatValueLabel={() => `${vote.votes} of ${vote.needed} done`}
        variant={vote.votes >= vote.needed ? "success" : "accent"}
      />
      <HStack gap={3} align="center" wrap="wrap">
        <Button
          label={
            state.pending
              ? "Saving…"
              : vote.mine
                ? "I'm not done"
                : nothingYet
                  ? "Submit your part first"
                  : "My part is done"
          }
          variant={vote.mine ? "secondary" : "primary"}
          isDisabled={disabled}
          onClick={() => (vote.mine ? onWithdraw(vote.revision) : onApprove(vote.revision))}
        />
        {blockedBecause ? (
          <Text type="supporting">{blockedBecause}</Text>
        ) : (
          !submitted &&
          !nothingYet && (
            <Text type="supporting">
              {remaining > 0
                ? `Sent when everyone is done, or in ${clock(remaining)}`
                : "Deadline reached. Waiting for the server."}
            </Text>
          )
        )}
        {submitted && (
          <Badge
            variant="success"
            label={`Revision ${vote.submitted_revision} sent${
              vote.submitted_by === "deadline" ? " at the deadline" : ""
            }`}
          />
        )}
      </HStack>
      {/* A team short a member sees a count that cannot complete and, until
          now, nothing about why or what to do. The app cannot tell "not here"
          from "still working", so it says the rule rather than guessing: an
          organizer marks the missing member absent and the count drops to the
          people who came. Shown only once somebody is waiting on somebody,
          and never when a member is already marked absent. */}
      {!submitted &&
        !nothingYet &&
        !absent.length &&
        vote.votes > 0 &&
        vote.votes < vote.needed && (
          <Text type="supporting">
            {/* One string, not JSX text around expressions: the formatter is
              free to break those onto their own lines, and each break renders
              as a space -- "1 teammate ." with a gap before the stop. */}
            {`Waiting on ${vote.needed - vote.votes} ${
              vote.needed - vote.votes === 1 ? "teammate" : "teammates"
            }. If someone did not come, ask an invigilator to mark them absent — the count then drops to the people who did.`}
          </Text>
        )}
      {meAbsent ? (
        <Banner
          status="warning"
          title="You are marked absent"
          description="Your approval does not count. Speak to the staff in the room."
        />
      ) : (
        absent.length > 0 && (
          <Text type="supporting">
            Marked absent: {absent.map((m) => m.display_name).join(", ")}. Fewer approvals are
            needed.
          </Text>
        )
      )}
      {state.error && <Banner status="error" title={state.error} />}
      {running && (
        <HStack gap={2} align="center">
          <Spinner size="sm" />
          <Text type="supporting">
            Revision {running.revision} · {integrationStatus(running)}
          </Text>
        </HStack>
      )}
      {result && onResults && (
        <Button
          variant="secondary"
          size="sm"
          label={`Revision ${result.revision} · ${integrationStatus(result)}`}
          onClick={onResults}
        />
      )}
    </VStack>
  );
}
