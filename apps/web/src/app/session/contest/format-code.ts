/**
 * Re-indent the editor's contents.
 *
 * Indentation only. This walks the document with the language's own
 * indentation rules -- the same ones that place the cursor when you press
 * Enter -- and rewrites the leading whitespace of each line. It does not
 * insert line breaks, touch spacing around operators, or reorder anything.
 *
 * That restraint is the point. A candidate has one shot at a problem under
 * time pressure, and a formatter that rewrites their code has to be perfect
 * or it is worse than none at all. In C, C++ and Java, changing only leading
 * whitespace cannot change what the program does, as long as the lines of a
 * string stay as they are (`linesToKeep`). It cannot lose a character, and is
 * undoable in one keystroke because it is a single transaction.
 *
 * In Python the leading whitespace is the program, and while a bracket is
 * still open the grammar reads the next lines as part of it. So a Python file
 * is never touched.
 *
 * It also costs nothing to ship. clang-format proper means a WASM blob that
 * has to be downloaded at build time, pinned, bundled as a Tauri resource
 * and kept inside the size budget -- all so the exam machine can reach it
 * offline. This is already in the editor.
 */

import {
  ensureSyntaxTree,
  getIndentation,
  IndentContext,
  indentString,
  indentUnit,
  language,
} from "@codemirror/language";
import { ChangeSet, EditorState } from "@codemirror/state";
import type { ChangeSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { Extension } from "@codemirror/state";

/**
 * Four spaces, because that is what the starter files are written in.
 *
 * CodeMirror defaults to two. Left at the default, formatting a starter
 * would silently restyle every setter's skeleton on the way into the pane,
 * which is a change nobody asked for and the first thing a candidate sees.
 */
export const CONTEST_INDENT_UNIT = "    ";

/**
 * Access specifiers sit at the class's own level.
 *
 * The grammar's indentation treats `public:` as a statement inside the class
 * body and pushes it in a level, which is not how C++ is written anywhere --
 * not in the starter files, not by clang-format's default, not in the
 * standard library. Left alone, formatting would restyle every skeleton into
 * something that reads as wrong to anyone who writes C++.
 *
 * Whitespace only, like the rest of this module.
 */
const ACCESS_SPECIFIER = /^([ \t]*)(public|private|protected)[ \t]*:/;

function outdentAccessSpecifiers(state: EditorState, keep: ReadonlySet<number>): ChangeSpec[] {
  const unit = CONTEST_INDENT_UNIT.length;
  const changes: ChangeSpec[] = [];
  for (let i = 1; i <= state.doc.lines; i++) {
    const line = state.doc.line(i);
    const match = ACCESS_SPECIFIER.exec(line.text);
    if (!match || keep.has(i)) continue;
    const indent = match[1];
    // Only when there is a whole level to give back, and only spaces: a file
    // indented with tabs is one this has no business rewriting.
    if (indent.length < unit || indent.includes("\t")) continue;
    changes.push({ from: line.from, to: line.from + unit, insert: "" });
  }
  return changes;
}

/** A submission's source limit (ams-api SourceInput); larger text is left as is. */
const MAX_FORMAT_CHARS = 256_000;
/** Starters (seed, Reset: formatSource) always format fully up to this size,
 *  whatever the clock says, so they stay deterministic. Repository templates
 *  are 53 to 334 characters; setter starters have no client-side bound. */
const STARTER_UNBUDGETED_CHARS = 32_000;
/** The editor's Format command is budgeted at every size: a candidate's own
 *  pathological code froze it for seconds even under 8,000 characters. Only
 *  starters need the always-format path. */
const EDITOR_UNBUDGETED_CHARS = 0;
/** Parse and indentation together, on the main thread, for larger files. */
const FORMAT_BUDGET_MS = 1_500;
/** Deeply nested input asks for huge indentation strings; never build them. */
const MAX_INSERTED_CHARS = 1_000_000;

/** What the candidate is told when a file is not formatted (never silently). */
export const FORMAT_TOO_LARGE =
  "This code is too deeply nested or too large to format. Your code was not changed.";
/** Said when the Format button is pressed. Ctrl+S stays silent: it is a habit. */
export const FORMAT_NOT_PYTHON = "Format is not available for Python.";

/** Whatever may hold a quote, so that a quote inside it opens nothing: comments,
 *  a Java text block, a C++ raw string, names, numbers (1'000), strings and
 *  characters. An unclosed one is still read in one pass. */
const TOKEN = new RegExp(
  [
    /\/\/(?:[^\\\n]+|\\\n|\\)*/,
    /\/\*[\s\S]*?(?:\*\/|$)/,
    /"""[ \t\f]*\n(?:[^"\\]+|\\[\s\S]?|"(?!""))*(?:"""|$)/,
    /(?:u8|[uUL])?R"([^\s()\\"]{0,16})\((?:[\s\S]*?\)\1"|[\s\S]*)/,
    /[A-Za-z_$][\w$]*/,
    /\.?\d(?:'?[\w.])*/,
    /"(?:[^"\\\n]+|\\[\s\S]?)*"?/,
    /'(?:[^'\\\n]+|\\[\s\S]?)*'?/,
  ]
    .map((part) => part.source)
    .join("|"),
  "g"
);
const LONG_STRING = /^(?:"""|(?:u8|[uUL])?R")/;

/**
 * The lines whose leading whitespace is part of the program: those that start
 * inside a raw string or a text block, and those after a backslash at the end
 * of the line, which may go on with a string or a word.
 */
function linesToKeep(state: EditorState): ReadonlySet<number> {
  const { doc } = state;
  const keep = new Set<number>();
  for (let n = 1; n < doc.lines; n++) if (/\\\s*$/.test(doc.line(n).text)) keep.add(n + 1);
  const text = doc.toString();
  if (!/R"|"""/.test(text)) return keep;
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    if (!LONG_STRING.test(token)) continue;
    const last = doc.lineAt(index + token.length).number;
    for (let n = doc.lineAt(index).number + 1; n <= last; n++) keep.add(n);
  }
  return keep;
}

