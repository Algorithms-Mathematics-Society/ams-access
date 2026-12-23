/**
 * The app's proctoring-event queue: the durable core wired to real storage
 * and the real API.
 *
 * All the behaviour lives in `violation-queue-core.ts`, which takes its
 * storage and transport as parameters, the failure modes that matter
 * (offline, quota exhausted, corrupt storage, concurrent flush) are all
 * awkward to reach through the real ones.
 */

import { reportEvents } from "./proctor-api";
import {
  LEGACY_STORAGE_KEY,
  ViolationQueue,
  type QueuedEvent,
  type StoredEvent,
} from "./violation-queue-core";

// A queue is bound to one session, but the session id is only known after
// login, so the queue is created lazily, one for each session.
// Each is kept: on a full device it holds events that are nowhere else.
const queues = new Map<string, ViolationQueue>();

// Server-Side Rendering has no localStorage. An in-memory fallback keeps the
// module importable during a build rather than throwing at module scope.
const memory = new Map<string, string>();
const store =
  typeof localStorage !== "undefined"
    ? localStorage
    : {
        getItem: (k: string) => memory.get(k) ?? null,
        setItem: (k: string, v: string) => void memory.set(k, v),
      };

try {
  if (typeof localStorage !== "undefined") localStorage.removeItem(LEGACY_STORAGE_KEY);
} catch {
  // Storage blocked: nothing reads the legacy key any more, so it is inert.
}

function forSession(sessionUid: string): ViolationQueue {
  let queue = queues.get(sessionUid);
  if (!queue) {
    queue = new ViolationQueue(
      store,
      (events: StoredEvent[]) => reportEvents(sessionUid, events),
      sessionUid,
      undefined,
      () => (typeof sessionStorage === "undefined" ? null : sessionStorage)
    );
    queues.set(sessionUid, queue);
  }
  return queue;
}

/** Record an event locally. Never throws, callers are detectors. */
export function enqueue(sessionUid: string, event: QueuedEvent): void {
  forSession(sessionUid).enqueue(event);
}

// The session the exam surface is currently running.
//
// Most detectors sit a long way from where the session id lives: the paste
// handler is a CodeMirror extension, the focus listener is a window event.
// Threading an id through CodeMirror to reach a logging call is a lot of
// plumbing for one string, and the queue already knows which session it is
// bound to. So the surface declares it once and detectors report without
// having to be handed it.
let activeSession: string | null = null;

/** Called by the contest surface when the session is known, and with null on
 *  the way out so nothing is attributed to a session that has ended. */
export function setActiveSession(sessionUid: string | null): void {
  activeSession = sessionUid;
}

/**
 * Report an event against whatever session is running.
 *
 * A no-op before a session exists, which is the right answer: an event with
 * nowhere to belong is not worth inventing a home for.
 */
export function report(event: QueuedEvent): void {
  if (!activeSession) return;
  enqueue(activeSession, event);
}

/** The session a signal raised now belongs to (see `report`). */
export function currentSession(): string | null {
  return activeSession;
}

/**
 * Queue an event for the session that owned it when it was raised, which a
 * late caller captured then. Never the session active now: by the time a slow
 * native write fails, the sitting may be over or another candidate may be in.
 * A session that is no longer active is sent at once, since nothing else will
 * flush it.
 */
export function enqueueFor(sessionUid: string, event: QueuedEvent): void {
  enqueue(sessionUid, event);
  if (activeSession !== sessionUid) void flushBeforeExit(sessionUid);
}

export function pendingCount(sessionUid: string): number {
  return forSession(sessionUid).pendingCount();
}

export async function flush(sessionUid: string): Promise<number> {
  return forSession(sessionUid).flush();
}

/** For a clean exit: try once, but never block leaving the exam. */
export async function flushBeforeExit(sessionUid: string): Promise<void> {
  try {
    await flush(sessionUid);
  } catch {
    // The queue is durable; whatever is left goes out on the next launch.
  }
}

export function clear(sessionUid: string): void {
  forSession(sessionUid).clear();
}
