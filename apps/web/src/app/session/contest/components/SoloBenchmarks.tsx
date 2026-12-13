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
import { showTick, tickStep } from "@/lib/flame-layout";
import { useElementWidth } from "@/lib/use-element-width";
import { authHeaders, participantToken } from "@/lib/candidate-auth";
import { authGeneration, subscribeAuthChanges } from "@/lib/proctor-api";
import { resolveApiBase } from "@/lib/api-base";
import {
  benchmarkStatus,
  benchmarkTrend,
  formatDuration,
  readBoundedResponse,
  rememberProfile,
  BENCHMARK_HISTORY_LIMIT,
} from "@/lib/team-benchmarks";
import {
  bestSpeedup,
  bestSummary,
  formatSpeedup,
  parseSoloBenchmarks,
  problemsOf,
  runsForProblem,
  type SoloRun,
} from "@/lib/solo-benchmarks";
import { parseFoldedStacks, type FlameProfile } from "@/lib/flamegraph";
import { Flamegraph } from "./Flamegraph";

const HISTORY_BYTES = 8 * 1024 * 1024;
const STACKS_BYTES = 8 * 1024 * 1024;
const PROFILE_CACHE = 3;
const TIMEOUT = 10_000;
const PAGE_SIZE = 10;
const BENCHMARK_POLL_MS = 5000;
const OPEN_STATUSES = new Set(["waiting", "queued", "running"]);
const WAITING = new Set(["queued", "waiting"]);
const tone = (run: SoloRun) =>
  run.status === "ok" && !run.pending && !run.superseded
    ? "success"
    : run.status === "failed_verify"
      ? "error"
      : run.pending || run.status === "waiting" || run.status === "queued"
        ? "info"
        : "warning";
const describe = (e: unknown, fallback: string) =>
  e instanceof Error && /sign-in|unavailable|format|too large/i.test(e.message)
    ? e.message
    : fallback;

/** This contestant's own measurements, problem by problem. Nobody else's
 *  times and no ranking: during the round a contestant is told how fast
 *  their code is, not where that puts them. */
