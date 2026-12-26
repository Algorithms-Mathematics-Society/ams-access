/**
 * A candidate's drafts between this device and the server: may this device
 * write to the server, and which copy is the newer one.
 *
 * The server keeps one draft for each problem and forgets the one before it.
 * On a spare computer that draft is the only copy of the work, so a backup may
 * replace only what this device knows:
 *
 * - Nothing is sent until the server's list of drafts was read once. No answer
 *   is not an empty list.
 * - A copy the server shows that this device has never seen is set aside here
 *   before anything is sent over it. If it cannot be set aside, nothing is sent.
 *
 * The device copy itself, the records of what was sent and the copies set aside
 * are in `answer-buffer.ts`; the restore of a paper is in `draft-workspace.ts`.
 */
import {
  keep,
  noteConfirmed,
  noteSend,
  read,
  readRecords,
  recordedRevision,
  serverIsOurs,
  type BufferedAnswer,
  type KeyValueStore,
  type ServerDraft,
} from "./answer-buffer.ts";
import { draftBackup, restoreDraftWorkspace } from "./draft-workspace.ts";
import { isCompilationUnit, workspaceFingerprint } from "./source-workspace.ts";

type DraftQuestion = { id: string; multi_file_enabled?: boolean };

/** What the server holds, in the form `draftBackup` compares. */
export function serverFingerprint(question: DraftQuestion, draft: ServerDraft): string {
  if (!question.multi_file_enabled || !draft.source_files?.length || !draft.entrypoint)
    return `${draft.language}\n${draft.source}`;
  return workspaceFingerprint(draft.language, {
    source_files: draft.source_files,
    entrypoint: draft.entrypoint,
    compilation_units:
      draft.compilation_units ??
      draft.source_files.filter((file) => isCompilationUnit(file.path)).map((file) => file.path),
  });
}

/** What a copy on the server is to this device: one it knows, one that is now
 * set aside here, or one that could not be set aside and must stay there. */
export type ServerCopy = "known" | "set_aside" | "only_there";

export class DraftSync {
  /** The revision that the editor's code is stored at, by problem. */
  revisions: Record<string, number> = {};
  /** The copy the server is known to hold (see `serverFingerprint`), and the
   * highest revision it was seen at. */
  server: Record<string, string> = {};
  serverRevisions: Record<string, number> = {};
  /** The highest revision this room sent, by problem, answered or not. */
  private sent: Record<string, number> = {};
  /** The server's list of drafts was read. */
  listRead = false;
  /** The session or the contest takes no more drafts. */
  closed = false;
  /** Copies that exist only on the server, because this device has no room. */
  onlyThere: Record<string, ServerDraft> = {};

  /** Before a problem's restore: notes what the server holds, and gives what
   * `restorePaper` chooses between. */
  opening(
    store: KeyValueStore,
    sessionId: string,
    question: DraftQuestion,
    server: ServerDraft | null
  ) {
    const { id } = question;
    const buffered = read(store, sessionId, id);
    this.revisions[id] = Math.max(
      this.revisions[id] ?? 0,
      buffered?.revision ?? 0,
      server?.client_revision ?? 0,
      recordedRevision(readRecords(store, sessionId, id))
    );
    const fingerprint = server ? serverFingerprint(question, server) : undefined;
    if (server && fingerprint !== undefined) {
      this.server[id] = fingerprint;
      this.serverRevisions[id] = server.client_revision;
    }
    return { buffered, server, fingerprint };
  }

  /**
   * The server showed what it holds: in the answer to a backup, or in a list
   * that arrived after the room had opened. `here` is the fingerprint of the
   * code that this device has.
   */
  met(
    store: KeyValueStore,
    sessionId: string,
    question: DraftQuestion,
    mainName: string,
    draft: ServerDraft,
    here?: string | null
  ): ServerCopy {
    const { id } = question;
    const fingerprint = serverFingerprint(question, draft);
    const known =
      fingerprint === here ||
      serverIsOurs(readRecords(store, sessionId, id), draft.client_revision, fingerprint) === true;
    const work = known ? null : restoreDraftWorkspace(id, mainName, null, draft);
    const unseen = work?.files.some((file) => file.content.trim()) ? work : null;
    if (unseen) {
      const copy: BufferedAnswer = {
        language: unseen.language,
        files: unseen.files,
        activeFileId: unseen.activeFileId,
        ...(unseen.entrypoint ? { entrypoint: unseen.entrypoint } : {}),
        savedAtMs: Date.now(),
        revision: draft.client_revision,
      };
      if (!keep(store, sessionId, id, copy)) {
        this.onlyThere[id] = draft;
        return "only_there";
      }
    }
    delete this.onlyThere[id];
    this.revisions[id] = Math.max(this.revisions[id] ?? 0, draft.client_revision);
    this.serverRevisions[id] = Math.max(this.serverRevisions[id] ?? 0, draft.client_revision);
    this.server[id] = fingerprint;
    noteConfirmed(store, sessionId, id, { revision: draft.client_revision, fingerprint });
    return unseen ? "set_aside" : "known";
  }

  /**
   * The backup to send for a problem, or null: the server has it already, or
   * this device may not write. `skip` is a draft the server refused.
   *
   * B-13: the room takes the sent revision before the PUT goes out, so every
   * keystroke stored after this point carries at least the revision the server
   * may commit, whether the reply comes back, fails, or is lost. The server
   * takes any higher revision later. Unchanged code goes again at its earlier
   * send's revision.
   */
  next(
    store: KeyValueStore,
    sessionId: string,
    question: DraftQuestion,
    buffered: BufferedAnswer | null,
    skip?: string
  ) {
    const { id } = question;
    if (this.closed || !this.listRead || this.onlyThere[id]) return null;
    // Never a buffer older than a copy the server is known to hold: the highest
    // revision seen this session, or the confirmed record.
    const { confirmed } = readRecords(store, sessionId, id);
    const seen = Math.max(this.serverRevisions[id] ?? 0, confirmed?.revision ?? 0);
    if (buffered && buffered.revision < seen) return null;
    // A backup without an answer may have replaced the copy the server showed.
    const unanswered = (this.sent[id] ?? 0) > (this.serverRevisions[id] ?? 0);
    const held = unanswered ? undefined : this.server[id];
    const draft = draftBackup(buffered, held, question.multi_file_enabled === true);
    if (!draft || draft.fingerprint === skip) return null;
    const clientRevision = noteSend(store, sessionId, id, {
      revision: (this.revisions[id] ?? 0) + 1,
      fingerprint: draft.fingerprint,
    });
    this.revisions[id] = Math.max(this.revisions[id] ?? 0, clientRevision);
    this.sent[id] = Math.max(this.sent[id] ?? 0, clientRevision);
    return { ...draft, clientRevision };
  }
}

/**
 * The answer, or null when there is none within `ms`. Null is never an empty
 * answer: the caller decides what to do without one. `read` asks `wanted`
 * before it asks the server again.
 */
export async function answerWithin<T>(
  read: (wanted: () => boolean) => Promise<T>,
  ms: number
): Promise<T | null> {
  let wanted = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      read(() => wanted),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
      }),
    ]);
  } catch {
    return null;
  } finally {
    wanted = false;
    clearTimeout(timer);
  }
}

/** How long the room waits for the server's drafts before it opens without. */
export const DRAFT_LIST_WAIT_MS = 8_000;
/** The same with none of this session's code on this device: the server's copy
 * may be all there is. */
export const DRAFT_LIST_WAIT_SPARE_MS = 30_000;
/** How often a list that is still missing is asked for. */
export const MISSED_LIST_MS = 10_000;
