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

import {
  BUFFER_PREFIX,
  KEPT_PREFIX,
  RECORDS_PREFIX,
  isBufferKey,
  isDraftKey,
} from "./draft-keys.ts";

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
   * server's to decide which is newer, see `chooseRestore`. */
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

const PREFIX = BUFFER_PREFIX;

export function bufferKey(sessionId: string, questionId: string): string {
  return `${PREFIX}:${sessionId}:${questionId}`;
}

export { isBufferKey, isDraftKey };

type DraftOnScreen = {
  sessionId: string | null;
  questionId: string;
  fileId: string;
  language: string;
  entrypoint?: string;
  files: BufferedFile[];
};

/** Whether two drafts would be stored as the same text under the same key. */
export function sameDraft(a: DraftOnScreen | null, b: DraftOnScreen | null): boolean {
  return Boolean(
    a &&
    b &&
    a.sessionId === b.sessionId &&
    a.questionId === b.questionId &&
    a.fileId === b.fileId &&
    a.language === b.language &&
    a.entrypoint === b.entrypoint &&
    a.files.length === b.files.length &&
    a.files.every((file, index) => {
      const other = b.files[index];
      return file.id === other.id && file.name === other.name && file.content === other.content;
    })
  );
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
    return answerFrom(JSON.parse(raw));
  } catch {
    // Truncated or hand-edited: treated as absent.
    return null;
  }
}

