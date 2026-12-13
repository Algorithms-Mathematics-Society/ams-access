/** The individual benchmarking round's measurements.
 *
 *  Built on `team-benchmarks`, not copied from it: parsing, status wording,
 *  the trend filter and duration formatting are the same measurements either
 *  way, and a second copy would drift from the one the team round is tested
 *  against. What is genuinely different lives here — a run belongs to one
 *  problem, it is one person's work rather than four people's, and what the
 *  contestant is ranked on is its ratio to the starter they were handed.
 */
import {
  BENCHMARK_HISTORY_LIMIT,
  clearFirstMeasurements,
  parseBenchmarks,
  type BenchmarkRun,
} from "./team-benchmarks.ts";

export type SoloRun = BenchmarkRun & {
  /** The problem this timing belongs to. A contestant's runs span problems
   *  and are never comparable across them. */
  problemLabel: string;
  /** How many times faster than the starter. Null until the starter itself
   *  has been measured, or when this run produced no timing. */
  speedup: number | null;
  baselineMedian: number | null;
};

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const positive = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;

export function parseSoloBenchmarks(value: unknown): SoloRun[] {
  // Reuse the shared validation first: it is what rejects a malformed run,
  // and it throws rather than dropping, so a bad payload is never shown as a
  // short history that looks like lost measurements.
  const base = parseBenchmarks(value);
  const extra = new Map<
    string,
    { label: string; speedup: number | null; baseline: number | null }
  >();
  for (const v of (Array.isArray(value) ? value : []).slice(0, BENCHMARK_HISTORY_LIMIT)) {
    if (!record(v) || typeof v.uid !== "string") continue;
    extra.set(v.uid, {
      label: typeof v.problem_label === "string" ? v.problem_label.slice(0, 16) : "",
      speedup: positive(v.speedup),
      baseline: positive(v.baseline_median_ns),
    });
  }
  const runs = base.map((run) => {
    const found = extra.get(run.uid);
    return {
      ...run,
      problemLabel: found?.label ?? "",
      speedup: found?.speedup ?? null,
      baselineMedian: found?.baseline ?? null,
    };
  });
  // The shared parse asked "has anything settled" of the whole history. Ask
  // it again per problem: a first submission to B is not a re-measurement
  // because A was measured an hour ago.
  clearFirstMeasurements(runs, (run) => run.problemLabel);
  return runs;
}

/** The problems this contestant has a measurement for, in a stable order. */
export function problemsOf(runs: SoloRun[]): string[] {
  const seen = new Set<string>();
  for (const run of runs) if (run.problemLabel) seen.add(run.problemLabel);
  return [...seen].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

export const runsForProblem = (runs: SoloRun[], label: string): SoloRun[] =>
  runs.filter((r) => r.problemLabel === label);

/** The contestant's best measured speedup on a problem, which is what the
 *  ranking uses: a later revision that came out slower does not cost them
 *  the faster one they already demonstrated. */
export function bestSpeedup(runs: SoloRun[]): number | null {
  const measured = runs
    .filter((r) => r.status === "ok" && !r.pending && !r.superseded && r.speedup !== null)
    .map((r) => r.speedup as number);
  return measured.length ? Math.max(...measured) : null;
}

/** "3.4× faster" reads as a result; "0.72×" has to read as a warning, so
 *  slower than the starter is spelled out rather than left to the reader. */
export function formatSpeedup(speedup: number | null): string {
  if (speedup === null) return "—";
  if (speedup >= 1)
    return `${speedup.toLocaleString(undefined, {
      maximumFractionDigits: speedup < 10 ? 2 : 1,
    })}× faster`;
  const slower = 1 / speedup;
  return `${slower.toLocaleString(undefined, {
    maximumFractionDigits: slower < 10 ? 2 : 1,
  })}× slower`;
}

/** The line above the measurements. Slower than the starter is a warning,
 *  not a success, and a history that names no problem does not print one. */
export function bestSummary(
  problem: string | null,
  best: number
): { status: "success" | "warning"; title: string } {
  return {
    status: best >= 1 ? "success" : "warning",
    title: `Your best${problem ? ` on problem ${problem}` : ""}: ${formatSpeedup(best)} than the starter.`,
  };
}
