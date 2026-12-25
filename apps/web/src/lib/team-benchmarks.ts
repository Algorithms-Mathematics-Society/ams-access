export type BenchmarkPart = { owner: string; share: number; symbols: [string, number][] };
export type BenchmarkRun = {
  uid: string;
  revision: number;
  status: string;
  pending: boolean;
  superseded: boolean;
  median: number | null;
  iqr: number | null;
  repetitions: number | null;
  instructions: number | null;
  hasProfile: boolean;
  error: string | null;
  /** Why a measurement was rejected -- for failed_verify, what did not match.
   *  Sent to candidates as well as staff, and dropped here until now, so a
   *  team whose benchmark failed saw a red badge and no reason at all. */
  verifyReason: string | null;
  parts: BenchmarkPart[];
};
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
/** The server returns every run, newest first; only the newest are kept. */
export const BENCHMARK_HISTORY_LIMIT = 1000;
export function parseBenchmarks(value: unknown): BenchmarkRun[] {
  if (!Array.isArray(value)) throw new Error("Invalid benchmark history");
  const ids = new Set<string>();
  const runs = value.slice(0, BENCHMARK_HISTORY_LIMIT).map((v): BenchmarkRun => {
    if (
      !record(v) ||
      typeof v.uid !== "string" ||
      !/^[a-f\d-]{36}$/i.test(v.uid) ||
      ids.has(v.uid) ||
      !Number.isSafeInteger(v.revision) ||
      (v.revision as number) < 0
    )
      throw new Error("Invalid benchmark run");
    ids.add(v.uid);
    const parts: BenchmarkPart[] = [];
    for (const p of Array.isArray(v.parts_profile) ? v.parts_profile.slice(0, 32) : []) {
      if (
        !record(p) ||
        typeof p.owner !== "string" ||
        number(p.share) === null ||
        (p.share as number) > 1
      )
        continue;
      parts.push({
        owner: text(p.owner, 100),
        share: p.share as number,
        symbols: (Array.isArray(p.top_symbols) ? p.top_symbols : [])
          .slice(0, 10)
          .flatMap((s): [string, number][] => {
            // The worker sends {symbol, samples}; older builds sent [name, count].
            const [name, count] = Array.isArray(s) ? s : record(s) ? [s.symbol, s.samples] : [];
            return typeof name === "string" && number(count) !== null
              ? [[text(name, 200), count as number]]
              : [];
          }),
      });
    }
    return {
      uid: v.uid,
      revision: v.revision as number,
      status: text(v.status, 40),
      pending: v.pending_remeasurement === true,
      superseded: v.superseded === true,
      median: number(v.median_ns),
      iqr: number(v.iqr_ns),
      repetitions: number(v.repetitions),
      instructions: number(v.instructions),
      hasProfile: v.has_profile === true,
      error: text(v.error, 300).trim() || null,
      // 1200, not 600: the reason now names which part diverged and where in
      // the output, and a 600-char cut landed in the middle of that.
      verifyReason: text(v.verify_reason, 1200).trim() || null,
      parts,
    };
  });
  clearFirstMeasurements(runs);
  return runs;
}
/** The server flags every waiting/queued run as pending, even the first.
 *  Newest first: only call it a re-measurement when an older run settled.
 *  `lane` names what a run is a re-measurement of; runs in different lanes
 *  (the individual round's problems) say nothing about each other. */
