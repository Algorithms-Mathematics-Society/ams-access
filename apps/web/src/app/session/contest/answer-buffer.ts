/**
 * The local copy of a candidate's work.
 *
 * There was already a `writeLocalAnswerBuffer` that wrote to localStorage on
 * every keystroke, and **nothing ever read it back**. Meanwhile the UI said
 * "your work is saved locally and will retry automatically" and, when a final
 * submit could not be confirmed, "your work is stored locally on this
 * device". Both were false: on restart the room restored from the *server*
 * draft only, so anything the network had not accepted was gone.
 *
 * This module is the read side, and the decision of which copy wins.
 *
 * The store is injected rather than reaching for `localStorage` so the
 * decision logic is testable, following `violation-queue-core.ts`.
 */

export type KeyValueStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

/** An editor tab. Mirrors the room's own file shape. */
export type BufferedFile = { id: string; name: string; content: string };

export type BufferedAnswer = {
  language: string;
  files: BufferedFile[];
  activeFileId: string;
  /** Exact C++ entrypoint saved with the whole source set. */
  entrypoint?: string;
  savedAtMs: number;
  /** The draft revision this buffer was written *against*. Compared with the
   * server's to decide which is newer — see `chooseRestore`. */
  revision: number;
};

/** What the server holds for this problem, as far as we know. */
export type ServerDraft = {
  source: string;
  source_files?: { path: string; content: string }[] | null;
  entrypoint?: string | null;
  compilation_units?: string[] | null;
  language: string;
  client_revision: number;
};

export type RestoreChoice = "buffer" | "server" | "same" | "none";

const PREFIX = "ams_contest_answer_buffer";

export function bufferKey(sessionId: string, questionId: string): string {
  return `${PREFIX}:${sessionId}:${questionId}`;
}

const RECORDS_PREFIX = "ams_contest_answer_records";
const KEPT_PREFIX = "ams_contest_answer_kept";

/** Whether a storage key holds work that may exist only on this device: a
 * buffered answer, or one kept aside when a newer server copy was opened (see
 * `keep`). Sign-out uses this to find such work before deleting it. */
export function isBufferKey(key: string): boolean {
  return key.startsWith(`${PREFIX}:`) || key.startsWith(`${KEPT_PREFIX}:`);
}

/** Any key of the draft family: work (`isBufferKey`) and the records that
 * decide a restore (`readRecords`). They are kept or removed together. */
export function isDraftKey(key: string): boolean {
  return isBufferKey(key) || key.startsWith(`${RECORDS_PREFIX}:`);
}

export function write(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  answer: BufferedAnswer
): boolean {
  try {
    store.setItem(bufferKey(sessionId, questionId), JSON.stringify(answer));
    return true;
  } catch {
    // A full or unavailable store must never interrupt typing, but this is
    // the only copy of the draft, so the caller must be told it failed.
    return false;
  }
}

export function read(
  store: KeyValueStore,
  sessionId: string,
  questionId: string
): BufferedAnswer | null {
  return readAt(store, bufferKey(sessionId, questionId));
}

function readAt(store: KeyValueStore, key: string): BufferedAnswer | null {
  let raw: string | null;
  try {
    raw = store.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<BufferedAnswer>;
    if (
      !Array.isArray(parsed.files) ||
      parsed.files.length === 0 ||
      typeof parsed.language !== "string"
    )
      return null;
    if (
      parsed.files.some(
        (file) =>
          !file ||
          typeof file.id !== "string" ||
          typeof file.name !== "string" ||
          typeof file.content !== "string"
      )
    )
      return null;
    if (new Set(parsed.files.map((file) => file.id)).size !== parsed.files.length) return null;
    return {
      language: parsed.language,
      files: parsed.files as BufferedFile[],
      activeFileId: parsed.files.some((file) => file.id === parsed.activeFileId)
        ? parsed.activeFileId!
        : parsed.files[0].id,
      ...(typeof parsed.entrypoint === "string" ? { entrypoint: parsed.entrypoint } : {}),
      savedAtMs:
        typeof parsed.savedAtMs === "number" && Number.isFinite(parsed.savedAtMs)
          ? parsed.savedAtMs
          : 0,
      revision:
        typeof parsed.revision === "number" &&
        Number.isSafeInteger(parsed.revision) &&
        parsed.revision >= 0
          ? parsed.revision
          : 0,
    };
  } catch {
    // Truncated or hand-edited. Treated as absent rather than thrown: a
    // corrupt buffer must not stop the room from loading.
    return null;
  }
}

