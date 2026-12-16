/**
 * The storage keys of a candidate's drafts on this device, and which of them
 * are work. Separate from `answer-buffer.ts` so the launch screen and Home,
 * which only need to recognise these keys, do not ship the restore logic.
 */
export const BUFFER_PREFIX = "ams_contest_answer_buffer";
export const RECORDS_PREFIX = "ams_contest_answer_records";
export const KEPT_PREFIX = "ams_contest_answer_kept";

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