/**
 * indentRange from @codemirror/language, line by line so it can stop: past
 * the budget, or past MAX_INSERTED_CHARS of new indentation, it gives up and
 * returns null. Same rules and the same override of lines already changed.
 * The lines in `keep` stay as they are.
 */
export function indentWithin(
  state: EditorState,
  left: () => number,
  keep: ReadonlySet<number> = new Set()
): ChangeSet | null {
  const updated: Record<number, number> = {};
  const context = new IndentContext(state, {
    overrideIndentation: (start) => updated[start] ?? -1,
  });
  const changes: ChangeSpec[] = [];
  let inserted = 0;
  for (let n = 1; n <= state.doc.lines; n++) {
    if (n % 256 === 0 && left() <= 0) return null;
    if (keep.has(n)) continue;
    const line = state.doc.line(n);
    let indent = getIndentation(context, line.from);
    if (indent == null) continue;
    if (!/\S/.test(line.text)) indent = 0;
    const current = /^\s*/.exec(line.text)![0];
    const wanted = indentString(state, indent);
    if (current === wanted) continue;
    inserted += wanted.length;
    if (inserted > MAX_INSERTED_CHARS) return null;
    updated[line.from] = indent;
    changes.push({ from: line.from, to: line.from + current.length, insert: wanted });
  }
  return state.changes(changes);
}

/** In Python the indentation is the program. */
const isPython = (state: EditorState) => state.facet(language)?.name === "python";

/** Indentation changes for a whole document, grammar rules plus the one
 *  correction above, composed so they land as a single undo step. Null when
 *  the file is too large to format within the limits above. */
function formatChanges(state: EditorState, unbudgetedChars: number): ChangeSet | null {
  // No grammar (plain text) means no parse to wait for and nothing to format.
  if (!state.facet(language) || isPython(state)) return state.changes([]);
  if (state.doc.length > MAX_FORMAT_CHARS) return null;
  const budgeted = state.doc.length > unbudgetedChars;
  const deadline = performance.now() + FORMAT_BUDGET_MS;
  const left = () => (budgeted ? deadline - performance.now() : Number.POSITIVE_INFINITY);
  // A standalone state has no background parser, so beyond the initial
  // viewport indentation would see an incomplete tree: parse to the end, in
  // slices that each resume the same parse. A single 100 ms slice used to make
  // the result depend on machine load; now only the budget can stop it, and
  // small files have none.
  for (let slice = 0; !ensureSyntaxTree(state, state.doc.length, Math.min(50, left())); slice++)
    if (left() <= 0 || slice > 10_000) return null;
  state = state.update({}).state; // publish the completed parser context to the state
  const keep = linesToKeep(state);
  const indented = indentWithin(state, left, keep);
  if (!indented) return null;
  const after = state.update({ changes: indented }).state;
  const fixes = outdentAccessSpecifiers(after, keep);
  if (fixes.length === 0) return indented;
  return indented.compose(ChangeSet.of(fixes, after.doc.length));
}

/**
 * Re-indent a whole document in one transaction.
 *
 * Returns false when nothing needed changing, so a caller can stay quiet
 * rather than announce work it did not do, and "too-large" when the file was
 * left unchanged because it is too large to format (FORMAT_TOO_LARGE), or
 * "python" because no Python file is formatted (FORMAT_NOT_PYTHON).
 */
export function formatView(view: EditorView): boolean | "too-large" | "python" {
  if (isPython(view.state)) return "python";
  const changes = formatChanges(view.state, EDITOR_UNBUDGETED_CHARS);
  if (!changes) return "too-large";
  if (changes.empty) return false;
  view.dispatch({
    changes,
    // Named so history groups it as one undo step, and so the change is
    // distinguishable from typing in anything that inspects user events.
    userEvent: "format",
  });
  return true;
}

/**
 * The same, for text with no editor attached -- a starter file on its way
 * into the pane. Builds a throwaway state so the indentation rules come from
 * the same grammar the editor will use.
 */
export function formatSource(source: string, languageExtensions: Extension[]): string {
  return tryFormatSource(source, languageExtensions) ?? source;
}

/** formatSource, but null when the file is too large to format. */
export function tryFormatSource(source: string, languageExtensions: Extension[]): string | null {
  if (!source.trim()) return source;
  try {
    const state = EditorState.create({
      doc: source,
      extensions: [indentUnit.of(CONTEST_INDENT_UNIT), languageExtensions],
    });
    const changes = formatChanges(state, STARTER_UNBUDGETED_CHARS);
    if (!changes) return null;
    if (changes.empty) return source;
    return state.update({ changes }).state.doc.toString();
  } catch {
    // A grammar that cannot parse the file is not a reason to withhold it.
    // Hand back exactly what came in.
    return source;
  }
}