/** A copy of a draft as the server holds it, or may hold it. */
export type DraftCopy = { revision: number; fingerprint: string };

/**
 * What this device knows about the server's copy of a draft, kept beside the
 * buffer (which is rewritten on every keystroke, so cannot carry it):
 *
 * - `confirmed`: the last copy the server is known to hold: the one opened on
 *   restore, or the one a backup reply returned.
 * - `sent`: the copies backup PUTs sent since then without a reply, one per
 *   revision (the latest few). Each may have landed (a lost reply) or not.
 *
 * The revision counter is per candidate, not per device, so two devices can
 * hold the same revision, and a buffer above the server's revision proves
 * only that this device tried to send. See `serverIsOurs`.
 */
export type DraftRecords = { confirmed?: DraftCopy; sent?: DraftCopy[] };

/** How many unanswered sends are remembered. */
const SENT_KEPT = 8;

function recordsKey(sessionId: string, questionId: string): string {
  return `${RECORDS_PREFIX}:${sessionId}:${questionId}`;
}

function copyOf(value: unknown): DraftCopy | undefined {
  const copy = value as Partial<DraftCopy> | null;
  return copy && Number.isSafeInteger(copy.revision) && typeof copy.fingerprint === "string"
    ? { revision: copy.revision as number, fingerprint: copy.fingerprint }
    : undefined;
}

export function readRecords(
  store: KeyValueStore,
  sessionId: string,
  questionId: string
): DraftRecords {
  try {
    const parsed = JSON.parse(store.getItem(recordsKey(sessionId, questionId)) ?? "null");
    const confirmed = copyOf(parsed?.confirmed);
    // `inFlight` was this record's single unanswered send before `sent`.
    const sent = (Array.isArray(parsed?.sent) ? parsed.sent : [parsed?.inFlight])
      .map(copyOf)
      .filter((copy: DraftCopy | undefined): copy is DraftCopy => copy !== undefined);
    return { ...(confirmed ? { confirmed } : {}), ...(sent.length ? { sent } : {}) };
  } catch {
    return {};
  }
}

function writeRecords(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  records: DraftRecords
): void {
  try {
    store.setItem(recordsKey(sessionId, questionId), JSON.stringify(records));
  } catch {
    // Without records a tie is decided as before: buffer first.
  }
}

/** Before a backup PUT: the copy now sent, beside the earlier unanswered ones. */
export function noteSend(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  copy: DraftCopy
): void {
  const records = readRecords(store, sessionId, questionId);
  const sent = (records.sent ?? []).filter((earlier) => earlier.revision !== copy.revision);
  writeRecords(store, sessionId, questionId, {
    ...records,
    sent: [...sent, copy].slice(-SENT_KEPT),
  });
}

/** The server is known to hold `copy` (a restore, a backup reply). */
export function noteConfirmed(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  copy: DraftCopy
): void {
  writeRecords(store, sessionId, questionId, { confirmed: copy });
}

/**
 * Whether the server's copy is one this device knows: the copy it last knew
 * the server to hold, or one it sent.
 *
 * True: the buffer is that copy plus later typing, so it is the newer one.
 * False: the server holds a copy this device does not know at a revision it
 * has a record for, or above every revision it knows: another device wrote it,
 * and it is newer than anything this device can show was accepted. Null: the
 * records say nothing about it (none at all, an older version; or only sends
 * above the server's revision, which never landed), and the old rule holds.
 */
export function serverIsOurs(
  records: DraftRecords,
  serverRevision: number,
  serverFingerprint: string
): boolean | null {
  const copies = [...(records.confirmed ? [records.confirmed] : []), ...(records.sent ?? [])];
  if (copies.length === 0) return null;
  if (
    copies.some(
      (copy) => copy.revision === serverRevision && copy.fingerprint === serverFingerprint
    )
  )
    return true;
  if (
    copies.some((copy) => copy.revision >= serverRevision) &&
    !copies.some((copy) => copy.revision === serverRevision)
  )
    return null;
  return false;
}

