import { STORAGE_KEYS } from "../constants/storage-keys.ts";
import type { ProctorSession } from "./proctor-api.ts";

/** How long a record speaks for itself while the server cannot be asked. */
const FRESH_MS = 24 * 60 * 60 * 1000;

/** The contest session this device last had open, if it recorded one. */
export function recordedSession(
  store?: Pick<Storage, "getItem">
): { id: string; fresh: boolean } | null {
  try {
    const record = JSON.parse(
      (store ?? localStorage).getItem(STORAGE_KEYS.ACTIVE_SESSION) ?? "null"
    );
    if (typeof record?.id !== "string" || !record.id) return null;
    const age = Date.now() - Date.parse(record.updated_at);
    // No readable time: treat it as current. Asking a stranger's question of
    // a candidate mid-contest is the worse mistake.
    return { id: record.id, fresh: !(Math.abs(age) > FRESH_MS) };
  } catch {
    return null;
  }
}

/**
 * Whether this person is in a contest right now, so a restarted app should
 * take them on without asking who they are.
 *
 * Practice (no end) does not count: left open on a lab computer, it would skip
 * the question for as long as the sign-in lasts.
 */
export function contestInProgress(session: ProctorSession): boolean {
  return (
    ["active", "pending"].includes(session.status) &&
    !session.ended_at &&
    session.ends_at !== null &&
    ["verification", "running"].includes(session.phase)
  );
}

/**
 * Whether the server says that this person's exam has begun and is still
 * going. Stricter than the above: checking in is not enough.
 */
export function examRunning(session: ProctorSession): boolean {
  return contestInProgress(session) && session.status === "active" && session.phase === "running";
}
