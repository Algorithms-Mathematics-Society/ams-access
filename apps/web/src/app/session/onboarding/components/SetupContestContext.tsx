import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { ContestSponsor } from "@/components/ContestSponsor";
import { INVITED_CONTESTS_KEY } from "@/app/home/components/invited-contests";
import type { InvitedContest } from "@/app/home/components/types";
import { cachedQuery } from "@/lib/api-client";
import type { ContestIndex } from "@/lib/proctor-api";
import { dateTimeFormatter } from "@/lib/date-time-format";

export function SetupContestContext({
  contest,
  contestId,
  failed,
  dryRun,
  sponsorPlacement,
}: {
  contest: ContestIndex | null;
  contestId: string | null;
  /** The contest could not be loaded, so nothing is on its way. */
  failed: boolean;
  dryRun: boolean;
  sponsorPlacement?: "introduction" | "waiting";
}) {
  if (!contestId) return null;
  // Home has shown it a moment ago. The server's answer replaces this.
  const known = contest
    ? undefined
    : cachedQuery<InvitedContest[]>(INVITED_CONTESTS_KEY)?.find((item) => item.id === contestId);
  const waiting = !contest && !failed;
  const start = new Date(contest?.starts_at ?? known?.start_at ?? "");
  const startLabel = Number.isFinite(start.getTime())
    ? dateTimeFormatter({ dateStyle: "medium", timeStyle: "short" }).format(start)
    : waiting
      ? null
      : "Start time unavailable";
  return (
    <HStack
      as="section"
      aria-label="Contest setup context"
      gap={4}
      justify="between"
      align="start"
      wrap="wrap"
      style={{
        paddingBlock: "var(--spacing-3)",
        borderBottom: "var(--border-width) solid var(--color-border)",
        minWidth: 0,
      }}
    >
      <VStack gap={1} style={{ minWidth: 0, flex: "1 1 50%" }}>
        <Text type="supporting" color="secondary">
          {dryRun ? "Practicing setup for" : "Setting up for"}
        </Text>
        <Text weight="semibold" style={{ overflowWrap: "anywhere" }}>
          {contest?.title || known?.title || (waiting ? "\u00a0" : "Contest details unavailable")}
        </Text>
        {sponsorPlacement && contest && (
          <ContestSponsor contestId={contest.uid} placement={sponsorPlacement} />
        )}
      </VStack>
      <VStack gap={1} style={{ minWidth: 0 }}>
        <Text type="supporting" color="secondary">
          {contest?.ends_at === null || known?.is_practice
            ? "Practice · untimed"
            : startLabel
              ? `Scheduled start · ${startLabel}`
              : "\u00a0"}
        </Text>
        <Text type="supporting" color="secondary">
          {contest && !dryRun ? "Last checked: " : ""}
          {dryRun
            ? "Rehearsal only · no contest entry"
            : !contest
              ? "Entry status is checked before your workspace opens"
              : contest.phase === "running"
                ? "Contest in progress"
                : contest.phase === "verification"
                  ? "Verification window open"
                  : contest.phase === "ended"
                    ? "Contest ended"
                    : "Waiting for the verification window"}
        </Text>
      </VStack>
    </HStack>
  );
}
