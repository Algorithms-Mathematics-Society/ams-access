/**
 * Which copies of a candidate's code may leave this device once a session is
 * over, so that Home asks about unsent work only when there is some.
 */
import {
  activeContent,
  bufferKey,
  clear,
  keptKey,
  read,
  readRecords,
  recordFingerprint,
  type BufferedAnswer,
  type KeyValueStore,
} from "./answer-buffer.ts";
import { defaultStarterFor } from "./components/language.ts";
import { PENDING_PREFIX } from "./draft-keys.ts";
import { bufferFingerprint } from "./draft-workspace.ts";
import { isCompilationUnit } from "./source-workspace.ts";

/** The part of a problem that decides what its editor opens with. */
export type StarterQuestion = {
  id: string;
  starter_code?: string | null;
  starter_filename?: string | null;
  multi_file_enabled?: boolean;
  starter_files?: { path: string; content: string }[];
  entrypoint?: string;
};

/** One language for each template and each set of indentation rules. */
const STARTER_LANGUAGES = ["C++23", "C", "Java21", "Python3"];

/** Every text a problem of one file can open with, before anybody types. `format`
 * indents a starter as the room does before showing it. */
export function starterTexts(
  question: StarterQuestion,
  format: (source: string, language: string) => string
): Set<string> {
  // A language change keeps a custom starter and swaps a built-in template, so
  // the language alone never makes the copy the candidate's work.
  return new Set(
    STARTER_LANGUAGES.flatMap((language) => [
      defaultStarterFor(language),
      format(question.starter_code ?? defaultStarterFor(language), language),
    ])
  );
}

/**
 * Whether a device copy is certainly still the starter code.
 *
 * Opening a problem stores what the editor shows, so a problem that was only
 * looked at leaves a copy of its starter on the device. That copy is nobody's
 * work, but only an exact match says so: one character more, a file added,
 * another entrypoint, or a starter the organiser has changed since, and the
 * copy counts as work.
 */
export function isStarterCopy(
  question: StarterQuestion,
  buffered: BufferedAnswer,
  format: (source: string, language: string) => string
): boolean {
  const isStarterText = (content: string) => starterTexts(question, format).has(content);

  if (!question.multi_file_enabled) {
    const [file, ...others] = buffered.files;
    return others.length === 0 && file?.id === `${question.id}:main` && isStarterText(file.content);
  }

  const files = question.starter_files ?? [];
  const entrypoint =
    question.entrypoint ??
    files.find((file) => isCompilationUnit(file.path))?.path ??
    question.starter_filename ??
    "main.cpp";
  if (buffered.entrypoint !== entrypoint) return false;
  if (files.length === 0) {
    const [file, ...others] = buffered.files;
    return (
      others.length === 0 &&
      file?.name === (question.entrypoint ?? question.starter_filename ?? "main.cpp") &&
      isStarterText(file.content)
    );
  }
  return (
    buffered.files.length === files.length &&
    files.every(
      (file, index) =>
        buffered.files[index].name === file.path && buffered.files[index].content === file.content
    )
  );
}

/** Whether something is stored under `key` (or storage will not say). A stored
 * entry that cannot be read is still somebody's, and is never cleaned up. */
function isStored(store: KeyValueStore, key: string): boolean {
  try {
    return store.getItem(key) !== null;
  } catch {
    return true;
  }
}

/** Whether a Submit whose outcome is unknown holds code that `buffered` does
 * not: that code may exist nowhere else. */
function hasOtherPendingCode(
  store: KeyValueStore,
  sessionId: string,
  questionId: string,
  buffered: BufferedAnswer
): boolean {
  try {
    const pending = JSON.parse(
      store.getItem(`${PENDING_PREFIX}:${sessionId}:${questionId}`) ?? "null"
    );
    if (pending === null || pending.acknowledged === true) return false;
    const files = Array.isArray(pending.sourceFiles)
      ? pending.sourceFiles.map((file: { path: string; content: string }) => [
          file.path,
          file.content,
        ])
      : null;
    return files
      ? JSON.stringify(files) !==
          JSON.stringify(buffered.files.map((file) => [file.name, file.content]))
      : pending.source !== activeContent(buffered);
  } catch {
    return true;
  }
}

/**
 * Whether the server's copy is all of this code. A draft goes out as the whole
 * workspace only for a multi-file problem with an entrypoint, and otherwise as
 * the active tab alone (see `draftPayload`).
 */
function serverHoldsAll(
  buffered: BufferedAnswer,
  multiFile: boolean,
  serverHolds: string | undefined
): boolean {
  const fingerprint = bufferFingerprint(buffered, multiFile);
  return (
    fingerprint !== null &&
    fingerprint === serverHolds &&
    (buffered.files.length === 1 || (multiFile && Boolean(buffered.entrypoint)))
  );
}

