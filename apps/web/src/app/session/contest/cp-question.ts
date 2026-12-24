/**
 * The `cp` block of a problem projection, checked before the room reads it.
 *
 * The block arrives as JSON and was cast straight to its type. The problem
 * pane then calls `languages.some` and maps `subtasks` on every render, and
 * the language picker divides each limit, so one absent or misshapen field
 * was a render error in the middle of a paper. It degrades field by field: a
 * bad field falls back to something that still renders, a malformed language
 * is dropped on its own, and only a block that is not an object is no block.
 * The language list in particular must survive, because without it the
 * picker offers C++17 alone, whatever the contest allows.
 */
import type { CpLanguageInfo, CpQuestionInfo } from "./components/questions";

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const positive = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
const count = (v: unknown): number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;

export function parseCpQuestionInfo(
  raw: unknown,
  /** The paper's own CPU limit, for a block that carries none. */
  fallbackTimeLimitMs: number | null | undefined
): CpQuestionInfo | null {
  if (!record(raw)) return null;
  // 0 is the server's own "no limit recorded", and it stays a number: the
  // language picker divides it. Whoever prints it leaves the line out.
  const timeLimit = positive(raw.time_limit_ms) ?? positive(fallbackTimeLimitMs) ?? 0;

  const languages: CpLanguageInfo[] = [];
  const seen = new Set<string>();
  for (const l of Array.isArray(raw.languages) ? raw.languages.slice(0, 32) : []) {
    if (!record(l)) continue;
    const id = text(l.id, 40);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const multiplier = positive(l.tl_multiplier) ?? 1;
    languages.push({
      id,
      name: text(l.name, 60) || id,
      editor: text(l.editor, 40),
      // Its own limit, else the problem's scaled the way the server scales
      // it (cp_languages.describe), else unknown. Never a reason to drop it:
      // a language missing from the picker cannot be submitted in.
      time_limit_ms: positive(l.time_limit_ms) ?? Math.trunc(timeLimit * multiplier),
      tl_multiplier: multiplier,
    });
  }

  const subtasks: CpQuestionInfo["subtasks"] = [];
  for (const s of Array.isArray(raw.subtasks) ? raw.subtasks.slice(0, 200) : []) {
    if (!record(s)) continue;
    const dependencies = Array.isArray(s.dependencies)
      ? s.dependencies.filter((d): d is string => typeof d === "string").slice(0, 200)
      : null;
    subtasks.push({
      name: typeof s.name === "number" ? String(s.name) : text(s.name, 100),
      points: typeof s.points === "number" && Number.isFinite(s.points) ? s.points : null,
      tests: Array.isArray(s.tests)
        ? s.tests
            .filter((t): t is number => typeof t === "number" && Number.isSafeInteger(t) && t >= 0)
            .slice(0, 10_000)
        : count(s.tests) || [],
      ...(s.policy === "each-test" || s.policy === "complete-group" ? { policy: s.policy } : {}),
      ...(dependencies ? { dependencies } : {}),
    });
  }

  return {
    interactive: raw.interactive === true,
    input_file: text(raw.input_file, 200),
    output_file: text(raw.output_file, 200),
    test_count: count(raw.test_count),
    sample_count: count(raw.sample_count),
    ...(Array.isArray(raw.sample_tests)
      ? { sample_tests: raw.sample_tests.filter((t) => count(t) > 0).slice(0, 10_000) }
      : {}),
    subtasks,
    max_score:
      typeof raw.max_score === "number" && Number.isFinite(raw.max_score) && raw.max_score > 0
        ? raw.max_score
        : 0,
    time_limit_ms: timeLimit,
    memory_limit_mb: positive(raw.memory_limit_mb) ?? 0,
    languages,
    scoring: text(raw.scoring, 20) || "icpc",
  };
}

/** A limit in seconds, to at most two places and never ending in a point. */
export function formatSeconds(ms: number): string {
  return `${Number((ms / 1000).toFixed(2))} s`;
}

/** The header's time limit, or null when none is known: no line, not "0 s". */
export function cpTimeLimitLabel(cp: CpQuestionInfo): string | null {
  return cp.time_limit_ms > 0 ? `${cp.time_limit_ms / 1000} s` : null;
}

/** The per-language table: only when a language differs from the problem's
 *  limit, and only the languages whose limit is known. */
export function cpLanguageLimitRows(
  cp: CpQuestionInfo
): { id: string; name: string; limit: string }[] {
  const known = cp.languages.filter((l) => l.time_limit_ms > 0);
  return known.some((l) => l.time_limit_ms !== cp.time_limit_ms)
    ? known.map((l) => ({ id: l.id, name: l.name, limit: formatSeconds(l.time_limit_ms) }))
    : [];
}