export function clearFirstMeasurements<T extends BenchmarkRun>(
  runs: T[],
  lane: (run: T) => string = () => ""
): void {
  const settled = new Set<string>();
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    if (run.pending && OPEN.has(run.status) && !settled.has(lane(run))) run.pending = false;
    if (SETTLED.has(run.status)) settled.add(lane(run));
  }
}
const OPEN = new Set(["waiting", "queued"]);
const SETTLED = new Set(["ok", "noisy", "rejected_host", "lost", "failed_verify"]);
export function benchmarkStatus(run: BenchmarkRun): string {
  if (run.pending) return "Re-measuring. Not a regression";
  if (run.superseded) return "Superseded measurement";
  return (
    (
      {
        ok: "Measured",
        waiting: "Waiting",
        queued: "Queued",
        noisy: "Noisy measurement",
        rejected_host: "Measurement host rejected",
        lost: "Measurement interrupted",
        failed_verify: "Incorrect result",
        cancelled: "Cancelled measurement",
      } as Record<string, string>
    )[run.status] ?? "Measurement unavailable"
  );
}
/**
 * What to say under a run that has not finished, in ams-api's meaning of the
 * two open statuses (`db/models/benchmark.py`, `api/routes/teams.py`
 * `_RUN_ERRORS`): `waiting` has not been dispatched (a run in flight, the
 * cooldown, or a setup fault the server retries); `queued` has been dispatched
 * and is in progress. The panels had the two the wrong way round, so a run the
 * server had not sent anywhere was captioned "Measuring".
 */
export function openRunCaption(status: string): { label: string; text: string } {
  return status === "queued"
    ? {
        label: "Measuring",
        text: "Being measured. Runs take turns on one quiet measurement machine so that timings compare; the harness then discards a warm-up and takes the median of several runs.",
      }
    : {
        label: "Waiting to start",
        text: "Not started yet. Runs are measured one at a time, after the previous run and a short cooldown. This updates by itself when the measurement starts.",
      };
}
/** Pending/noisy points are deliberately excluded from the measured trend. */
/** A duration in nanoseconds in the largest unit that keeps it readable. */
export function formatDuration(nanoseconds: number): string {
  const units: [number, string][] = [
    [1e9, "s"],
    [1e6, "ms"],
    [1e3, "µs"],
  ];
  for (const [size, unit] of units)
    if (nanoseconds >= size) {
      const value = nanoseconds / size;
      return `${value.toLocaleString(undefined, { maximumFractionDigits: value < 10 ? 2 : value < 100 ? 1 : 0 })} ${unit}`;
    }
  return `${Math.round(nanoseconds).toLocaleString()} ns`;
}
/** The worker also attributes time outside every part ("other") and to the
 * benchmark driver itself ("entry"); neither is a team member's part. */
export function partLabel(owner: string): string {
  if (owner === "other") return "Outside the parts";
  if (owner === "entry") return "Benchmark driver";
  return `Part ${owner}`;
}
/** One colour per part, shared by the share bar, its legend and the flamegraph,
 *  so a colour means the same thing wherever a team sees it. Parts beyond the
 *  palette, and anything the profile does not attribute, stay neutral: a wrong
 *  owner is worse than an unclaimed frame. */
const HUES = ["blue", "teal", "purple", "orange", "pink", "cyan"] as const;
function hue(owner: string | null): (typeof HUES)[number] | null {
  if (!owner) return null;
  const index = Number(owner) - 1;
  return Number.isInteger(index) && index >= 0 && index < HUES.length ? HUES[index] : null;
}
export const partFill = (owner: string | null) =>
  `var(--color-background-${hue(owner) ?? "muted"})`;
export const partInk = (owner: string | null) =>
  hue(owner) ? `var(--color-text-${hue(owner)})` : "var(--color-text-secondary)";
export function benchmarkTrend(runs: BenchmarkRun[]) {
  return runs
    .filter((r) => r.status === "ok" && !r.pending && !r.superseded && r.median !== null)
    .slice()
    .sort((a, b) => a.revision - b.revision);
}
export async function readBoundedResponse(
  response: Response,
  maximum: number
): Promise<Uint8Array> {
  if (Number(response.headers.get("content-length")) > maximum) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Response is too large");
  }
  if (!response.body) throw new Error("Empty response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximum) throw new Error("Response is too large");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

/** Returns a copy of `cache` with `uid` as the newest entry, dropping the oldest beyond `max`. */
export function rememberProfile<T>(
  cache: ReadonlyMap<string, T>,
  uid: string,
  profile: T,
  max: number
): Map<string, T> {
  const next = new Map(cache);
  next.delete(uid);
  next.set(uid, profile);
  while (next.size > max) next.delete(next.keys().next().value as string);
  return next;
}
