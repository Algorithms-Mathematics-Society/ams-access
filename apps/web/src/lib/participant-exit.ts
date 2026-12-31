import { STORAGE_KEYS, finishedContestKey } from "../constants/storage-keys.ts";
import {
  PARTICIPANT_RECORD_KEYS,
  RESUME_OWNER_KEY,
  SESSION_RECORD_KEYS,
  currentParticipantUid,
  logout,
} from "./proctor-api.ts";

import {
  BUFFER_PREFIX,
  OWNER_PREFIX,
  draftSessionId,
  isBufferKey,
  isSessionWorkKey,
} from "../app/session/contest/draft-keys.ts";

/** The answer buffer's key prefix (answer-buffer.ts `bufferKey`). The draft
 * key family (buffers, kept copies, the records that decide a restore) comes
 * from draft-keys.ts, which imports nothing, so the launch screen does not
 * load the buffer module for it. */
export const BUFFER_KEY_PREFIX = `${BUFFER_PREFIX}:`;

function deviceStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // A locked-down profile: the token is still dropped.
  }
}

/** Records that a session on this device is the signed-in participant's
 * (participant id only). Called by the room; never overwrites. */
export function markSessionOwner(sessionId: string, store: Storage | null = deviceStorage()) {
  const owner = currentParticipantUid();
  const key = `${OWNER_PREFIX}:${sessionId}`;
  try {
    if (owner && store && store.getItem(key) === null) store.setItem(key, owner);
  } catch {
    // Unrecorded: the session is nobody's, so its drafts are kept.
  }
}

/** Sessions the room recorded as `owner`'s (`ams_session_owner:<session>`). */
function recordedSessionIds(store: Pick<Storage, "getItem">, owner: string | null): Set<string> {
  const ids = new Set<string>();
  try {
    if (owner)
      for (const key of Object.keys(store))
        if (key.startsWith(`${OWNER_PREFIX}:`) && store.getItem(key) === owner)
          ids.add(key.slice(OWNER_PREFIX.length + 1));
  } catch {
    // Unreadable storage: no session is known to be theirs.
  }
  return ids;
}

/**
 * The sessions this device ties to `owner`: those the room recorded as
 * theirs, and the active and last session records, which sign-in keeps only
 * for the participant they belong to (unless an expired exit marked them for
 * someone else). A session with neither (written by v5.10.0 or earlier) has
 * no known owner here.
 */
export function ownSessionIds(store: Pick<Storage, "getItem">, owner: string | null): Set<string> {
  const ids = recordedSessionIds(store, owner);
  try {
    const mark = store.getItem(RESUME_OWNER_KEY);
    if (mark !== null && mark !== owner) return ids;
    for (const key of SESSION_RECORD_KEYS) {
      try {
        const id = JSON.parse(store.getItem(key) ?? "null")?.id;
        if (typeof id === "string" && id) ids.add(id);
      } catch {
        // An unreadable record names no session.
      }
    }
  } catch {
    // Unreadable storage: no session is known to be theirs.
  }
  return ids;
}

// Home's sign-out drops the token before its native cleanup, then exits:
// who is leaving is read first (`beginSignOut`).
let leaving: string | null = null;
export function beginSignOut(): string | null {
  return (leaving = currentParticipantUid());
}

/** A sign-out that finished after someone else signed in: removes only the
 * sessions the room recorded as `owner`'s, never the token, the session
 * records or anything of whoever is signed in now. */
export function discardRecordedSessions(
  owner: string | null,
  store: Storage | null = deviceStorage()
): void {
  // Signed straight back in: the work is theirs again, and may be in use.
  if (!owner || !store || owner === currentParticipantUid()) return;
  try {
    const own = recordedSessionIds(store, owner);
    for (const key of Object.keys(store)) {
      if (isSessionWorkKey(key) && own.has(draftSessionId(key) ?? "")) store.removeItem(key);
    }
    for (const id of own) store.removeItem(`${OWNER_PREFIX}:${id}`);
  } catch {
    // Storage may refuse; the sessions stay for the next sign-in to ignore.
  }
}

/** The sessions of `owner` with work on this device that may exist nowhere
 * else: a buffered answer or a kept copy. Another participant's drafts, and
 * drafts nobody can be named for, do not count. */
function unsentWorkSessions(store: Storage, owner: string | null): Set<string> {
  const own = ownSessionIds(store, owner);
  const ids = new Set<string>();
  try {
    for (const key of Object.keys(store)) {
      const id = isBufferKey(key) ? draftSessionId(key) : null;
      if (id && own.has(id)) ids.add(id);
    }
  } catch {
    // Unreadable storage: nothing readable to lose.
  }
  return ids;
}

export function hasOwnUnsentWork(store: Storage, owner: string | null): boolean {
  return unsentWorkSessions(store, owner).size > 0;
}

/** Whether all of `owner`'s unsent work belongs to contests that are over, so
 * none of it can be submitted any more. The finished marks and the session
 * records name a session's contest; work they do not place is not over. Whether
 * a contest is over only the server knows (`ask`): it may have got more time. */
