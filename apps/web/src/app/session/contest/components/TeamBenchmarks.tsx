"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCw } from "lucide-react";
import { VStack, HStack } from "@astryxdesign/core/Stack";
import { Heading } from "@astryxdesign/core/Heading";
import { Text } from "@astryxdesign/core/Text";
import { Badge } from "@astryxdesign/core/Badge";
import { Banner } from "@astryxdesign/core/Banner";
import { IconButton } from "@astryxdesign/core/IconButton";
import { Spinner } from "@astryxdesign/core/Spinner";
import { List, ListItem } from "@astryxdesign/core/List";
import { Pagination } from "@astryxdesign/core/Pagination";
import { ProgressBar } from "@astryxdesign/core/ProgressBar";
import { Tooltip } from "@astryxdesign/core/Tooltip";
import { showTick, tickStep } from "@/lib/flame-layout";
import { useElementWidth } from "@/lib/use-element-width";
import { authHeaders, participantToken } from "@/lib/candidate-auth";
import { authGeneration, subscribeAuthChanges } from "@/lib/proctor-api";
import { resolveApiBase } from "@/lib/api-base";
import {
  parseBenchmarks,
  benchmarkStatus,
  benchmarkTrend,
  formatDuration,
  partFill,
  partInk,
  partLabel,
  readBoundedResponse,
  rememberProfile,
  BENCHMARK_HISTORY_LIMIT,
  type BenchmarkRun,
} from "@/lib/team-benchmarks";
import { parseFoldedStacks, symbolOwners, type FlameProfile } from "@/lib/flamegraph";
import { Flamegraph } from "./Flamegraph";

const HISTORY_BYTES = 8 * 1024 * 1024;
const STACKS_BYTES = 8 * 1024 * 1024;
/** Profiles kept per team, newest last; older ones are re-fetched on demand. */
const PROFILE_CACHE = 3;
const TIMEOUT = 10_000;
/** Enough rows to scan at once; the rest are a page away rather than hidden. */
const PAGE_SIZE = 10;
const tone = (run: BenchmarkRun) =>
  run.status === "ok" && !run.pending && !run.superseded
    ? "success"
    : run.status === "failed_verify"
      ? "error"
      : run.pending || run.status === "waiting" || run.status === "queued"
        ? "info"
        : "warning";
/** A run that has no numbers yet, and will have them without anyone acting. */
const WAITING = new Set(["queued", "waiting"]);
const describe = (e: unknown, fallback: string) =>
  e instanceof Error && /sign-in|unavailable|format|too large/i.test(e.message)
    ? e.message
    : fallback;

/** Own-team measurements only. History loads on open; a run's profile loads
 *  when it is the one being looked at. */
/** How often an unsettled measurement is asked about again. A run takes
 * tens of seconds, so this is responsive without being chatty. */
const BENCHMARK_POLL_MS = 5000;
const OPEN_STATUSES = new Set(["waiting", "queued", "running"]);

