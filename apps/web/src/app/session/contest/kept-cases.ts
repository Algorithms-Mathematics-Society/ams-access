import { useCallback, useEffect, useRef } from "react";
import { STORAGE_KEYS } from "@/constants/storage-keys";
import { MAX_CUSTOM_CASES, type CustomCase } from "./custom-cases";

/**
 * The candidate's own cases, kept for when the page loads again.
 *
 * In the window's own storage: it ends with the app, and it is not the place
 * where the code is kept. Submit uses it when the disk is full, so the cases
 * take only a small part of it, and give that up at the first difficulty.
 */
type CasesOf = Record<string, CustomCase[]>;

/** All cases of a session together. Larger ones are left out, not cut. */
const MAX_KEPT_CHARS = 256_000;
const WRITE_AFTER_MS = 300;

function store(session: string, cases: CasesOf): void {
  let left = MAX_KEPT_CHARS;
  const kept: CasesOf = {};
  for (const [problem, list] of Object.entries(cases)) {
    const fit = list.filter((one) => {
      const size = JSON.stringify(one).length + 1;
      if (size > left) return false;
      left -= size;
      return true;
    });
    if (fit.length) kept[problem] = fit;
  }
  try {
    if (Object.keys(kept).length === 0) return remove();
    sessionStorage.setItem(STORAGE_KEYS.OWN_CASES, JSON.stringify({ session, cases: kept }));
  } catch {
    remove();
  }
}

function remove(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.OWN_CASES);
  } catch {
    // No window storage: nothing was kept there.
  }
}

function isCase(value: unknown): value is CustomCase {
  const one = value as Partial<CustomCase> | null;
  return (
    typeof one?.id === "string" &&
    typeof one.input === "string" &&
    (one.expected === null || typeof one.expected === "string")
  );
}

function read(session: string): CasesOf {
  const found: CasesOf = {};
  try {
    const kept = JSON.parse(sessionStorage.getItem(STORAGE_KEYS.OWN_CASES) ?? "null");
    if (kept?.session !== session) return found;
    for (const [problem, list] of Object.entries(kept.cases ?? {})) {
      const cases = Array.isArray(list) ? list.filter(isCase).slice(0, MAX_CUSTOM_CASES) : [];
      if (cases.length) found[problem] = cases;
    }
  } catch {
    // Unreadable: the room starts without cases, as it did before.
  }
  return found;
}

/** Brings the cases of this session back once, and keeps what is changed. Returns
 *  what ends it: the exam is finished and nothing of it stays. */
export function useKeptCases(
  session: string | null,
  cases: CasesOf,
  setCases: (update: (now: CasesOf) => CasesOf) => void
): () => void {
  const over = useRef(false);
  const unchanged = useRef(cases);
  useEffect(() => {
    if (!session) return;
    const before = read(session);
    if (Object.keys(before).length) setCases((now) => ({ ...before, ...now }));
  }, [session]);
  useEffect(() => {
    if (!session || cases === unchanged.current) return;
    const timer = setTimeout(() => {
      if (!over.current) store(session, cases);
    }, WRITE_AFTER_MS);
    return () => clearTimeout(timer);
  }, [session, cases]);
  return useCallback(() => {
    over.current = true;
    remove();
  }, []);
}
