import { jitteredDelayMs } from "../../../lib/retry-jitter.ts";
// This identifier deduplicates a setup attempt. Only the server can authorize it.
export const SETUP_ATTEMPT_KEY = "ams_setup_entry_attempt";

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let mustStartFresh = false;

/** A copy that outlives the window, because `sessionStorage` does not.
 *
 * The attempt id is what tells the server "this is the same sitting". Kept
 * only in `sessionStorage`, it died when the proctor was closed, so every
 * relaunch minted a new id against a session the server still had open. That
 * reads as a second attempt: the server asks an organizer to approve it, and
 * the completed-setup handoff never matches, so the contest screen sends the
 * candidate back to setup — verified, with a healthy session, and looping.
 * That is what happened to a hall of 128 on 3 December.
 *
 * Mirroring into `localStorage` makes a relaunch a replay. It is a mirror and
 * not the source: the injected storage still wins when it has a value, so
 * every caller and every test that supplies its own storage is unaffected.
 */
function mirror(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function readMirror(contestId: string): string | null {
  try {
    const saved = JSON.parse(mirror()?.getItem(SETUP_ATTEMPT_KEY) ?? "null");
    return saved?.contestId === contestId && UUID.test(saved?.id ?? "") ? saved.id : null;
  } catch {
    return null;
  }
}

export function setupAttemptId(
  storage: Storage,
  contestId: string,
  uuid: () => string,
  fresh = false
): string {
  const raw = storage.getItem(SETUP_ATTEMPT_KEY);
  let saved;
  try {
    saved = JSON.parse(raw ?? "null");
  } catch {
    saved = null;
  }
  if (!fresh && !mustStartFresh && saved?.contestId === contestId && UUID.test(saved?.id ?? ""))
    return saved.id;
  // Nothing in this window, but this machine may already hold an attempt for
  // this contest from before a restart. Resuming it is the whole fix.
  if (!fresh && !mustStartFresh) {
    const carried = readMirror(contestId);
    if (carried) {
      storage.setItem(SETUP_ATTEMPT_KEY, JSON.stringify({ contestId, id: carried }));
      return carried;
    }
  }
  const id = uuid();
  if (!UUID.test(id)) throw new Error("Could not identify this setup attempt.");
  // Persist before sending: a timed-out authorization may have reached the server.
  const record = JSON.stringify({ contestId, id });
  storage.setItem(SETUP_ATTEMPT_KEY, record);
  try {
    mirror()?.setItem(SETUP_ATTEMPT_KEY, record);
  } catch {
    /* The window's own copy is enough to finish this sitting. */
  }
  mustStartFresh = false;
  return id;
}

export function clearSetupAttempt(storage: Storage): void {
  // A failed removal must not let this document reuse the old authorized attempt.
  mustStartFresh = true;
  storage.removeItem(SETUP_ATTEMPT_KEY);
  try {
    mirror()?.removeItem(SETUP_ATTEMPT_KEY);
  } catch {
    /* Cleared in memory; a stale mirror cannot outlive mustStartFresh here. */
  }
}

/** Home's mount. Returning Home ends the attempt this window owned, so a
 * later entry is authorized afresh. A relaunched app arrives with an empty
 * window: there the machine's copy is the attempt the server still holds, and
 * it must survive Home for Resume to replay it. */
export function releaseWindowSetupAttempt(storage: Storage): void {
  let owned = true;
  try {
    owned = storage.getItem(SETUP_ATTEMPT_KEY) !== null;
  } catch {
    /* Unreadable: treat as owned and clear. */
  }
  if (owned) clearSetupAttempt(storage);
}

export type AuthorizedSession = {
  uid: string;
  contest_uid: string;
  status: string;
  entry_attempt_id?: string | null;
};

export function assertSetupAuthorization(
  session: AuthorizedSession,
  contestId: string,
  attemptId: string,
  sessionId?: string
): void {
  if (
    !session.uid ||
    !["pending", "active"].includes(session.status) ||
    session.contest_uid !== contestId ||
    session.entry_attempt_id !== attemptId ||
    (sessionId && session.uid !== sessionId)
  ) {
    throw new Error(
      "The server could not authorize this setup attempt. Ask your invigilator for help before continuing."
    );
  }
}

export type SetupAccess<S, R> =
  | { kind: "ready"; session: S }
  | { kind: "approval"; sessionId: string; request: R | null };

/** Server overload answers that a retry of the same entry attempt can fix. */
const OVERLOADED = new Set([429, 500, 502, 503, 504]);
export const SESSION_OPEN_RETRIES = 3;

/** The entry attempt id makes a repeated POST idempotent, so an explicit
 * overload answer is retried with full jitter (a whole room opens at once).
 * Network failures and timeouts are not: the server may still be working. */
async function startWithBackoff<S>(ports: {
  start: () => Promise<S>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}): Promise<S> {
  const sleep = ports.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await ports.start();
    } catch (error) {
      const failure = error as { status?: number; retryAfterSeconds?: number } | null;
      if (attempt >= SESSION_OPEN_RETRIES || !OVERLOADED.has(failure?.status ?? 0)) throw error;
      const wait = failure?.retryAfterSeconds;
      await sleep(
        jitteredDelayMs(attempt, {
          baseMs: 2000,
          capMs: 15_000,
          floorMs: typeof wait === "number" && Number.isFinite(wait) ? wait * 1000 : 0,
          random: ports.random ?? Math.random,
        })
      );
    }
  }
}

/** The POST response is authority. Neither a local nonce nor a GET approval grants setup. */
export async function authorizeSetupEntry<S extends AuthorizedSession, R>(
  context: { contestId: string; attemptId: string },
  ports: {
    start: () => Promise<S>;
    latest: (sessionId: string) => Promise<R | null>;
    sleep?: (ms: number) => Promise<void>;
    random?: () => number;
  }
): Promise<SetupAccess<S, R>> {
  let session: S;
  try {
    session = await startWithBackoff(ports);
  } catch (error) {
    const failure = error as { status?: number; code?: string; detail?: { session_uid?: unknown } };
    if (
      failure?.status !== 409 ||
      failure.code !== "REENTRY_APPROVAL_REQUIRED" ||
      typeof failure.detail?.session_uid !== "string" ||
      !failure.detail.session_uid
    )
      throw error;
    const sessionId = failure.detail.session_uid;
    return { kind: "approval", sessionId, request: await ports.latest(sessionId) };
  }
  assertSetupAuthorization(session, context.contestId, context.attemptId);
  return { kind: "ready", session };
}

/** Single owner across duplicate clicks/effect replay. No timers or automatic retries. */
export function createSetupAuthorization<T>() {
  let pending: Promise<T> | null = null;
  let generation = 0;
  let pendingKey = "";
  return {
    run(start: () => Promise<T>, key = ""): Promise<T> {
      if (pending && key === pendingKey) return pending;
      generation++;
      pendingKey = key;
      const current = generation;
      const request = Promise.resolve().then(start);
      pending = request.finally(() => {
        if (current === generation) pending = null;
      });
      return pending;
    },
    invalidate() {
      generation++;
      pending = null;
    },
  };
}