export function TeamBenchmarks({
  contestUid,
  visible,
  apiBase = resolveApiBase(),
}: {
  contestUid: string;
  visible: boolean;
  apiBase?: string;
}) {
  const [runs, setRuns] = useState<BenchmarkRun[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<Map<string, FlameProfile>>(new Map());
  const [profiling, setProfiling] = useState(false);
  const [page, setPage] = useState(1);
  const epoch = useRef(0);
  const flight = useRef<AbortController | null>(null);
  const base = apiBase.replace(/\/$/, "");
  const team = `${base}/participant/contests/${encodeURIComponent(contestUid)}/team/benchmarks`;

  /** Identity is read per call and rechecked after the await: a sign-out
   *  mid-flight must not land someone else's measurements on screen. */
  const fetchArtifact = useCallback(async (url: string, expected: string | null, limit: number) => {
    const generation = authGeneration();
    const token = participantToken();
    const currentEpoch = epoch.current;
    const controller = new AbortController();
    flight.current = controller;
    const timer = setTimeout(() => controller.abort(), TIMEOUT);
    try {
      const response = await fetch(url, {
        headers: authHeaders(),
        signal: controller.signal,
        cache: "no-store",
      });
      if (!response.ok)
        throw new Error(
          response.status === 401 || response.status === 403
            ? "Your sign-in cannot read these measurements."
            : "Measurements are unavailable right now."
        );
      // Only the artifacts: an artifact served as something else is a sign the
      // response is not what it claims, and both are rendered, not just read.
      if (expected && !response.headers.get("content-type")?.toLowerCase().startsWith(expected))
        throw new Error("The measurement came back in an unexpected format.");
      const bytes = await readBoundedResponse(response, limit);
      const current =
        !controller.signal.aborted &&
        epoch.current === currentEpoch &&
        generation === authGeneration() &&
        token === participantToken();
      return current ? bytes : null;
    } finally {
      clearTimeout(timer);
      controller.abort();
      if (flight.current === controller) flight.current = null;
    }
  }, []);

  // The epoch a history read is out for, or null. Compared with the live
  // epoch, so a read abandoned by a sign-out or a close never blocks the poll.
  const reading = useRef<number | null>(null);
  const loadHistory = useCallback(
    async (polled = false) => {
      if (!visible || !participantToken()) return;
      setBusy(true);
      setError(null);
      const readEpoch = (reading.current = epoch.current);
      try {
        const bytes = await fetchArtifact(team, null, HISTORY_BYTES);
        if (!bytes) return;
        const history: unknown = JSON.parse(new TextDecoder().decode(bytes));
        const parsed = parseBenchmarks(history);
        setRuns(parsed);
        setTruncated(Array.isArray(history) && history.length > BENCHMARK_HISTORY_LIMIT);
        setLoaded(true);
        // Refresh returns to the newest measurements; a poll is not the team
        // asking, and must not turn the page they are reading.
        if (!polled) setPage(1);
        setSelected((previous) =>
          previous && parsed.some((r) => r.uid === previous) ? previous : (parsed[0]?.uid ?? null)
        );
      } catch (e) {
        setError(describe(e, "Measurements could not be read. Try again."));
      } finally {
        // Only the read that is still the current one hands Refresh back: an
        // abandoned read answering late must not re-enable it mid-read.
        if (reading.current === readEpoch) {
          reading.current = null;
          setBusy(false);
        }
      }
    },
    [team, visible, fetchArtifact]
  );

  // Held in a ref, not a dependency: re-running the loader because a render
  // produced a new closure is how a panel ends up refetching on every frame.
  const reload = useRef(loadHistory);
  reload.current = loadHistory;

  // A run that has not settled will settle without anyone touching the page,
  // and until 4 December nothing asked again: a team that opened the panel
  // while their measurement was queued read "Queued" for the rest of the
  // round, and wrote to the organisers to say the queue was stuck. It had
  // finished fifty seconds in. Poll only while something is actually open,
  // so a settled panel costs nothing.
  const waiting = runs.some((r) => OPEN_STATUSES.has(r.status));
  useEffect(() => {
    if (!visible || !waiting) return;
    // One read at a time: a read can outlast the interval, and two answers
    // out of order would put "Queued" back over a finished measurement.
    const timer = setInterval(() => {
      if (reading.current !== epoch.current) void reload.current(true);
    }, BENCHMARK_POLL_MS);
    return () => clearInterval(timer);
  }, [visible, waiting]);
  const run = useMemo(() => runs.find((r) => r.uid === selected) ?? null, [runs, selected]);
  const owners = useMemo(() => (run ? symbolOwners(run.parts) : new Map()), [run]);

  // The profile belongs to the run on screen, so it loads with the selection
  // rather than behind a button that only promises there is more.
  useEffect(() => {
    if (!visible || !run?.hasProfile || profiles.has(run.uid)) return;
    let cancelled = false;
    setProfiling(true);
    void (async () => {
      try {
        const bytes = await fetchArtifact(
          `${team}/${encodeURIComponent(run.uid)}/stacks`,
          "text/plain",
          STACKS_BYTES
        );
        if (!bytes || cancelled) return;
        const profile = parseFoldedStacks(new TextDecoder().decode(bytes), owners);
        if (profile.total > 0)
          setProfiles((p) => rememberProfile(p, run.uid, profile, PROFILE_CACHE));
      } catch (e) {
        if (!cancelled) setError(describe(e, "The profile could not be read."));
      } finally {
        if (!cancelled) setProfiling(false);
      }
    })();
    return () => {
      cancelled = true;
      // A load cut short by a new selection must not leave "Reading the profile…" up.
      setProfiling(false);
    };
    // `owners` follows `run`; `profiles` is read as a cache, never depended on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.uid, run?.hasProfile, visible, team]);

  useEffect(() => {
    epoch.current++;
    setRuns([]);
    setLoaded(false);
    setError(null);
    setTruncated(false);
    setSelected(null);
    setPage(1);
    if (visible) void reload.current();
    const unsubscribe = subscribeAuthChanges(() => {
      epoch.current++;
      flight.current?.abort();
      flight.current = null;
      setBusy(false);
      setProfiling(false);
      setError(null);
      setRuns([]);
      setLoaded(false);
      setTruncated(false);
      setSelected(null);
      setProfiles(new Map());
      setPage(1);
      if (visible) void reload.current();
    });
    return () => {
      unsubscribe();
      epoch.current++;
      flight.current?.abort();
      flight.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contestUid, visible, apiBase]);

  // A run's profile never changes, so it outlives close/open; a different team
  // (or sign-in, above) drops it.
  useEffect(() => {
    setProfiles(new Map());
  }, [team]);

  const pageCount = Math.max(1, Math.ceil(runs.length / PAGE_SIZE));
  const shownPage = Math.min(page, pageCount);
  const { trend, ceiling } = useMemo(() => {
    const trend = benchmarkTrend(runs).slice(-30);
    return { trend, ceiling: Math.max(1, ...trend.map((r) => r.median! + (r.iqr ?? 0) / 2)) };
  }, [runs]);
  if (!visible) return null;
  return (
    <VStack gap={4}>
      <HStack gap={2} align="center">
        <Heading level={3} style={{ flex: "1 1 auto" }}>
          Benchmarks
        </Heading>
        {busy && <Spinner size="sm" />}
        <IconButton
          type="button"
          label="Refresh measurements"
          variant="secondary"
          size="sm"
          isDisabled={busy}
          onClick={() => void loadHistory()}
          icon={<RotateCw size={15} aria-hidden />}
        />
      </HStack>
      {error && <Banner status="error" title={error} />}
      {loaded && !runs.length && (
        <Text type="supporting">
          Nothing measured yet. A run appears once an integration passes with every part your own.
        </Text>
      )}
      {run && (
        <RunDetail
          run={run}
          profile={profiles.get(run.uid) ?? null}
          profiling={profiling && !profiles.has(run.uid)}
        />
      )}
      {trend.length > 1 && (
        <Trend trend={trend} ceiling={ceiling} selected={selected} onSelect={setSelected} />
      )}
      {runs.length > 1 && (
        <VStack gap={2}>
          <Text type="supporting" id="earlier-runs">
            Earlier runs
          </Text>
          {/* Named group: the trend chart labels its points "r12" too, and "every r12
              on the page" is not this list. */}
          <VStack gap={0} role="group" aria-labelledby="earlier-runs">
            <List density="compact">
              {runs.slice((shownPage - 1) * PAGE_SIZE, shownPage * PAGE_SIZE).map((item) => (
                <ListItem
                  key={item.uid}
                  label={`r${item.revision}`}
                  isSelected={item.uid === selected}
                  aria-current={item.uid === selected}
                  onClick={() => setSelected(item.uid)}
                  description={
                    <Text
                      style={{
                        fontFamily: "var(--font-family-code)",
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {item.median === null ? "—" : formatDuration(item.median)}
                    </Text>
                  }
                  endContent={<Badge variant={tone(item)} label={benchmarkStatus(item)} />}
                />
              ))}
            </List>
          </VStack>
          {pageCount > 1 && (
            <Pagination
              label="Measurement pages"
              page={shownPage}
              onChange={setPage}
              totalItems={runs.length}
              pageSize={PAGE_SIZE}
              variant="compact"
              size="sm"
            />
          )}
          {truncated && (
            <Text type="supporting">
              Newest {BENCHMARK_HISTORY_LIMIT.toLocaleString()} measurements only.
            </Text>
          )}
        </VStack>
      )}
    </VStack>
  );
}

/** Median per revision. The whiskers are each run's IQR: a difference smaller
 *  than them is the machine, not the code. */
function Trend({
  trend,
  ceiling,
  selected,
  onSelect,
}: {
  trend: BenchmarkRun[];
  ceiling: number;
  selected: string | null;
  onSelect: (uid: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const W = useElementWidth(box);
  const H = 150;
  const top = 12;
  const floor = H - 28;
  const x = (i: number) => 44 + (i * (W - 64)) / Math.max(1, trend.length - 1);
  // Real pixels: a label is never scaled, so thin them to what fits.
  const step = tickStep(trend.length, W - 64, 36);
  const y = (value: number) => floor - (Math.max(0, value) / ceiling) * (floor - top);
  return (
    <div ref={box} style={{ width: "100%" }}>
      {W > 0 && (
        <svg
          width={W}
          height={H}
          role="img"
          aria-label={`Median runtime by revision. ${trend
            .map((r) => `Revision ${r.revision}, ${formatDuration(r.median!)}`)
            .join(". ")}`}
          style={{
            display: "block",
            color: "var(--color-text-secondary)",
            fontSize: "var(--font-size-xs)",
          }}
        >
          {[0, ceiling / 2, ceiling].map((value, i) => (
            <g key={i}>
              <line
                x1={44}
                x2={W - 20}
                y1={y(value)}
                y2={y(value)}
                stroke="var(--color-border)"
                strokeWidth={1}
              />
              <text x={38} y={y(value) + 3} textAnchor="end" fill="currentColor">
                {value === 0 ? "0" : formatDuration(value)}
              </text>
            </g>
          ))}
          <polyline
            fill="none"
            stroke="var(--color-text-accent)"
            strokeWidth={1.5}
            points={trend.map((r, i) => `${x(i)},${y(r.median!)}`).join(" ")}
          />
          {trend.map((r, i) => (
            <g
              key={r.uid}
              role="button"
              tabIndex={0}
              aria-label={`Revision ${r.revision}, ${formatDuration(r.median!)}`}
              style={{ cursor: "pointer" }}
              onClick={() => onSelect(r.uid)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect(r.uid);
                }
              }}
            >
              {r.iqr !== null && r.iqr > 0 && (
                <line
                  x1={x(i)}
                  x2={x(i)}
                  y1={y(r.median! - r.iqr / 2)}
                  y2={y(r.median! + r.iqr / 2)}
                  stroke="var(--color-text-accent)"
                  strokeOpacity={0.45}
                  strokeWidth={6}
                  strokeLinecap="round"
                />
              )}
              <circle
                cx={x(i)}
                cy={y(r.median!)}
                r={r.uid === selected ? 5 : 3}
                fill={
                  r.uid === selected ? "var(--color-text-accent)" : "var(--color-background-card)"
                }
                stroke="var(--color-text-accent)"
                strokeWidth={1.5}
              />
              {showTick(i, trend.length, step) && (
                <text x={x(i)} y={H - 6} textAnchor="middle" fill="currentColor">
                  r{r.revision}
                </text>
              )}
            </g>
          ))}
        </svg>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <VStack gap={0} style={{ minWidth: 0 }}>
      <Text
        style={{
          fontFamily: "var(--font-family-code)",
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap",
        }}
      >
        {value}
      </Text>
      <Text type="supporting">{label}</Text>
    </VStack>
  );
}

function RunDetail({
  run,
  profile,
  profiling,
}: {
  run: BenchmarkRun;
  profile: FlameProfile | null;
  profiling: boolean;
}) {
  const parts = run.parts.filter((p) => p.share > 0);
  return (
    <VStack
      gap={3}
      style={{
        padding: "var(--spacing-4)",
        borderRadius: "var(--radius-container)",
        background: "var(--color-background-surface)",
      }}
    >
      <HStack gap={2} align="center" wrap="wrap">
        <Heading level={4} style={{ flex: "1 1 auto" }}>
          Revision {run.revision}
        </Heading>
        <Badge variant={tone(run)} label={benchmarkStatus(run)} />
      </HStack>
      {profiling && <Text type="supporting">Reading the profile…</Text>}
      {profile && <Flamegraph profile={profile} title="Select a frame to zoom to it" />}
      {run.error && <Banner status="warning" title={run.error} />}
      {/* A rejected measurement without a reason is the worst of both: the
          team is told their code is wrong and not told where. On 3 Dec one
          team's benchmark failed verification while the part had already
          been accepted on the sample tests, and nothing on this screen said
          that the two run on different data. */}
      {run.verifyReason && (
        <Banner
          status="error"
          title="This measurement was rejected: the program's output did not match the reference."
          description={
            <Text color="inherit" style={{ overflowWrap: "anywhere" }}>
              {run.verifyReason}
              {"\n\n"}
              The benchmark runs on its own hidden input, which is far larger than the sample tests.
              A part can pass its own tests and still diverge here, usually at a boundary the small
              cases never reach.
            </Text>
          }
        />
      )}
      {WAITING.has(run.status) && (
        <VStack gap={2}>
          <ProgressBar label="Measuring" isIndeterminate isLabelHidden />
          <Text type="supporting">
            {run.status === "queued"
              ? "Waiting for a measurement machine. Timings only compare when they come off the same quiet host, so runs queue rather than share one."
              : "Measuring. The harness discards a warm-up, then takes the median of several runs."}
          </Text>
        </VStack>
      )}
      <HStack gap={6} wrap="wrap">
        <Stat
          label={run.pending ? "provisional median" : "median"}
          value={run.median === null ? "—" : formatDuration(run.median)}
        />
        <Stat label="IQR" value={run.iqr === null ? "—" : formatDuration(run.iqr)} />
        <Stat label="repetitions" value={run.repetitions?.toString() ?? "—"} />
        <Stat label="instructions" value={run.instructions?.toLocaleString() ?? "—"} />
      </HStack>
      {!!parts.length && (
        <VStack gap={2}>
          <HStack
            gap={0}
            aria-hidden
            style={{
              width: "100%",
              height: "10px",
              borderRadius: "var(--radius-full)",
              overflow: "hidden",
            }}
          >
            {parts.map((part, i) => (
              <div
                key={`${part.owner}-${i}`}
                style={{
                  width: `${part.share * 100}%`,
                  background: partFill(part.owner),
                  borderInlineEnd: "1px solid var(--color-background-surface)",
                }}
              />
            ))}
          </HStack>
          <VStack gap={1}>
            {parts.map((part, i) => (
              <HStack key={`${part.owner}-${i}`} gap={3} align="center">
                <span
                  aria-hidden
                  style={{
                    width: "10px",
                    height: "10px",
                    flexShrink: 0,
                    borderRadius: "var(--radius-inner)",
                    background: partFill(part.owner),
                  }}
                />
                <Text style={{ width: "13ch", flexShrink: 0 }}>{partLabel(part.owner)}</Text>
                <Text
                  style={{
                    width: "7ch",
                    flexShrink: 0,
                    fontFamily: "var(--font-family-code)",
                    fontVariantNumeric: "tabular-nums",
                    color: partInk(part.owner),
                  }}
                >
                  {(part.share * 100).toFixed(1)}%
                </Text>
                <Text
                  type="supporting"
                  style={{
                    width: "9ch",
                    flexShrink: 0,
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {run.median === null ? "" : formatDuration(part.share * run.median)}
                </Text>
                {part.symbols[0] && (
                  <Tooltip content={part.symbols[0][0]}>
                    <Text
                      tabIndex={0}
                      type="supporting"
                      style={{
                        flex: "1 1 auto",
                        minWidth: 0,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        fontFamily: "var(--font-family-code)",
                      }}
                    >
                      {part.symbols[0][0]}
                    </Text>
                  </Tooltip>
                )}
              </HStack>
            ))}
          </VStack>
        </VStack>
      )}
    </VStack>
  );
}
