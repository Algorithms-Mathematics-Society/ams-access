"use client";

import { useState, useEffect, useMemo, useRef, memo } from "react";
import { dateTimeFormatter } from "@/lib/date-time-format";
import { serverNow } from "@/lib/proctor-api";
import { useRouter } from "next/navigation";
import { getContestEntryState, getScheduledContestTickDelay, formatDurationUntil } from "./utils";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { Token } from "@astryxdesign/core/Token";
import { MetadataList, MetadataListItem } from "@astryxdesign/core/MetadataList";
import { CutHeading, CutText } from "@/components/CutText";
import type { InvitedContest, ContestantReadinessContext, HomeEntryOutcome } from "./types";
import { ContestBriefing } from "./ContestBriefing";
import { ContestSponsor } from "@/components/ContestSponsor";

/** The same object at each draw, or CutText is drawn each time. */
const ORGANIZER_STYLE = { minWidth: 0, maxWidth: "100%" };

export const ActiveContestCard = memo(
  function ActiveContestCard({
    c,
    onPreflight,
    theme,
    col,
    readinessContext,
    isHighlighted = false,
    isResumable = false,
  }: {
    c: InvitedContest;
    onPreflight: (contestId: string, type: "new" | "resume") => Promise<HomeEntryOutcome>;
    theme: "dark" | "light";
    col: { dot: string; bg: string; border: string };
    readinessContext?: ContestantReadinessContext;
    isHighlighted?: boolean;
    /** Resume is the main button for this contest, so this one steps back. */
    isResumable?: boolean;
  }) {
    const router = useRouter();
    const [now, setNow] = useState(() => serverNow());
    const [entering, setEntering] = useState(false);
    const entryAttempt = useRef(0);
    const entryBusy = useRef(false);
    useEffect(() => {
      entryBusy.current = false;
      setEntering(false);
      return () => {
        entryAttempt.current++;
        entryBusy.current = false;
      };
    }, [c.id]);

    async function enterContest() {
      if (entryBusy.current) return;
      entryBusy.current = true;
      const attempt = ++entryAttempt.current;
      setEntering(true);
      try {
        const outcome = await onPreflight(c.id, entryState.sessionType);
        if (entryAttempt.current !== attempt || outcome === "navigating") return;
      } catch {
        // Entry owns its error presentation; release this row for a deliberate retry.
        if (entryAttempt.current !== attempt) return;
      }
      entryBusy.current = false;
      setEntering(false);
    }

    const entryState = useMemo(() => getContestEntryState(c, now), [c, now]);
    // A session that the server closed goes on when the contest gets more time.
    const finished =
      c.session_finished === true &&
      !c.is_practice &&
      (entryState.phase === "ended" || (entryState.phase === "live" && !c.session_closed));
    const canEnter = entryState.canEnter && !finished;
    // Finished by mistake, or ended by staff for the wrong person: setup asks the server,
    // and lets them request the approval that it wants.
    const canAskBack = entryState.canEnter && finished;

    // Preserve organizer-facing release timing on Home. The results page
    // continues to use the existing own-submissions endpoint and access paths.
    const resultsVisibleAt = c.results_visible_at ? new Date(c.results_visible_at).getTime() : null;
    const resultsUnlocked = resultsVisibleAt !== null && now >= resultsVisibleAt;
    const resultsReady = finished || (entryState.phase === "ended" && resultsUnlocked);
    const resultsLockedCountdown = useMemo(() => {
      if (!resultsVisibleAt || resultsUnlocked) return null;
      const diff = resultsVisibleAt - now;
      const h = Math.floor(diff / 3600000);
      const m = Math.floor((diff % 3600000) / 60000);
      return h > 0 ? `${h}h ${m}m` : `${m}m`;
    }, [resultsVisibleAt, resultsUnlocked, now]);

    useEffect(() => {
      let active = true;
      let timerId: ReturnType<typeof setTimeout> | null = null;

      const scheduleNextTick = () => {
        const current = serverNow();
        timerId = setTimeout(
          () => {
            if (!active) return;
            setNow(serverNow());
            scheduleNextTick();
          },
          getScheduledContestTickDelay(c, current)
        );
      };

      setNow(serverNow());
      scheduleNextTick();

      return () => {
        active = false;
        if (timerId) clearTimeout(timerId);
      };
    }, [c]);

    // The time-to-next-state readout used by the meta line.
    const hero = (() => {
      const start = Date.parse(c.start_at);
      const end = Date.parse(c.end_at);
      if (entryState.phase === "live")
        return { label: "Time left", value: formatDurationUntil(end, now), big: true };
      if (entryState.phase === "too_early" || entryState.phase === "verification_open")
        return { label: "Starts in", value: formatDurationUntil(start, now), big: true };
      if (entryState.phase === "ended") return { label: "Status", value: "Ended", big: false };
      return { label: "Status", value: entryState.statusLabel, big: false };
    })();

    // Date string for the meta line (e.g. "1 June, 2026").
    const cardDate = (() => {
      const ms = Date.parse(c.start_at);
      if (Number.isNaN(ms)) return entryState.contestDateLabel;
      try {
        return dateTimeFormatter({
          day: "numeric",
          month: "long",
          year: "numeric",
        }).format(ms);
      } catch {
        return entryState.contestDateLabel;
      }
    })();

    // Human-readable status for the single meta line.
    const metaStatus = (() => {
      if (finished) return "Your recorded attempts are available";
      if (entryState.phase === "ended") {
        if (resultsUnlocked) return "Your recorded attempts are available";
        if (resultsLockedCountdown) return `Results available in ${resultsLockedCountdown}`;
        return "Contest ended · results release time not announced";
      }
      if (entryState.phase === "live") return `${hero.value} left`;
      if (entryState.phase === "too_early" || entryState.phase === "verification_open")
        return `Starts in ${hero.value}`;
      return entryState.timingLabel;
    })();

    const showHelper =
      ["blocked", "metadata_unavailable", "draft"].includes(entryState.phase) ||
      String(c.status).toUpperCase() === "ARCHIVED";

    const statusColor =
      entryState.phase === "live" && !c.is_practice && !finished
        ? "green"
        : entryState.phase === "blocked" || entryState.phase === "metadata_unavailable"
          ? "red"
          : entryState.phase === "too_early"
            ? "yellow"
            : "gray";

    return (
      <VStack
        as="li"
        data-dashboard-contest
        id={`home-contest-${encodeURIComponent(c.id)}`}
        tabIndex={-1}
        aria-label={c.title}
        data-highlighted={isHighlighted || undefined}
        gap={5}
        padding={6}
        style={{
          minWidth: 0,
          scrollMarginBlock: "var(--spacing-6)",
          backgroundColor: isHighlighted ? "var(--color-accent-muted)" : undefined,
          outlineOffset: "calc(var(--spacing-1) * -1)",
          containerType: "inline-size",
        }}
      >
        <VStack gap={3} style={{ minWidth: 0 }}>
          <HStack gap={3} wrap="wrap" align="center">
            <Token
              label={
                finished
                  ? "Finished"
                  : entryState.phase === "draft"
                    ? "Not published yet"
                    : entryState.statusLabel
              }
              color={statusColor}
              size="sm"
            />
            {c.org_name && (
              <CutText type="supporting" maxLines={1} style={ORGANIZER_STYLE}>
                {c.org_name}
              </CutText>
            )}
          </HStack>
          <CutHeading level={2} accessibilityLevel={3} maxLines={2} wordBreak="break-word">
            {c.title}
          </CutHeading>
          {c.description && (
            <CutText color="secondary" maxLines={2}>
              {c.description}
            </CutText>
          )}
          <ContestSponsor contestId={c.id} placement="home" />
        </VStack>
        <MetadataList
          columns={c.is_practice ? 2 : 3}
          label={{ position: "top" }}
          className="dashboard-contest-metadata"
        >
          <MetadataListItem label={c.is_practice ? "Format" : "Date"}>
            <Text hasTabularNumbers>{c.is_practice ? "Practice · untimed" : cardDate}</Text>
          </MetadataListItem>
          {!c.is_practice && (
            <MetadataListItem label="Starts">
              <Text hasTabularNumbers>{entryState.contestStartsAt}</Text>
            </MetadataListItem>
          )}
          <MetadataListItem label="Questions">
            <Text hasTabularNumbers>
              {c.question_count} {c.question_count === 1 ? "question" : "questions"}
            </Text>
          </MetadataListItem>
        </MetadataList>
        <ContestBriefing contest={c} entryState={entryState} />
        <HStack
          gap={4}
          justify="between"
          align="center"
          wrap="wrap"
          style={{
            borderTop: "var(--border-width) solid var(--color-border)",
            paddingTop: "var(--spacing-4)",
          }}
        >
          <Text type="supporting" style={{ flex: "1 1 calc(var(--spacing-10) * 3)", minWidth: 0 }}>
            {showHelper
              ? entryState.actionHelper
              : c.is_practice
                ? "Practice at your own pace."
                : metaStatus}
          </Text>
          {canAskBack && (
            <AstryxButton
              label={entering ? "Opening..." : "Request re-entry approval"}
              variant="secondary"
              isDisabled={entering}
              isLoading={entering}
              onClick={() => void enterContest()}
            />
          )}
          <AstryxButton
            onClick={() => {
              if (entering) return;
              if (resultsReady) {
                // No identity in the URL. Results are own-only and the
                // participant token says whose they are; an `?email=` param
                // was both redundant and an invitation to change it.
                router.push(`/results?contestId=${encodeURIComponent(c.id)}`);
              } else if (canEnter) {
                void enterContest();
              }
            }}
            label={
              entering && !canAskBack
                ? "Opening..."
                : finished || entryState.phase === "ended"
                  ? "View my submissions"
                  : entryState.phase === "draft"
                    ? "Not published yet"
                    : entryState.ctaLabel
            }
            isDisabled={(!canEnter && !resultsReady) || entering}
            isLoading={entering && !canAskBack}
            variant={(canEnter || resultsReady) && !isResumable ? "primary" : "secondary"}
            tooltip={
              !canEnter && !resultsReady
                ? entryState.phase === "ended"
                  ? metaStatus
                  : entryState.phase === "draft"
                    ? "This contest is not published yet"
                    : entryState.disabledTitle
                : undefined
            }
          />
        </HStack>
      </VStack>
    );
  },
  (prev, next) =>
    prev.c === next.c &&
    prev.theme === next.theme &&
    prev.isHighlighted === next.isHighlighted &&
    prev.isResumable === next.isResumable &&
    prev.col.dot === next.col.dot &&
    prev.col.bg === next.col.bg &&
    prev.col.border === next.col.border &&
    prev.onPreflight === next.onPreflight &&
    prev.readinessContext?.status === next.readinessContext?.status &&
    prev.readinessContext?.message === next.readinessContext?.message
);
