/**
 * Whether a device copy is certainly still the starter code.
 *
 * Opening a problem stores what the editor shows, so a problem that was only
 * looked at leaves a copy of its starter on the device. That copy is nobody's
 * work, but only an exact match says so: one character more, a file added,
 * another entrypoint, or a starter the organiser has changed since, and the
 * copy counts as work.
 */
import type { BufferedAnswer } from "./answer-buffer.ts";
import { defaultStarterFor } from "./components/language.ts";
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

/** `format` indents a starter as the room does before showing it. */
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
