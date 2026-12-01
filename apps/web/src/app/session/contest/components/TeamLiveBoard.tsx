import { useEffect, useRef, useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Pagination } from "@astryxdesign/core/Pagination";
import { Badge } from "@astryxdesign/core/Badge";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Tooltip } from "@astryxdesign/core/Tooltip";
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
        <VStack gap={0}>
          <HStack gap={3} align="center" style={{ padding: "0 var(--spacing-3)" }}>
            <Text type="supporting" style={{ width: "3ch", flexShrink: 0 }}>
              #
            </Text>
            <Text type="supporting" style={{ flex: "1 1 auto" }}>
              Team
            </Text>
            <Text type="supporting" style={{ width: "6ch", flexShrink: 0, textAlign: "end" }}>
              Points
            </Text>
            <Text type="supporting" style={{ width: "6ch", flexShrink: 0, textAlign: "end" }}>
              Solved
            </Text>
            {state.board?.benchmarked && (
              <Tooltip content="The fastest team's median divided by yours. The leader scores 1.000, and another team getting faster can lower yours.">
                <Text
                  tabIndex={0}
                  type="supporting"
                  style={{ width: "8ch", flexShrink: 0, textAlign: "end" }}
                >
                  Speed
                </Text>
              </Tooltip>
            )}
          </HStack>
          {teams.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE).map((team) => (
            <HStack
              key={team.uid}
              gap={3}
              align="center"
              style={{
                padding: "var(--spacing-2) var(--spacing-3)",
                borderTop: "1px solid var(--color-border)",
                background:
                  team.uid === ownTeamUid ? "var(--color-background-surface)" : "transparent",
              }}
            >
              <Text style={{ width: "3ch", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>
                {team.rank}
              </Text>
              <Text
                style={{
                  flex: "1 1 auto",
                  minWidth: 0,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {team.name}
              </Text>
              {team.uid === ownTeamUid && <Badge variant="info" label="You" />}
              {team.integrationPassed && <Badge variant="success" label="Integrated" />}
              <Text
                style={{
                  width: "6ch",
                  flexShrink: 0,
                  textAlign: "end",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {team.score}
              </Text>
              <Text
                type="supporting"
                style={{
                  width: "6ch",
                  flexShrink: 0,
                  textAlign: "end",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {team.solved}
              </Text>
              {state.board?.benchmarked && (
                <span
                  style={{ width: "8ch", flexShrink: 0, textAlign: "end" }}
                  title={
                    team.performance?.pending
                      ? "Re-measuring; this is the last confirmed score"
                      : typeof team.performance?.medianNs === "number"
                        ? `Median ${team.performance.medianNs.toLocaleString()} ns`
                        : undefined
                  }
                >
                  <Text
                    style={{
                      fontFamily: "var(--font-family-code)",
                      fontVariantNumeric: "tabular-nums",
                      color: team.performance?.pending
                        ? "var(--color-text-secondary)"
                        : "var(--color-text-primary)",
                    }}
                  >
                    {team.performance?.score == null ? "—" : team.performance.score.toFixed(3)}
                  </Text>
                </span>
              )}
            </HStack>
          ))}
        </VStack>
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
