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

/**
 * Whether a device copy is certainly still the starter code. `format` indents
 * a starter as the room does before showing it.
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
  // A language change keeps a custom starter and swaps a built-in template, so
  // the language alone never makes the copy the candidate's work.
  const isStarterText = (content: string) =>
    STARTER_LANGUAGES.some(
      (language) =>
        content === defaultStarterFor(language) ||
        content === format(question.starter_code ?? defaultStarterFor(language), language)
    );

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
 * After the session is over: removes the draft keys (buffer, records, kept
 * copy) of every problem that has no work left only on this device. That is a
 * buffer the server already holds (`serverHolds`: give none unless the finish
 * is confirmed), or one that is certainly still the starter (`isStarter`).
 * Nothing in doubt is cleared: a buffer that differs from the server's copy or
 * is not a valid workspace, tabs the server never receives, an entry that
 * cannot be read, code kept aside, a send or Submit of other code without an
 * answer, and a problem in `held` all stay, and Home asks before deleting
 * them. Without this, buffers were never cleared and Home asked on every
 * sign-out once any contest had been taken.
 */
export function clearSettledDrafts<Q extends { id: string; multi_file_enabled?: boolean }>(
  store: KeyValueStore,
  sessionId: string,
  questions: readonly Q[],
  serverHolds: Readonly<Record<string, string>>,
  held: ReadonlySet<string>,
  isStarter: (question: Q, buffered: BufferedAnswer) => boolean = () => false
): string[] {
  const cleared: string[] = [];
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
      // Without files of its own the server holds the active tab only.
      const onServer =
        sent.length === 0 &&
        fingerprint === serverHolds[question.id] &&
        (multiFile || buffered.files.length === 1);
      if (!starter && !onServer) continue;
      if (hasOtherPendingCode(store, sessionId, question.id, buffered)) continue;
    } else if (sent.length || isStored(store, bufferKey(sessionId, question.id))) continue;
    clear(store, sessionId, question.id);
    cleared.push(question.id);
  }
  return cleared;
}