/**
 * After the session is over: removes the draft keys (buffer, records, kept
 * copy) of every problem that has no work left only on this device. That is a
 * buffer the server already holds (`serverHolds`: see `knownOnServer`), or one that is certainly still the starter (`isStarter`).
 * Nothing in doubt is cleared: a buffer that differs from the server's copy or
 * is not a valid workspace, tabs the server never receives, an entry that
 * cannot be read, code kept aside, a send or Submit of other code without an
 * answer, and a problem in `held` all stay, and Home asks before deleting
 * them. Without this, buffers were never cleared and Home asked on every
 * sign-out once any contest had been taken.
 *
 * Returns the problems cleared, and which of them had work the server holds.
 */
export function clearSettledDrafts<Q extends { id: string; multi_file_enabled?: boolean }>(
  store: KeyValueStore,
  sessionId: string,
  questions: readonly Q[],
  serverHolds: Readonly<Record<string, string>>,
  held: ReadonlySet<string>,
  isStarter: (question: Q, buffered: BufferedAnswer) => boolean = () => false
): { cleared: string[]; onServer: string[] } {
  const cleared: string[] = [];
  const onServer: string[] = [];
  for (const question of questions) {
    if (held.has(question.id) || isStored(store, keptKey(sessionId, question.id))) continue;
    const sent = readRecords(store, sessionId, question.id).sent ?? [];
    const buffered = read(store, sessionId, question.id);
    if (buffered) {
      const multiFile = question.multi_file_enabled === true;
      const fingerprint = bufferFingerprint(buffered, multiFile);
      if (fingerprint === null) continue;
      // A backup still in flight may yet land: not settled, unless what it
      // carries is this very starter.
      const starter =
        isStarter(question, buffered) &&
        sent.every((copy) => copy.fingerprint === recordFingerprint(fingerprint));
      if (
        !starter &&
        (sent.length > 0 || !serverHoldsAll(buffered, multiFile, serverHolds[question.id]))
      )
        continue;
      if (hasOtherPendingCode(store, sessionId, question.id, buffered)) continue;
      if (!starter) onServer.push(question.id);
    } else if (sent.length || isStored(store, bufferKey(sessionId, question.id))) continue;
    clear(store, sessionId, question.id);
    cleared.push(question.id);
  }
  return { cleared, onServer };
}

/**
 * The drafts the server is known to hold once the session is over, however it
 * ended: a closed session takes no more drafts, so its last reply stands. Not
 * a problem with a send after that reply (its record may not have fitted into
 * the storage), and nothing at all when the session went on elsewhere since
 * this device last heard from it (`resume_count` moved, or was not told).
 */
export function knownOnServer(
  serverHolds: Readonly<Record<string, string>>,
  sentRevisions: Readonly<Record<string, number>>,
  serverRevisions: Readonly<Record<string, number>>,
  resumeCount: number | undefined,
  finishedResumeCount: number | undefined
): Record<string, string> {
  if (finishedResumeCount === undefined || finishedResumeCount !== resumeCount) return {};
  return Object.fromEntries(
    Object.entries(serverHolds).filter(
      ([id]) => (sentRevisions[id] ?? 0) <= (serverRevisions[id] ?? 0)
    )
  );
}

/** Where the drafts of a finished session are, by problem. */
export type FinalDrafts = {
  /** The server confirmed exactly this code. */
  onServer: string[];
  /** Work, or an unreadable entry, stays on this device. */
  onDevice: string[];
  /** The latest code is in this window only. */
  unsaved: string[];
};

/** `unsaved` are the problems whose latest code this device could not store;
 * `screen` is what the editor holds for them. */
export function finalDrafts<Q extends { id: string; multi_file_enabled?: boolean }>(
  store: KeyValueStore,
  sessionId: string,
  questions: readonly Q[],
  serverHolds: Readonly<Record<string, string>>,
  clearedOnServer: readonly string[],
  unsaved: readonly string[],
  held: ReadonlySet<string>,
  screen: (questionId: string) => BufferedAnswer | null
): FinalDrafts {
  const result: FinalDrafts = { onServer: [], onDevice: [], unsaved: [] };
  for (const question of questions) {
    const { id } = question;
    if (unsaved.includes(id)) {
      const draft = held.has(id) ? null : screen(id);
      if (draft && serverHoldsAll(draft, question.multi_file_enabled === true, serverHolds[id]))
        result.onServer.push(id);
      else result.unsaved.push(id);
    } else if (clearedOnServer.includes(id)) result.onServer.push(id);
    else if (isStored(store, bufferKey(sessionId, id)) || isStored(store, keptKey(sessionId, id)))
      result.onDevice.push(id);
  }
  return result;
}

/** The receipt's sentence about drafts. The unsaved ones have the receipt's
 * warning instead. */
export function finalDraftText({ onServer, onDevice, unsaved }: FinalDrafts): string | null {
  const problems = (ids: string[]) =>
    `${ids.length === 1 ? "problem" : "problems"} ${ids.join(", ")}`;
  const parts = [
    ...(onServer.length
      ? [`Your latest code for ${problems(onServer)} is saved on the server.`]
      : []),
    ...(onDevice.length
      ? [
          `Code for ${problems(onDevice)} is kept on this device: the server has not confirmed a full copy.`,
        ]
      : []),
  ];
  if (parts.length) return `${parts.join(" ")} A draft is not a scored submission.`;
  return unsaved.length ? null : "No unsent draft of this session is left on this device.";
}