export async function unsentWorkIsOver(
  store: Storage,
  owner: string | null,
  ask: (contestId: string) => Promise<{ phase: string }>
): Promise<boolean> {
  const left = unsentWorkSessions(store, owner);
  if (!owner || left.size === 0) return false;
  const marks = finishedContestKey(owner, "");
  const contests = new Set<string>();
  try {
    for (const id of left) {
      let placed = false;
      for (const key of Object.keys(store)) {
        const isMark = key.startsWith(marks);
        if (!isMark && !SESSION_RECORD_KEYS.includes(key)) continue;
        const record = readRecord(store, key);
        const contest = isMark ? key.slice(marks.length) : record?.contest_id;
        if (record?.id !== id || !contest) continue;
        contests.add(contest);
        placed = true;
      }
      if (!placed) return false;
    }
    const answers = await Promise.all([...contests].map(ask));
    return answers.every((contest) => contest?.phase === "ended");
  } catch {
    return false;
  }
}

function readRecord(store: Storage, key: string): { id?: string; contest_id?: string } | null {
  try {
    return JSON.parse(store.getItem(key) ?? "null");
  } catch {
    return null;
  }
}

// Kept out of proctor-api so screens that never sign anyone out (setup) do
// not carry it.
/**
 * The one way a participant stops being signed in on this device. Every
 * sign-out and every 401 exit calls it, so one person's session records can
 * never reach the next person to sign in on a shared machine.
 *
 * - `signed-out`: they chose to leave. Nothing of theirs stays (Home asks
 *   before discarding drafts). Drafts go only for their own sessions
 *   (`ownSessionIds`): on a shared machine another participant's drafts, and
 *   drafts nobody can be named for, stay.
 * - `replaced`: someone else signs them out at the launch gate. Their unsent
 *   drafts and Submit retry keys stay (`isSessionWorkKey`): the
 *   person at the keyboard cannot answer for them. Drafts are keyed by
 *   session, so only that session's participant gets them back.
 * - `expired`: the server refused the token. The same person usually signs
 *   straight back in, so the session records (resume and last finished) and
 *   the drafts stay, marked with their owner; `studentLogin` drops them for
 *   anyone else, or when the owner is unknown. They last only while the app
 *   stays open: a launch with no stored token runs `restoreToken`, which
 *   removes every `PARTICIPANT_RECORD_KEYS` entry, these included (drafts
 *   stay).
 *
 * `clearCache` drops cached responses, whose keys carry no identity.
 */
export function endParticipantSession(
  kind: "signed-out" | "replaced" | "expired",
  clearCache: () => void,
  store: Storage | null = deviceStorage()
): void {
  const owner = currentParticipantUid() ?? (kind === "signed-out" ? leaving : null);
  leaving = null;
  logout();
  clearCache();
  if (!store) return;
  // Read before the session records go: a sign-out deletes only the drafts of
  // the participant's own sessions (Home asks first about exactly those).
  const own = ownSessionIds(store, owner);
  try {
    // Own test cases stay for a page that loads again, never past a sign-in.
    sessionStorage.removeItem(STORAGE_KEYS.OWN_CASES);
  } catch {
    // No window storage: nothing was kept there.
  }
  if (kind !== "expired") {
    // What a full device could not store goes as its stored twin does below:
    // Submit's requests (`retry-store.ts`) and events (`violation-queue-core.ts`).
    try {
      for (const key of Object.keys(sessionStorage))
        if (
          key.startsWith("ams_proctor_") ||
          (kind === "signed-out" && isSessionWorkKey(key) && own.has(draftSessionId(key) ?? ""))
        )
          sessionStorage.removeItem(key);
    } catch {
      // No window storage: nothing was kept there.
    }
  }
  try {
    for (const key of Object.keys(store)) {
      const kept =
        // `ams:` is the editor's font size and line wrap.
        !/^ams[_:]/.test(key) ||
        key === STORAGE_KEYS.DEVICE_ID ||
        key === STORAGE_KEYS.THEME ||
        key.startsWith(`${OWNER_PREFIX}:`) ||
        (isSessionWorkKey(key) && (kind !== "signed-out" || !own.has(draftSessionId(key) ?? ""))) ||
        (kind === "expired" &&
          (SESSION_RECORD_KEYS.includes(key) || !PARTICIPANT_RECORD_KEYS.includes(key)));
      if (kept) continue;
      try {
        store.removeItem(key);
      } catch {
        // Keep clearing other keys if this one is blocked.
      }
    }
    // An owner entry goes with its session's last key.
    const keys = Object.keys(store);
    const working = new Set(keys.map(draftSessionId));
    for (const key of keys)
      if (key.startsWith(`${OWNER_PREFIX}:`) && !working.has(key.slice(OWNER_PREFIX.length + 1)))
        store.removeItem(key);
    // Marked only with a known owner: a second expired exit (Home's "Sign
    // in" after the room's 401) has no token to read and must not overwrite
    // the first exit's mark. (A mark cannot meet a known owner here: only
    // studentLogin sets a token, and it claims and removes the mark.)
    if (kind === "expired" && owner && SESSION_RECORD_KEYS.some((key) => store.getItem(key)))
      store.setItem(RESUME_OWNER_KEY, owner);
  } catch {
    // Storage may refuse even enumeration; the token is already gone.
  }
}
