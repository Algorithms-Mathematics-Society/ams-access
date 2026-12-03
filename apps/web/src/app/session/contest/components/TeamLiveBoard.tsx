import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Pagination } from "@astryxdesign/core/Pagination";
import { Badge } from "@astryxdesign/core/Badge";
import { Table, pixel, proportional } from "@astryxdesign/core/Table";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";

/** Nanoseconds are unreadable at a glance; the eye wants one unit. */
function nanos(ns: number): string {
  if (!Number.isFinite(ns)) return "\u2014";
  if (ns < 1_000) return `${Math.round(ns)}ns`;
  if (ns < 1_000_000) return `${(ns / 1_000).toFixed(1)}\u00b5s`;
  if (ns < 1_000_000_000) return `${(ns / 1_000_000).toFixed(1)}ms`;
  return `${(ns / 1_000_000_000).toFixed(2)}s`;
}
import { authHeaders } from "@/lib/candidate-auth";
import { authGeneration, subscribeAuthChanges } from "@/lib/proctor-api";
import { resolveApiBase } from "@/lib/api-base";
import { startLiveBoardPolling, type LiveBoardState } from "@/lib/team-live-board";

const PAGE_SIZE = 50;

export default function TeamLiveBoard({
  contestUid,
  ownTeamUid,
  visible,
}: {
  contestUid: string;
  ownTeamUid: string;
  visible: boolean;
}) {
  const [state, setState] = useState<LiveBoardState>({ board: null, status: "loading" });
  const [page, setPage] = useState(1);
  const last = useRef<LiveBoardState["board"]>(null);
  useEffect(() => {
    last.current = null;
    setPage(1);
    setState({ board: null, status: "loading" });
    if (!visible) return;
    const generation = authGeneration();
    let stop: (() => void) | undefined;
    let invalid = false;
    const syncVisibility = () => {
      stop?.();
      stop = undefined;
      if (invalid || document.visibilityState === "hidden") return;
      stop = startLiveBoardPolling({
        url: `${resolveApiBase().replace(/\/$/, "")}/participant/contests/${encodeURIComponent(contestUid)}/team/board`,
        headers: authHeaders,
        initial: last.current,
        onState: (next) => {
          last.current = next.board;
          setState((previous) =>
            previous.board === next.board && previous.status === next.status ? previous : next
          );
        },
        isCurrent: () => !invalid && generation === authGeneration(),
      });
    };
    const unsubscribe = subscribeAuthChanges(() => {
      invalid = true;
      stop?.();
      last.current = null;
      setPage(1);
      setState({ board: null, status: "denied" });
    });
    document.addEventListener("visibilitychange", syncVisibility);
    syncVisibility();
    return () => {
      invalid = true;
      stop?.();
      unsubscribe();
      document.removeEventListener("visibilitychange", syncVisibility);
    };
  }, [contestUid, ownTeamUid, visible]);
  const teams = state.board?.teams ?? [];
  const pageCount = Math.max(1, Math.ceil(teams.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const ownTeamIndex = teams.findIndex((team) => team.uid === ownTeamUid);
  useEffect(() => {
    setPage((previous) => Math.min(previous, pageCount));
  }, [pageCount]);
  if (!visible) return null;
  return (
    <VStack gap={3}>
      {state.status === "loading" && <Text role="status">Loading standings…</Text>}
      {state.status === "retrying" && (
        <Text role="status" type="supporting">
          Reconnecting. {state.board ? "Showing the last confirmed standings." : ""}
        </Text>
      )}
      {state.status === "denied" && (
        <Text role="alert">Standings are no longer available. Ask your organizer.</Text>
      )}
      {state.board && teams.length === 0 && <Text type="supporting">No team results yet.</Text>}
      {teams.length > 0 && (
        <Table
          aria-label="Team standings"
          density="compact"
          dividers="rows"
          idKey="uid"
          data={teams.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE)}
          columns={[
            {
              key: "rank",
              header: "#",
              width: pixel(48),
              align: "end",
              renderCell: (team) => (
                <Text style={{ fontVariantNumeric: "tabular-nums" }}>{team.rank}</Text>
              ),
            },
            {
              key: "name",
              header: "Team",
              width: proportional(1),
              renderCell: (team) => (
                <HStack gap={2} align="center" style={{ minWidth: 0 }}>
                  {/* Wraps rather than truncates: the full name stays readable. */}
                  <Text style={{ minWidth: 0, overflowWrap: "anywhere" }}>{team.name}</Text>
                  {team.uid === ownTeamUid && <Badge variant="info" label="You" />}
                  {team.integrationPassed && <Badge variant="success" label="Integrated" />}
                </HStack>
              ),
            },
            {
              key: "score",
              header: "Points",
              width: pixel(76),
              align: "end",
              renderCell: (team) => (
                <Text style={{ fontVariantNumeric: "tabular-nums" }}>{team.score}</Text>
              ),
            },
            {
              key: "solved",
              header: "Solved",
              width: pixel(76),
              align: "end",
              renderCell: (team) => (
                <Text type="supporting" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {team.solved}
                </Text>
              ),
            },
            ...(state.board?.benchmarked
              ? [
                  {
                    key: "speed",
                    header: (
                      <Tooltip content="The fastest team's median divided by yours. The leader scores 1.000, and another team getting faster can lower yours. Underneath: your median run time, and the spread between the middle half of your runs.">
                        <span tabIndex={0}>Speed</span>
                      </Tooltip>
                    ),
                    width: pixel(132),
                    align: "end" as const,
                    renderCell: (team: (typeof teams)[number]) => (
                      <span
                        title={
                          team.performance?.pending
                            ? "Re-measuring; this is the last confirmed score"
                            : undefined
                        }
                      >
                        {/* The score decides places, but on its own it does
                            not say what to chase. The median underneath is
                            the number you are actually trying to lower, and
                            the spread beside it says whether a difference
                            this small is real. Both were in the payload all
                            along and reachable only by hovering, which on a
                            locked-down desktop nobody discovered. */}
                        <VStack gap={0} style={{ alignItems: "flex-end" }}>
                          <HStack gap={1} align="center">
                            <Text
                              style={{
                                fontFamily: "var(--font-family-code)",
                                fontVariantNumeric: "tabular-nums",
                                color: team.performance?.pending
                                  ? "var(--color-text-secondary)"
                                  : "var(--color-text-primary)",
                              }}
                            >
                              {team.performance?.score == null
                                ? "\u2014"
                                : team.performance.score.toFixed(3)}
                            </Text>
                            {typeof team.performance?.rank === "number" && (
                              <Text
                                type="supporting"
                                style={{ fontVariantNumeric: "tabular-nums" }}
                              >
                                #{team.performance.rank}
                              </Text>
                            )}
                          </HStack>
                          {team.performance?.pending ? (
                            <Text type="supporting">re-measuring\u2026</Text>
                          ) : (
                            typeof team.performance?.medianNs === "number" && (
                              <Text
                                type="supporting"
                                style={{
                                  fontFamily: "var(--font-family-code)",
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              >
                                {nanos(team.performance.medianNs)}
                                {typeof team.performance.iqrNs === "number" &&
                                  ` \u00b1${nanos(team.performance.iqrNs)}`}
                              </Text>
                            )
                          )}
                        </VStack>
                      </span>
                    ),
                  },
                ]
              : []),
          ]}
        />
      )}
      {teams.length > PAGE_SIZE && (
        <VStack gap={2}>
          <Pagination
            page={currentPage}
            onChange={setPage}
            totalItems={teams.length}
            pageSize={PAGE_SIZE}
            variant="compact"
            size="sm"
            label="Live team standings pages"
          />
          {ownTeamIndex >= 0 && (
            <Button
              label="Show your team"
              variant="secondary"
              size="sm"
              onClick={() => setPage(Math.floor(ownTeamIndex / PAGE_SIZE) + 1)}
            />
          )}
        </VStack>
      )}
    </VStack>
  );
}