function answerFrom(value: unknown): BufferedAnswer | null {
  try {
    const parsed = (value ?? {}) as Partial<BufferedAnswer>;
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

/** How many unanswered sends are remembered (each record is about 50 bytes,
 * so 64 take about 3 KB). */
const SENT_KEPT = 64;

export function recordsKey(sessionId: string, questionId: string): string {
  return `${RECORDS_PREFIX}:${sessionId}:${questionId}`;
}

/**
 * A fingerprint as the records keep it: a 53-bit hash and the length, not the
 * code itself, so the records stay small (they were the first key to fail
 * under storage pressure, holding the code up to nine times). Records written
 * before kept the full fingerprint, which never starts with "#"; it is hashed
 * when read, so a sitting that spans the upgrade still matches.
 */
export function recordFingerprint(fingerprint: string): string {
  if (fingerprint.startsWith("#")) return fingerprint;
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < fingerprint.length; i++) {
    const code = fingerprint.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hash = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return `#${hash.toString(36)}.${fingerprint.length.toString(36)}`;
}

function copyOf(value: unknown): DraftCopy | undefined {
  const copy = value as Partial<DraftCopy> | null;
  return copy && Number.isSafeInteger(copy.revision) && typeof copy.fingerprint === "string"
    ? { revision: copy.revision as number, fingerprint: recordFingerprint(copy.fingerprint) }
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
    // Without records the server's copy opens over different code and the
    // buffer is offered back (see `chooseRestore`): nothing is lost.
  }
}

/**
 * Before a backup PUT: records the copy now sent, beside the earlier
 * unanswered ones, and returns the revision to send it at. The same code as
 * the latest unanswered send goes again at that send's revision, with no new
 * record: the server takes it if the earlier send never landed, and answers
 * with that same copy if it did (a revision at or below the stored one
 * returns the stored copy). A new revision per tick would use up the records
 * of an idle device that is offline, and its own landed copy would turn
 * unknown.
 */
export function noteSend(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  copy: DraftCopy
): number {
  const records = readRecords(store, sessionId, questionId);
  const fingerprint = recordFingerprint(copy.fingerprint);
  const latest = records.sent?.at(-1);
  if (latest?.fingerprint === fingerprint) return latest.revision;
  const sent = (records.sent ?? []).filter((earlier) => earlier.revision !== copy.revision);
  writeRecords(store, sessionId, questionId, {
    ...records,
    sent: [...sent, { revision: copy.revision, fingerprint }].slice(-SENT_KEPT),
  });
  return copy.revision;
}

/**
 * The highest revision this device's records know of: the confirmed copy and
 * every send. The room's revision after a restore starts at least here, so
 * typing is never stored or sent at a revision a send already used: below a
 * copy the server holds, or at one a late request could still take.
 */
export function recordedRevision(records: DraftRecords): number {
  return Math.max(
    records.confirmed?.revision ?? 0,
    ...(records.sent ?? []).map((copy) => copy.revision)
  );
}

/** The server is known to hold `copy` (a restore, a backup reply). */
export function noteConfirmed(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  copy: DraftCopy
): void {
  writeRecords(store, sessionId, questionId, {
    confirmed: { revision: copy.revision, fingerprint: recordFingerprint(copy.fingerprint) },
  });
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
 * above the server's revision: one dropped past `SENT_KEPT`, or never sent by
 * this device): see `chooseRestore`.
 */
export function serverIsOurs(
  records: DraftRecords,
  serverRevision: number,
  serverFingerprint: string
): boolean | null {
  const copies = [...(records.confirmed ? [records.confirmed] : []), ...(records.sent ?? [])];
  if (copies.length === 0) return null;
  const server = recordFingerprint(serverFingerprint);
  if (
    copies.some(
      (copy) => copy.revision === serverRevision && recordFingerprint(copy.fingerprint) === server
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

export function keptKey(sessionId: string, questionId: string): string {
  return `${KEPT_PREFIX}:${sessionId}:${questionId}`;
}

/** How many kept copies a problem holds. */
export const KEPT_CAP = 3;

type KeptList = { copies: BufferedAnswer[]; droppedOldest?: true };

/** The newest kept copy, with how many older ones are kept beside it and
 * whether the oldest was dropped to stay within `KEPT_CAP`. `inMemory`: it
 * could not be stored (see `restoreProblem`), it exists only in this window. */
export type KeptAnswer = BufferedAnswer & { more?: number; droppedOldest?: true; inMemory?: true };

export function sameAnswer(a: BufferedAnswer, b: BufferedAnswer): boolean {
  const files = (answer: BufferedAnswer) =>
    JSON.stringify(answer.files.map((file) => [file.name, file.content]));
  return a.language === b.language && a.entrypoint === b.entrypoint && files(a) === files(b);
}

function readKeptList(store: KeyValueStore, sessionId: string, questionId: string): KeptList {
  try {
    const raw = JSON.parse(store.getItem(keptKey(sessionId, questionId)) ?? "null");
    // A single kept copy is how this was stored before the list.
    const values: unknown[] = Array.isArray(raw?.copies) ? raw.copies : raw ? [raw] : [];
    const copies = values.map(answerFrom).filter((copy): copy is BufferedAnswer => copy !== null);
    return { copies, ...(raw?.droppedOldest === true ? { droppedOldest: true as const } : {}) };
  } catch {
    return { copies: [] };
  }
}

function writeKeptList(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  list: KeptList
): boolean {
  try {
    if (list.copies.length === 0) store.removeItem(keptKey(sessionId, questionId));
    else store.setItem(keptKey(sessionId, questionId), JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

/**
 * Keep code the editor does not show (a restore opened a newer server copy, or
 * Restore swapped it out), newest first, so the candidate can bring it back.
 * Nothing kept is overwritten: identical code is not kept twice (it moves to
 * the front, as the latest kept), and past `KEPT_CAP` the oldest copy is
 * dropped and that is recorded for the notice until the list next changes.
 * `mayDrop` false: a full list is left as it is and false returned (Restore
 * never drops a stored copy).
 */
export function keep(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  answer: BufferedAnswer,
  mayDrop = true
): boolean {
  const list = readKeptList(store, sessionId, questionId);
  const copies = [answer, ...list.copies.filter((copy) => !sameAnswer(copy, answer))];
  const dropped = copies.length > KEPT_CAP;
  if (dropped && !mayDrop) return false;
  return writeKeptList(store, sessionId, questionId, {
    copies: copies.slice(0, KEPT_CAP),
    ...(dropped ? { droppedOldest: true as const } : {}),
  });
}

/** Whether keeping `answer` would drop the oldest stored copy. */
export function keepWouldDrop(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  answer: BufferedAnswer
): boolean {
  const list = readKeptList(store, sessionId, questionId);
  return list.copies.filter((copy) => !sameAnswer(copy, answer)).length >= KEPT_CAP;
}

export function readKept(
  store: KeyValueStore,
  sessionId: string,
  questionId: string
): KeptAnswer | null {
  const list = readKeptList(store, sessionId, questionId);
  const [newest, ...older] = list.copies;
  if (!newest) return null;
  return {
    ...newest,
    ...(older.length ? { more: older.length } : {}),
    ...(list.droppedOldest ? { droppedOldest: true as const } : {}),
  };
}

/** Dismiss: discards the newest kept copy only; an older one is offered next. */
export function dropNewestKept(
  store: KeyValueStore,
  sessionId: string,
  questionId: string
): boolean {
  const list = readKeptList(store, sessionId, questionId);
  return writeKeptList(store, sessionId, questionId, { copies: list.copies.slice(1) });
}

/**
 * Restore swaps the newest kept copy with the code in the editor, so it is
 * always undoable: first the editor's code is kept (if not kept already), then
 * the restored code is written to the buffer (`writeBuffer`), and only then is
 * the restored copy taken off the list. If a step fails nothing is lost: the
 * restored copy stays kept, and the editor's code is in the buffer or kept.
 */
export function swapKept(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  current: BufferedAnswer,
  writeBuffer: (restored: BufferedAnswer) => boolean
): BufferedAnswer | null {
  const restored = readKeptList(store, sessionId, questionId).copies[0];
  if (!restored) return null;
  if (!sameAnswer(current, restored)) {
    const list = readKeptList(store, sessionId, questionId);
    const copies = list.copies.some((copy) => sameAnswer(copy, current))
      ? list.copies
      : [list.copies[0], current, ...list.copies.slice(1)];
    if (!writeKeptList(store, sessionId, questionId, { ...list, copies })) return null;
  }
  if (!writeBuffer(restored)) return null;
  const list = readKeptList(store, sessionId, questionId);
  const rest = list.copies.filter((copy) => !sameAnswer(copy, restored));
  // The editor's code first: it is what Restore would bring back.
  writeKeptList(store, sessionId, questionId, {
    copies: [
      ...rest.filter((copy) => sameAnswer(copy, current)),
      ...rest.filter((copy) => !sameAnswer(copy, current)),
    ],
  });
  return restored;
}

/** Removes every kept copy of a problem (cleanup of a whole session). */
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
 * accepted, exactly what is lost when the network drops, and a buffer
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

  if (buffered.revision < serverDraft.client_revision) return "server";
  const same = sameContent(buffered, serverDraft);

  // Same revision. Identical content is the common case, a clean save, and
  // must not announce a restore.
  if (buffered.revision === serverDraft.client_revision && same) return "same";

  // A buffer ahead of the server, or differing at its revision, wins when the
  // server holds a copy this device knows (`serverIsOurs` true): the buffer is
  // that copy plus later typing, which covers every send that never landed. A
  // copy it does not know (false) came from another device and is newer.
  if (serverIsOurs !== null) return serverIsOurs ? "buffer" : "server";
  // Nothing known (null): no records (an older version, writes that failed),
  // or the server's revision is one this device has no record of (a send
  // record dropped past `SENT_KEPT`, a confirmed record that failed to write).
  // Either copy may be the newer, so different code opens the server's copy
  // and the caller keeps the device's code aside and offers it back: the
  // newest code is never hidden without a notice, and the next backup never
  // replaces a newer copy with older code. Identical code is the same copy:
  // nothing to announce, and the server's copy is recorded as confirmed.
  return same ? "same" : "server";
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
