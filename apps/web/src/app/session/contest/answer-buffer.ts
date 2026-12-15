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

/** Whether a storage key holds a buffered answer. Sign-out uses this to
 * find work that may exist nowhere else before deleting it. */
export function isBufferKey(key: string): boolean {
  return key.startsWith(`${PREFIX}:`);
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
  let raw: string | null;
  try {
    raw = store.getItem(bufferKey(sessionId, questionId));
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

/**
 * The server copy this device's buffer builds on, at a revision: what this
 * device sent at that revision (recorded before the PUT goes out), or what it
 * restored from the server.
 *
 * The revision counter is per candidate, not per device, so two devices can
 * hold the same revision: device A's PUT at 5 fails while the candidate keeps
 * typing, and device B, which restored 4, backs up newer code at 5. At equal
 * revision the buffer may win only when the server holds this record's copy,
 * which makes the buffer this device's own copy plus later typing. See
 * `serverIsBase` and `chooseRestore`. Kept beside the buffer, not in it,
 * because the buffer is rewritten on every keystroke.
 */
export type DraftBase = { revision: number; fingerprint: string };

const BASE_PREFIX = "ams_contest_answer_base";

function baseKey(sessionId: string, questionId: string): string {
  return `${BASE_PREFIX}:${sessionId}:${questionId}`;
}

export function writeBase(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  base: DraftBase
): void {
  try {
    store.setItem(baseKey(sessionId, questionId), JSON.stringify(base));
  } catch {
    // Without it, a tie at this revision is decided as before: buffer first.
  }
}

export function readBase(
  store: KeyValueStore,
  sessionId: string,
  questionId: string
): DraftBase | null {
  try {
    const parsed = JSON.parse(store.getItem(baseKey(sessionId, questionId)) ?? "null");
    return parsed && Number.isSafeInteger(parsed.revision) && typeof parsed.fingerprint === "string"
      ? { revision: parsed.revision, fingerprint: parsed.fingerprint }
      : null;
  } catch {
    return null;
  }
}

/** Whether the server's copy is the one this device's buffer builds on; null
 * when this device has no record (a buffer written by an older version). */
export function serverIsBase(
  base: DraftBase | null,
  serverRevision: number,
  serverFingerprint: string
): boolean | null {
  if (!base) return null;
  return base.revision === serverRevision && base.fingerprint === serverFingerprint;
}

export function clear(store: KeyValueStore, sessionId: string, questionId: string): void {
  try {
    store.removeItem(baseKey(sessionId, questionId));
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

  if (buffered.revision > serverDraft.client_revision) return "buffer";
  if (buffered.revision < serverDraft.client_revision) return "server";

  // Same revision. Identical content is the common case — a clean save — and
  // must not announce a restore. Differing content at the same revision means
  // the write was in flight when the app died, so the buffer is the later of
  // the two, unless the server's copy is not the one this device's buffer
  // builds on (`serverIsOurs` false, see `DraftBase`): then another device
  // wrote it at the same revision, and the server copy wins. With no record
  // (null), the buffer wins, as before.
  const sameSource = serverDraft.source_files?.length
    ? JSON.stringify(buffered.files.map((file) => [file.name, file.content])) ===
        JSON.stringify(serverDraft.source_files.map((file) => [file.path, file.content])) &&
      buffered.entrypoint === serverDraft.entrypoint
    : activeContent(buffered) === serverDraft.source;
  if (sameSource && buffered.language === serverDraft.language) return "same";
  return serverIsOurs === false ? "server" : "buffer";
}