function keptKey(sessionId: string, questionId: string): string {
  return `${KEPT_PREFIX}:${sessionId}:${questionId}`;
}

/** Keep a buffer the restore did not open (a newer server copy won), so the
 * candidate can bring it back; the buffer itself is rewritten by the next
 * keystroke. */
export function keep(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  answer: BufferedAnswer,
  /** It replaces different code kept by an earlier restore (only one copy is
   * kept: the newest); the notice says so. */
  replacedEarlier = false
): boolean {
  try {
    store.setItem(
      keptKey(sessionId, questionId),
      JSON.stringify(replacedEarlier ? { ...answer, replacedEarlier } : answer)
    );
    return true;
  } catch {
    return false;
  }
}

export type KeptAnswer = BufferedAnswer & { replacedEarlier?: true };

export function readKept(
  store: KeyValueStore,
  sessionId: string,
  questionId: string
): KeptAnswer | null {
  const kept = readAt(store, keptKey(sessionId, questionId));
  if (!kept) return null;
  try {
    const raw = JSON.parse(store.getItem(keptKey(sessionId, questionId)) ?? "null");
    return raw?.replacedEarlier === true ? { ...kept, replacedEarlier: true } : kept;
  } catch {
    return kept;
  }
}

export function clearKept(store: KeyValueStore, sessionId: string, questionId: string): void {
  try {
    store.removeItem(keptKey(sessionId, questionId));
  } catch {
    // A kept copy that cannot be removed is shown again; nothing is lost.
  }
}

export function clear(store: KeyValueStore, sessionId: string, questionId: string): void {
  try {
    store.removeItem(recordsKey(sessionId, questionId));
    store.removeItem(keptKey(sessionId, questionId));
    store.removeItem(bufferKey(sessionId, questionId));
  } catch {
    // Nothing to do; a stale buffer loses to the server on revision anyway.
  }
}

/** The content of the tab the candidate was last editing. */
export function activeContent(answer: BufferedAnswer): string {
  const active = answer.files.find((file) => file.id === answer.activeFileId);
  return (active ?? answer.files[0])?.content ?? "";
}

/**
 * Which copy to open the editor with.
 *
 * Revision-ordered, not time-ordered. The buffer records the revision it was
 * written against, so a buffer ahead of the server is work the server never
 * accepted — exactly what is lost when the network drops — and a buffer
 * behind it is stale, which happens when the candidate worked on another
 * machine or the same draft was saved from elsewhere.
 *
 * Wall-clock times are not used to break the tie: the buffer's timestamp
 * comes from a clock the candidate controls, and preferring it would let a
 * backdated buffer overwrite accepted work.
 */
export function chooseRestore(
  buffered: BufferedAnswer | null,
  serverDraft: ServerDraft | null,
  serverIsOurs: boolean | null = null
): RestoreChoice {
  if (!buffered) return serverDraft ? "server" : "none";
  if (!serverDraft) return "buffer";

  // A buffer ahead of the server proves only that this device tried to send:
  // when the server holds a copy this device does not know, it is newer.
  if (buffered.revision > serverDraft.client_revision)
    return serverIsOurs === false ? "server" : "buffer";
  if (buffered.revision < serverDraft.client_revision) return "server";

  // Same revision. Identical content is the common case — a clean save — and
  // must not announce a restore. Differing content at the same revision means
  // the write was in flight when the app died, so the buffer is the later of
  // the two, unless the server's copy is not this device's own
  // (`serverIsOurs` false): then another device wrote it at the same
  // revision, and the server copy wins. With nothing known (null), the buffer
  // wins, as before.
  if (sameContent(buffered, serverDraft)) return "same";
  return serverIsOurs === false ? "server" : "buffer";
}

/** Whether a buffer holds exactly the server's copy. */
export function sameContent(buffered: BufferedAnswer, serverDraft: ServerDraft): boolean {
  const sameSource = serverDraft.source_files?.length
    ? JSON.stringify(buffered.files.map((file) => [file.name, file.content])) ===
        JSON.stringify(serverDraft.source_files.map((file) => [file.path, file.content])) &&
      buffered.entrypoint === serverDraft.entrypoint
    : activeContent(buffered) === serverDraft.source;
  return sameSource && buffered.language === serverDraft.language;
}
