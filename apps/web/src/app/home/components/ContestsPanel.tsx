"use client";

import { memo, useEffect, useMemo, useState } from "react";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { List } from "@astryxdesign/core/List";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Skeleton } from "@astryxdesign/core/Skeleton";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { ActiveContestCard } from "./ContestCards";
import { serverNow } from "@/lib/proctor-api";
import { getContestEntryState, getScheduledContestTickDelay } from "./utils";
import { sortHomeContests } from "./home-contest-presentation";
import type { InvitedContest, ContestantReadinessContext, HomeEntryOutcome } from "./types";

const contestColors = {
  dot: "var(--color-success)",
  bg: "var(--color-success-muted)",
  border: "var(--color-success)",
};

/** Around the contests, and around the gray shapes while they load. */
const LIST_FRAME = {
  border: "var(--border-width) solid var(--color-border)",
  borderRadius: "var(--radius-container)",
  background: "var(--color-background-surface)",
};

export const ContestsPanel = memo(function ContestsPanel({
  contests,
  loading,
  theme,
  onPreflight,
  readinessContext,
  searchQuery = "",
  onSearchChange,
  error,
  onRefresh,
  refreshing = false,
  highlightedContestId,
  resumeContestId,
}: {
  contests: InvitedContest[];
  loading: boolean;
  theme: "dark" | "light";
  onPreflight: (contestId: string, type: "new" | "resume") => Promise<HomeEntryOutcome>;
  readinessContext?: ContestantReadinessContext;
  searchQuery?: string;
  onSearchChange: (value: string) => void;
  error?: string | null;
  onRefresh?: () => void;
  refreshing?: boolean;
  highlightedContestId?: string | null;
  /** The contest that the Resume button above leads back into. */
  resumeContestId?: string | null;
}) {
  const [now, setNow] = useState(() => serverNow());

  // The first contest response can anchor server time after this panel mounted.
  useEffect(() => {
    if (contests.length > 0) setNow(serverNow());
  }, [contests]);

  // Presentation order follows the existing contest boundaries; entry policy stays in each row.
  useEffect(() => {
    if (contests.length === 0) return;
    const timer = setTimeout(
      () => setNow(serverNow()),
      Math.min(...contests.map((contest) => getScheduledContestTickDelay(contest, serverNow())))
    );
    return () => clearTimeout(timer);
  }, [contests, now]);

  const ordered = useMemo(
    () => sortHomeContests(contests, (contest) => getContestEntryState(contest, now).phase),
    [contests, now]
  );
  const query = searchQuery.trim().toLocaleLowerCase();
  const visible = ordered.filter((contest) =>
    `${contest.title} ${contest.org_name ?? ""}`.toLocaleLowerCase().includes(query)
  );
  return (
    <VStack as="section" aria-label="Contests" gap={5} aria-busy={loading}>
      <HStack justify="between" align="center" gap={3} wrap="wrap">
        <Heading level={4} accessibilityLevel={2}>
          Assigned contests
        </Heading>
        <HStack gap={3} align="center" wrap="wrap">
          <Text type="supporting" role="status" aria-live="polite">
            {loading
              ? "Loading..."
              : error && contests.length === 0
                ? "" // Nothing loaded: no count to show or announce (D-08).
                : query
                  ? `${visible.length} of ${contests.length}`
                  : `${contests.length} assigned`}
          </Text>
          {onRefresh && (
            <Button
              label="Refresh"
              aria-label="Refresh contests"
              variant="secondary"
              size="sm"
              onClick={onRefresh}
              isLoading={refreshing}
              isDisabled={loading}
            />
          )}
        </HStack>
      </HStack>
      <TextInput
        label="Search contests"
        className="dashboard-contest-search"
        isLabelHidden
        placeholder="Find a contest"
        value={searchQuery}
        onChange={onSearchChange}
        startIcon="search"
        hasClear
        size="lg"
        style={{
          minHeight: "var(--spacing-10)",
          backgroundColor: "var(--color-background-body)",
        }}
      />
      {error && contests.length > 0 && (
        <Banner
          status="error"
          title={error}
          description="Showing the last available contests. Use Refresh above to try again."
        />
      )}
      {loading ? (
        // The size of one ordinary contest (ActiveContestCard), so that little moves when it comes.
        <VStack gap={5} padding={5} style={LIST_FRAME}>
          <VStack gap={2} paddingBlock={1.5} role="status">
            <Text>Loading your contests</Text>
            <Text type="supporting">Checking the latest schedule.</Text>
          </VStack>
          <VStack gap={5} aria-hidden="true">
            <HStack gap={4}>
              <Skeleton height="var(--spacing-10)" radius={1} />
              <Skeleton height="var(--spacing-10)" radius={1} />
              <Skeleton height="var(--spacing-10)" radius={1} />
            </HStack>
            <Skeleton width="30%" height="var(--spacing-4)" radius={1} index={1} />
            <HStack
              justify="end"
              style={{
                borderTop: "var(--border-width) solid var(--color-border)",
                paddingTop: "var(--spacing-4)",
              }}
            >
              <Skeleton width="7rem" height="var(--spacing-8)" radius={1} index={2} />
            </HStack>
          </VStack>
        </VStack>
      ) : visible.length ? (
        <List density="spacious" className="dashboard-contest-list" style={LIST_FRAME}>
          {visible.map((c) => (
            <ActiveContestCard
              key={c.id}
              c={c}
              theme={theme}
              col={contestColors}
              onPreflight={onPreflight}
              readinessContext={readinessContext}
              isHighlighted={highlightedContestId === c.id}
              isResumable={resumeContestId === c.id}
            />
          ))}
        </List>
      ) : error && contests.length === 0 ? (
        <Banner
          status="error"
          title="Contests unavailable"
          description="Use Refresh above to try again."
        />
      ) : (
        <EmptyState
          isCompact
          title={query ? "No matching contests" : "No contests yet"}
          description={
            query
              ? "Try a different contest or organization, or clear your search."
              : "Contests assigned to your sign-in will appear here. Ask your invigilator if one is missing."
          }
          actions={
            query ? (
              <Button label="Clear search" variant="secondary" onClick={() => onSearchChange("")} />
            ) : undefined
          }
          style={{
            paddingBlock: "var(--spacing-8)",
            paddingInline: 0,
            alignItems: "flex-start",
            textAlign: "start",
          }}
        />
      )}
    </VStack>
  );
});