export function SoloBenchmarks({
  contestUid,
  visible,
  apiBase = resolveApiBase(),
}: {
  contestUid: string;
  visible: boolean;
  apiBase?: string;
}) {
  const [runs, setRuns] = useState<SoloRun[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [profiles, setProfiles] = useState<Map<string, FlameProfile>>(new Map());
  const [profiling, setProfiling] = useState(false);
  const [page, setPage] = useState(1);
  const epoch = useRef(0);
  const flight = useRef<AbortController | null>(null);
  const base = apiBase.replace(/\/$/, "");
  const endpoint = `${base}/participant/contests/${encodeURIComponent(contestUid)}/bench/benchmarks`;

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
        const bytes = await fetchArtifact(endpoint, null, HISTORY_BYTES);
        if (!bytes) return;
        const history: unknown = JSON.parse(new TextDecoder().decode(bytes));
        const parsed = parseSoloBenchmarks(history);
        setRuns(parsed);
        setTruncated(Array.isArray(history) && history.length > BENCHMARK_HISTORY_LIMIT);
        setLoaded(true);
        // Refresh returns to the newest measurements, as in the team panel; a
        // poll is not the contestant asking, and leaves the page alone.
        if (!polled) setPage(1);
        setProblem((previous) => {
          const labels = problemsOf(parsed);
          return previous && labels.includes(previous) ? previous : (labels[0] ?? null);
        });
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
    [endpoint, visible, fetchArtifact]
  );

  const reload = useRef(loadHistory);
  reload.current = loadHistory;

  // Poll only while a measurement is actually open, exactly as the team
  // panel does: a settled panel costs nothing, and a contestant who opened
  // this while queued must not read "Queued" for the rest of the round.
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

  const labels = useMemo(() => problemsOf(runs), [runs]);
  const shown = useMemo(() => (problem ? runsForProblem(runs, problem) : runs), [runs, problem]);
  // The selection follows the problem: a run from another problem left
  // selected would show its timing under this problem's heading.
  useEffect(() => {
    setSelected((previous) =>
      previous && shown.some((r) => r.uid === previous) ? previous : (shown[0]?.uid ?? null)
    );
  }, [problem, shown]);
  // The page follows the problem only. Every poll replaces the history, and
  // resetting on that sent someone reading page 2 back to page 1 every 5 s
  // for as long as their newest run was queued.
  useEffect(() => {
    setPage(1);
  }, [problem]);

  const run = useMemo(() => shown.find((r) => r.uid === selected) ?? null, [shown, selected]);

  useEffect(() => {
    if (!visible || !run?.hasProfile || profiles.has(run.uid)) return;
    let cancelled = false;
    setProfiling(true);
    void (async () => {
      try {
        const bytes = await fetchArtifact(
          `${endpoint}/${encodeURIComponent(run.uid)}/stacks`,
          "text/plain",
          STACKS_BYTES
        );
        if (!bytes || cancelled) return;
        // No owner map: one program, one author, so every frame is theirs.
        const profile = parseFoldedStacks(new TextDecoder().decode(bytes), new Map());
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
      setProfiling(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run?.uid, run?.hasProfile, visible, endpoint]);

  useEffect(() => {
    epoch.current++;
    setRuns([]);
    setLoaded(false);
    setError(null);
    setTruncated(false);
    setProblem(null);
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
      setProblem(null);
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

  useEffect(() => {
    setProfiles(new Map());
  }, [endpoint]);

  const pageCount = Math.max(1, Math.ceil(shown.length / PAGE_SIZE));
  const shownPage = Math.min(page, pageCount);
  const { trend, ceiling } = useMemo(() => {
    const trend = benchmarkTrend(shown).slice(-30) as SoloRun[];
    return { trend, ceiling: Math.max(1, ...trend.map((r) => r.median! + (r.iqr ?? 0) / 2)) };
  }, [shown]);
  const best = useMemo(() => bestSpeedup(shown), [shown]);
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
          Nothing measured yet. Submitting a solution that passes every test earns a measurement;
          running one against the samples does not.
        </Text>
      )}
      {labels.length > 1 && (
        <HStack gap={2} wrap="wrap" role="group" aria-label="Problem">
          {labels.map((label) => (
            <IconButton
              key={label}
              type="button"
              label={`Problem ${label}`}
              variant={label === problem ? "primary" : "secondary"}
              size="sm"
              aria-pressed={label === problem}
              onClick={() => setProblem(label)}
              icon={<span aria-hidden>{label}</span>}
            />
          ))}
        </HStack>
      )}
      {best !== null && <Banner {...bestSummary(problem, best)} />}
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
      {shown.length > 1 && (
        <VStack gap={2}>
          <Text type="supporting" id="earlier-solo-runs">
            Earlier submissions
          </Text>
          <VStack gap={0} role="group" aria-labelledby="earlier-solo-runs">
            <List density="compact">
              {shown.slice((shownPage - 1) * PAGE_SIZE, shownPage * PAGE_SIZE).map((item) => (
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
              totalItems={shown.length}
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

/** Median per revision, with each run's IQR as whiskers: a difference
 *  smaller than them is the machine, not the code. */
function Trend({
  trend,
  ceiling,
  selected,
  onSelect,
}: {
  trend: SoloRun[];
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
  const step = tickStep(trend.length, W - 64, 36);
  const y = (value: number) => floor - (Math.max(0, value) / ceiling) * (floor - top);
  return (
    <div ref={box} style={{ width: "100%" }}>
      {W > 0 && (
        <svg
          width={W}
          height={H}
          role="img"
          aria-label={`Median runtime by submission. ${trend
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
          {/* The starter's own time, so the chart shows what is being beaten
              rather than only the shape of the contestant's own attempts. */}
          {trend[0]?.baselineMedian != null && trend[0].baselineMedian <= ceiling && (
            <g>
              <line
                x1={44}
                x2={W - 20}
                y1={y(trend[0].baselineMedian)}
                y2={y(trend[0].baselineMedian)}
                stroke="var(--color-text-secondary)"
                strokeDasharray="4 3"
                strokeWidth={1}
              />
              <text
                x={W - 20}
                y={y(trend[0].baselineMedian) - 4}
                textAnchor="end"
                fill="currentColor"
              >
                starter
              </text>
            </g>
          )}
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
  run: SoloRun;
  profile: FlameProfile | null;
  profiling: boolean;
}) {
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
          {run.problemLabel
            ? `Problem ${run.problemLabel}, revision ${run.revision}`
            : `Revision ${run.revision}`}
        </Heading>
        <Badge variant={tone(run)} label={benchmarkStatus(run)} />
      </HStack>
      {profiling && <Text type="supporting">Reading the profile…</Text>}
      {profile && <Flamegraph profile={profile} title="Select a frame to zoom to it" />}
      {run.error && <Banner status="warning" title={run.error} />}
      {run.verifyReason && (
        <Banner
          status="error"
          title="This measurement was rejected: the program's output did not match the starter's."
          description={
            <Text color="inherit" style={{ overflowWrap: "anywhere" }}>
              {run.verifyReason}
              {"\n\n"}
              The benchmark runs on its own hidden input, far larger than the sample tests. An
              optimization can pass every test and still diverge here, usually at a boundary the
              small cases never reach — an overflow, or a shortcut that only holds for small input.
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
        {/* Speedup first: it is what the round is scored on, and the raw
            median is only meaningful beside the starter's. */}
        <Stat
          label={run.pending ? "provisional speedup" : "vs the starter"}
          value={formatSpeedup(run.speedup)}
        />
        <Stat
          label={run.pending ? "provisional median" : "median"}
          value={run.median === null ? "—" : formatDuration(run.median)}
        />
        <Stat
          label="starter"
          value={run.baselineMedian === null ? "—" : formatDuration(run.baselineMedian)}
        />
        <Stat label="IQR" value={run.iqr === null ? "—" : formatDuration(run.iqr)} />
        <Stat label="repetitions" value={run.repetitions?.toString() ?? "—"} />
        <Stat label="instructions" value={run.instructions?.toLocaleString() ?? "—"} />
      </HStack>
    </VStack>
  );
}
