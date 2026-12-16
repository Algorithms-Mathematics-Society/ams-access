/**
 * The storage keys of a candidate's drafts on this device, and which of them
 * are work. Separate from `answer-buffer.ts` so the launch screen and Home,
 * which only need to recognise these keys, do not ship the restore logic.
 */
export const BUFFER_PREFIX = "ams_contest_answer_buffer";
export const RECORDS_PREFIX = "ams_contest_answer_records";
export const KEPT_PREFIX = "ams_contest_answer_kept";
/** A Submit whose outcome is unknown: its request and idempotency key. */
export const PENDING_PREFIX = "ams_pending_submission";
/** Whose a session is on this device: `prefix:session` holds a participant id. */
export const OWNER_PREFIX = "ams_session_owner";

/** Whether a storage key holds work that may exist only on this device: a
 * buffered answer, or one kept aside when a newer server copy was opened.
 * Sign-out uses this to find such work before deleting it. */
export function isBufferKey(key: string): boolean {
  return key.startsWith(`${BUFFER_PREFIX}:`) || key.startsWith(`${KEPT_PREFIX}:`);
}

/** Any key of the draft family: work (`isBufferKey`) and the records that
 * decide a restore. They are kept or removed together. */
export function isDraftKey(key: string): boolean {
  return isBufferKey(key) || key.startsWith(`${RECORDS_PREFIX}:`);
}

/** A key holding a candidate's code for one session: the draft family and
 * the retry key of an uncertain Submit. Exits keep and remove them alike. */
export function isSessionWorkKey(key: string): boolean {
  return isDraftKey(key) || key.startsWith(`${PENDING_PREFIX}:`);
}

/** The session a session-work key belongs to (keys are
 * `prefix:session:problem`), or null for any other key. */
export function draftSessionId(key: string): string | null {
  for (const prefix of [BUFFER_PREFIX, KEPT_PREFIX, RECORDS_PREFIX, PENDING_PREFIX]) {
    if (!key.startsWith(`${prefix}:`)) continue;
    const rest = key.slice(prefix.length + 1);
    const end = rest.indexOf(":");
    return end > 0 ? rest.slice(0, end) : null;
  }
  return null;
}
