/**
 * How many missed heartbeats mean "offline".
 *
 * Pure, because the judgement is a policy call rather than a network fact and
 * it needs testing without one. `navigator.onLine` is not that fact either,
 * it is true on a captive portal, and true when the wifi is associated but
 * the exam server is unreachable.
 *
 * The bar is deliberately not one failure. Exam-hall wifi drops packets, and
 * locking every candidate's editor the first time one is lost would be a
 * self-inflicted incident affecting the whole room at once. Three consecutive
 * misses at a 60s interval is roughly three minutes of genuine silence, which
 * matches the resilience bar: survive minutes offline, never lose typed code.
 */

import { jitteredDelayMs } from "./retry-jitter.ts";

export type HeartbeatState = {
  consecutiveFailures: number;
  lastOkAtMs: number | null;
};

/** Consecutive misses before the editor locks. */
export const LOCK_AFTER_FAILURES = 3;

/** One miss is worth showing in the status strip, without locking anything. */
const DEGRADED_AFTER_FAILURES = 1;

export type ConnectionLevel = "online" | "degraded" | "offline";

export function initialHeartbeatState(): HeartbeatState {
  return { consecutiveFailures: 0, lastOkAtMs: null };
}

/** A success clears the streak outright, the run of failures is what matters,
 * not their total. A candidate on flaky wifi that recovers every other minute
 * is working, not offline. */
export function onSuccess(_state: HeartbeatState, atMs: number): HeartbeatState {
  return { consecutiveFailures: 0, lastOkAtMs: atMs };
}

export function onFailure(state: HeartbeatState): HeartbeatState {
  return { ...state, consecutiveFailures: state.consecutiveFailures + 1 };
}

export function connectionLevel(state: HeartbeatState): ConnectionLevel {
  if (state.consecutiveFailures >= LOCK_AFTER_FAILURES) return "offline";
  if (state.consecutiveFailures >= DEGRADED_AFTER_FAILURES) return "degraded";
  return "online";
}

/**
 * How long after a missed beat to try again, in ms.
 *
 * The room is blocked from 12 seconds after the first miss until a beat
 * succeeds, so it does not wait for the next minute's: it asks again after 5
 * to 10 seconds, for as long as it takes. `tries` counts the quick retries
 * already made since the last success.
 *
 * A server that answers but refuses (429, 503, any 4xx) is up, and a hall
 * asking again would keep it busy or change nothing: the random part then
 * doubles to at most 15 seconds. Its Retry-After is a floor, with the random
 * part on top so that a hall told the same number does not return together.
 * It counts up to a minute, because the minute's own beat goes out anyway.
 */
export function heartbeatRetryMs(
  tries: number,
  missed: { status: number; retryAfterSeconds?: number } | null,
  random: () => number = Math.random
): number {
  const status = missed?.status ?? 0;
  const refused = status === 503 || (status >= 400 && status < 500);
  return (
    Math.min(missed?.retryAfterSeconds ?? 0, 60) * 1000 +
    jitteredDelayMs(refused ? tries : 0, {
      baseMs: 5_000,
      capMs: 15_000,
      floorMs: 5_000,
      random,
    })
  );
}

/** A known browser disconnection blocks immediately. Server silence blocks
 * only at `offline`; `degraded` remains a nonblocking warning. */
/**
 * Whether connectivity should stop a candidate typing. It should not.
 *
 * This used to return true after three missed heartbeats, and the contest
 * room passed it straight into the editor's `readOnly`. On 21 Oct the server
 * was saturated rather than unreachable, heartbeats timed out, and
 * candidates who had got into the room found the editor dead. One of them
 * pressed keys trying to make it respond, opened Windows Game Bar by
 * accident, and was then shown a blocking "restricted application" overlay
 * he could not dismiss. He powered the machine off to escape.
 *
 * Nothing was gained for that. The draft is written to the device on every
 * keystroke and does not need the network; the only thing that genuinely
 * requires the server is submitting, which has its own guard and its own
 * error. Taking the keyboard away during an exam because a heartbeat was
 * slow is a far worse failure than letting someone type into a buffer that
 * is already safe.
 *
 * Kept as a named function returning false, rather than deleted at the call
 * site, so the reasoning sits where the next person looks for it.
 */
export function shouldLockEditor(_state: HeartbeatState, _browserOnline = true): boolean {
  return false;
}

/**
 * How long since the server last answered, for the status strip.
 *
 * Null before the first success: "we have never reached the server" and "we
 * reached it a second ago" are different things and must not render the same.
 */
export function secondsSinceContact(state: HeartbeatState, nowMs: number): number | null {
  if (state.lastOkAtMs === null) return null;
  return Math.max(0, Math.round((nowMs - state.lastOkAtMs) / 1000));
}
