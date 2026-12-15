import { STORAGE_KEYS } from "../constants/storage-keys.ts";
import {
  PARTICIPANT_RECORD_KEYS,
  RESUME_OWNER_KEY,
  SESSION_RECORD_KEYS,
  currentParticipantUid,
  logout,
} from "./proctor-api.ts";

/** The answer buffer's key prefix (answer-buffer.ts `bufferKey`), kept here
 * so the launch screen does not load the whole buffer module for it. */
export const BUFFER_KEY_PREFIX = "ams_contest_answer_buffer:";

function deviceStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null; // A locked-down profile: the token is still dropped.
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
 *   before discarding drafts).
 * - `replaced`: someone else signs them out at the launch gate. Their unsent
 *   drafts stay: the person at the keyboard cannot answer for them.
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
  const owner = currentParticipantUid();
  logout();
  clearCache();
  if (!store) return;
  try {
    for (const key of Object.keys(store)) {
      const kept =
        !key.startsWith("ams_") ||
        key === STORAGE_KEYS.DEVICE_ID ||
        key === STORAGE_KEYS.THEME ||
        (kind !== "signed-out" && key.startsWith(BUFFER_KEY_PREFIX)) ||
        (kind === "expired" &&
          (SESSION_RECORD_KEYS.includes(key) || !PARTICIPANT_RECORD_KEYS.includes(key)));
      if (kept) continue;
      try {
        store.removeItem(key);
      } catch {
        // Keep clearing other keys if this one is blocked.
      }
    }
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
