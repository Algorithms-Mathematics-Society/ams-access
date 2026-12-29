"use client";
import { isAllowedClipboard, isFromOutput, registerAllowedClipboard } from "./clipboard-provenance";

import { canNavigateDiagnostic, type DiagnosticNavigation } from "./compiler-diagnostics";
import { currentSession, enqueueFor } from "@/lib/violation-queue";
import { recordProctorSignal, type NativeBridge } from "./proctor-signal";
import { toLanguageId } from "./components/language";
import { editorLockExtensions } from "./editor-lock";
import {
  CONTEST_INDENT_UNIT,
  FORMAT_NOT_PYTHON,
  FORMAT_TOO_LARGE,
  formatView,
} from "./format-code";
import { EDITOR_KEYS_HINT, setEditorEscapeFocused } from "./escape-ownership";
import {
  DEFAULT_EDITOR_PREFERENCES,
  editorPreferenceExtensions,
  type EditorPreferences,
} from "./editor-preferences";

import { useEffect, useMemo, useRef, useState } from "react";
import { cppStdlibCompletions } from "./cpp-stdlib";
import { cpp } from "@codemirror/lang-cpp";
import { python } from "@codemirror/lang-python";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  closeCompletion,
  completionKeymap,
  snippetCompletion,
  type Completion,
  type CompletionContext,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  toggleComment,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  HighlightStyle,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension, type StateEffect } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";

type EditorPaneProps = {
  diagnosticNavigation?: DiagnosticNavigation | null;
  fileId?: string;
  activeQ: number;
  activeTab: string;
  currentCode: string;
  onCodeChange: (value: string) => void;
  editorTheme: ContestEditorThemeId;
  selectedLanguage: string;
  problemId?: string;
  /** Read-only once the bell has rung. The candidate keeps their code on
   * screen; they just cannot change it any more. */
  readOnly?: boolean;
  preferences?: EditorPreferences;
};

export const CONTEST_EDITOR_THEMES: Array<{ id: ContestEditorThemeId; label: string }> = [
  { id: "ams-terminal", label: "AMS Terminal" },
  { id: "monaco-dark", label: "VS Code Dark+" },
  { id: "monaco-light", label: "VS Code Light" },
  { id: "high-contrast", label: "High Contrast" },
];

export type ContestEditorThemeId =
  | "ams-terminal"
  | "monaco-dark"
  | "monaco-light"
  | "high-contrast";

type ContestEditorTheme = {
  label: string;
  dark: boolean;
  surface: string;
  text: string;
  fontSize: string;
  line: string;
  gutter: string;
  gutterText: string;
  gutterActive: string;
  activeLine: string;
  selection: string;
  cursor: string;
  focus: string;
  tooltip: string;
  tooltipText: string;
  selected: string;
  selectedText: string;
  muted: string;
  search: string;
  input: string;
  inputBorder: string;
  button: string;
  buttonBorder: string;
  keyword: string;
  typeName: string;
  functionName: string;
  variableName: string;
  string: string;
  number: string;
  comment: string;
  operator: string;
};

const cppKeywordCompletions: Completion[] = [
  "alignas",
  "alignof",
  "auto",
  "bool",
  "break",
  "case",
  "catch",
  "char",
  "class",
  "const",
  "constexpr",
  "continue",
  "decltype",
  "default",
  "delete",
  "do",
  "double",
  "else",
  "enum",
  "explicit",
  "false",
  "float",
  "for",
  "friend",
  "if",
  "inline",
  "int",
  "long",
  "namespace",
  "new",
  "nullptr",
  "private",
  "protected",
  "public",
  "return",
  "short",
  "signed",
  "sizeof",
  "static",
  "struct",
  "switch",
  "template",
  "this",
  "throw",
  "true",
  "try",
  "typedef",
  "typename",
  "using",
  "void",
  "while",
].map((label) => ({ label, type: "keyword" }));

const cppSnippetCompletions: Completion[] = [
  snippetCompletion(
    "int main() {\n  ios::sync_with_stdio(false);\n  cin.tie(nullptr);\n\n  ${}\n  return 0;\n}",
    { label: "main", type: "snippet", detail: "fast C++ main" }
  ),
  snippetCompletion("for (int ${i} = 0; ${i} < ${n}; ${i}++) {\n  ${}\n}", {
    label: "fori",
    type: "snippet",
    detail: "indexed for loop",
  }),
  snippetCompletion("for (auto &${x} : ${container}) {\n  ${}\n}", {
    label: "fore",
    type: "snippet",
    detail: "range for loop",
  }),
  snippetCompletion("vector<${int}> ${v}(${n});", {
    label: "vec",
    type: "snippet",
    detail: "vector declaration",
  }),
  snippetCompletion("pair<${int}, ${int}> ${p};", {
    label: "pair",
    type: "snippet",
    detail: "pair declaration",
  }),
  snippetCompletion("sort(${v}.begin(), ${v}.end());", {
    label: "sortv",
    type: "snippet",
    detail: "sort vector",
  }),
  snippetCompletion("auto it = lower_bound(${v}.begin(), ${v}.end(), ${x});", {
    label: "lb",
    type: "snippet",
    detail: "lower_bound iterator",
  }),
  snippetCompletion("while (${t}--) {\n  ${}\n}", {
    label: "tcases",
    type: "snippet",
    detail: "test case loop",
  }),
  snippetCompletion("const long long INF = 4e18;", {
    label: "infll",
    type: "snippet",
    detail: "long long infinity",
  }),
  snippetCompletion(
    "queue<${int}> q;\nvector<int> dist(${n}, -1);\ndist[${src}] = 0;\nq.push(${src});\nwhile (!q.empty()) {\n  int u = q.front();\n  q.pop();\n  for (int v : adj[u]) {\n    if (dist[v] != -1) continue;\n    dist[v] = dist[u] + 1;\n    q.push(v);\n  }\n}",
    { label: "bfs", type: "snippet", detail: "BFS template" }
  ),
  snippetCompletion(
    "auto dfs = [&](auto&& self, int u, int p) -> void {\n  ${}\n  for (int v : adj[u]) {\n    if (v == p) continue;\n    self(self, v, u);\n  }\n};",
    { label: "dfs", type: "snippet", detail: "recursive DFS lambda" }
  ),
];

const cppCompletionOptions = [
  ...cppSnippetCompletions,
  ...cppKeywordCompletions,
  ...cppStdlibCompletions,
];

function cppContestCompletionSource(context: CompletionContext) {
  const token = context.matchBefore(/[A-Za-z_][A-Za-z0-9_]*|/);
  if (!token || (token.from === token.to && !context.explicit)) return null;

  return {
    from: token.from,
    options: cppCompletionOptions,
    validFor: /^[A-Za-z_][A-Za-z0-9_]*$/,
  };
}

const contestEditorThemes: Record<ContestEditorThemeId, ContestEditorTheme> = {
  "ams-terminal": {
    label: "AMS Terminal",
    dark: true,
    surface: "#0F0F0F",
    text: "#e2e8f0",
    fontSize: "13px",
    line: "1.5",
    gutter: "#0b0b0b",
    gutterText: "var(--color-text-secondary)",
    gutterActive: "#111111",
    activeLine: "rgb(var(--accent-rgb) / 0.08)",
    selection: "rgb(var(--accent-rgb) / 0.4)",
    cursor: "var(--color-accent-light)",
    focus: "rgb(var(--accent-rgb) / 0.3)",
    tooltip: "var(--surface-2)",
    tooltipText: "#dbeafe",
    selected: "rgb(var(--accent-rgb) / 0.4)",
    selectedText: "#ffffff",
    muted: "var(--color-text-secondary)",
    search: "#111111",
    input: "#0F0F0F",
    inputBorder: "#334155",
    button: "#1F1F1F",
    buttonBorder: "#334155",
    keyword: "var(--color-accent-light)",
    typeName: "#7dd3fc",
    functionName: "#facc15",
    variableName: "#e2e8f0",
    string: "#86efac",
    number: "#fca5a5",
    comment: "var(--color-text-secondary)",
    operator: "#a5b4fc",
  },
  "monaco-dark": {
    label: "VS Code Dark+",
    dark: true,
    surface: "#1e1e1e",
    text: "#d4d4d4",
    fontSize: "13px",
    line: "1.5",
    gutter: "#1e1e1e",
    gutterText: "#858585",
    gutterActive: "#2a2d2e",
    activeLine: "#2a2d2e",
    selection: "#264f78",
    cursor: "#aeafad",
    focus: "#007acc",
    tooltip: "#252526",
    tooltipText: "#cccccc",
    selected: "#04395e",
    selectedText: "#ffffff",
    muted: "#858585",
    search: "#252526",
    input: "#3c3c3c",
    inputBorder: "#007acc",
    button: "#0e639c",
    buttonBorder: "#1177bb",
    keyword: "#569cd6",
    typeName: "#4ec9b0",
    functionName: "#dcdcaa",
    variableName: "#9cdcfe",
    string: "#ce9178",
    number: "#b5cea8",
    comment: "#6a9955",
    operator: "#d4d4d4",
  },
  "monaco-light": {
    label: "VS Code Light",
    dark: false,
    surface: "#ffffff",
    text: "#1f1f1f",
    fontSize: "13px",
    line: "1.5",
    gutter: "#f3f3f3",
    gutterText: "#237893",
    gutterActive: "#e8f2ff",
    activeLine: "#f3f8ff",
    selection: "#add6ff",
    cursor: "#000000",
    focus: "#007acc",
    tooltip: "#f8f8f8",
    tooltipText: "#1f1f1f",
    selected: "#d6ebff",
    selectedText: "#000000",
    muted: "#616161",
    search: "#f3f3f3",
    input: "#ffffff",
    inputBorder: "#007acc",
    button: "#e5e5e5",
    buttonBorder: "#c8c8c8",
    keyword: "#0000ff",
    typeName: "#267f99",
    functionName: "#795e26",
    variableName: "#001080",
    string: "#a31515",
    number: "#098658",
    comment: "#008000",
    operator: "#000000",
  },
  "high-contrast": {
    label: "High Contrast",
    dark: true,
    surface: "#000000",
    text: "#ffffff",
    fontSize: "13px",
    line: "1.7",
    gutter: "#000000",
    gutterText: "#ffffff",
    gutterActive: "#1a1a1a",
    activeLine: "#1a1a1a",
    selection: "#f38518",
    cursor: "#ffffff",
    focus: "#ffffff",
    tooltip: "#000000",
    tooltipText: "#ffffff",
    selected: "#094771",
    selectedText: "#ffffff",
    muted: "#d7d7d7",
    search: "#000000",
    input: "#000000",
    inputBorder: "#ffffff",
    button: "#000000",
    buttonBorder: "#ffffff",
    keyword: "#ffff00",
    typeName: "#00ffff",
    functionName: "#00ff00",
    variableName: "#ffffff",
    string: "#ffcc66",
    number: "#00ffff",
    comment: "#7ca668",
    operator: "#ffffff",
  },
};

const editorThemeCompartment = new Compartment();
// Reconfigured at the bell. A compartment rather than recreating the view,
// like the theme and language above, rebuilding the editor at the moment the
// contest ends would blow away scroll position, selection and undo history.
const editableCompartment = new Compartment();
const languageCompartment = new Compartment();
const preferencesCompartment = new Compartment();

/**
 * Returns the CodeMirror language extension + matching autocomplete for a given
 * contest language label. Autocomplete lives here (not in createEditorExtensions)
 * so that switching languages cleanly replaces both in a single compartment dispatch.
 */
/** The language extensions a document gets, shared so a starter file can
 *  be indented by the same rules before it reaches the pane. */
export function resolveLanguageBundle(language: string): Extension[] {
  if (language === "Python3" || language === "PyPy3") {
    return [python(), autocompletion({ activateOnTyping: true, maxRenderedOptions: 14 })];
  }
  if (language === "Java21") {
    // C-family highlighting is close enough for Java, and the C++ standard
    // library completions would only mislead, so they are left out.
    return [cpp(), autocompletion({ activateOnTyping: true, maxRenderedOptions: 14 })];
  }
  // Default: C++ (covers C++17, C++20, and any unknown language)
  return [
    cpp(),
    autocompletion({
      override: [cppContestCompletionSource],
      activateOnTyping: true,
      maxRenderedOptions: 14,
    }),
  ];
}

// CodeMirror retains mounted style modules; reuse the four immutable themes.
const editorThemeCache = new Map<ContestEditorThemeId, Extension>();
function createContestEditorTheme(themeId: ContestEditorThemeId): Extension {
  const key = CONTEST_EDITOR_THEMES.some((theme) => theme.id === themeId)
    ? themeId
    : "ams-terminal";
  const cached = editorThemeCache.get(key);
  if (cached) return cached;
  const theme = contestEditorThemes[key];
  const extensions: Extension = [
    EditorView.theme(
      {
        "&": {
          height: "100%",
          minWidth: "0",
          backgroundColor: theme.surface,
          color: theme.text,
          fontSize: theme.fontSize,
        },
        ".cm-scroller": {
          fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
          lineHeight: theme.line,
        },
        ".cm-content": {
          padding: "15px 19px",
          caretColor: theme.cursor,
        },
        ".cm-line": {
          padding: "0",
        },
        ".cm-gutters": {
          backgroundColor: theme.gutter,
          color: theme.gutterText,
          borderRight: `1px solid ${theme.gutterActive}`,
        },
        ".cm-lineNumbers .cm-gutterElement": {
          minWidth: "31px",
          padding: "0 10px 0 0",
        },
        ".cm-activeLineGutter": {
          backgroundColor: theme.gutterActive,
          color: theme.text,
        },
        ".cm-activeLine": {
          backgroundColor: theme.activeLine,
        },
        ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
          backgroundColor: theme.selection,
        },
        ".cm-cursor": {
          borderLeftColor: theme.cursor,
        },
        "&.cm-focused": {
          outline: `1px solid ${theme.focus}`,
          outlineOffset: "-1px",
        },
        ".cm-foldGutter .cm-gutterElement": {
          color: theme.muted,
          cursor: "pointer",
        },
        ".cm-tooltip": {
          backgroundColor: theme.tooltip,
          border: `1px solid ${theme.inputBorder}`,
          borderRadius: "var(--radius-sm)",
          color: theme.tooltipText,
          fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
          fontSize: "12px",
        },
        ".cm-tooltip-autocomplete ul li[aria-selected]": {
          backgroundColor: theme.selected,
          color: theme.selectedText,
        },
        ".cm-completionDetail": {
          color: theme.muted,
        },
        ".cm-search": {
          backgroundColor: theme.search,
          color: theme.text,
          borderTop: `1px solid ${theme.inputBorder}`,
        },
        ".cm-search input": {
          backgroundColor: theme.input,
          color: theme.text,
          border: `1px solid ${theme.inputBorder}`,
          outline: "none",
        },
        ".cm-button": {
          backgroundImage: "none",
          backgroundColor: theme.button,
          border: `1px solid ${theme.buttonBorder}`,
          color: theme.text,
        },
      },
      { dark: theme.dark }
    ),
    syntaxHighlighting(
      HighlightStyle.define([
        { tag: [tags.keyword, tags.modifier, tags.controlKeyword], color: theme.keyword },
        { tag: [tags.typeName, tags.className, tags.namespace], color: theme.typeName },
        {
          tag: [tags.function(tags.variableName), tags.function(tags.propertyName)],
          color: theme.functionName,
        },
        { tag: [tags.variableName, tags.propertyName], color: theme.variableName },
        { tag: [tags.string, tags.character], color: theme.string },
        { tag: [tags.number, tags.bool, tags.null], color: theme.number },
        { tag: tags.comment, color: theme.comment, fontStyle: "italic" },
        { tag: [tags.operator, tags.punctuation], color: theme.operator },
      ]),
      { fallback: true }
    ),
  ];
  editorThemeCache.set(key, extensions);
  return extensions;
}

/**
 * The pane currently on screen, so the toolbar can format without the
 * command being drilled through EditorPanel. Same shape as
 * `registerAllowedClipboard` below: one editor is mounted at a time.
 */
let activeView: EditorView | null = null;
/** The mounted pane's transient notice, so a refused format is never silent. */
let activeNotice: ((text: string) => void) | null = null;

/** Format a view; a file too large to format says so in the editor's notice, and
 *  a Python file when the button was pressed (`asked`), not at every Ctrl+S. */
function formatWithNotice(view: EditorView, asked = false): boolean {
  const result = formatView(view);
  if (asked && result === "python") activeNotice?.(FORMAT_NOT_PYTHON);
  if (result === "too-large") activeNotice?.(FORMAT_TOO_LARGE);
  return result === true;
}

/** Format whatever is in the editor. False when there is nothing mounted or
 *  nothing to change, which the caller uses to stay quiet. */
export function formatActiveEditor(): boolean {
  return activeView ? formatWithNotice(activeView, true) : false;
}

/** A paste from outside the exam, for staff. Metadata only, never what was
 * pasted. Copying and pasting one's own code is ordinary work and no event:
 * it would stand beside the one that matters, dozens of times. */
function reportBlockedPaste(facts: Record<string, unknown>, text: string) {
  const fromOutput = isFromOutput(text);
  recordProctorSignal(
    {
      kind: "clipboard_paste_blocked",
      severity: fromOutput ? "warning" : "critical",
      detail: fromOutput
        ? "A paste into the editor was blocked. The text was copied inside the exam, from program output or an input field."
        : "A paste into the editor was blocked. The text does not seem to come from the exam.",
      evidence: { ...facts, external: !fromOutput },
    },
    {
      bridge: (window as unknown as { __TAURI__?: NativeBridge }).__TAURI__,
      session: currentSession(),
      enqueue: enqueueFor,
    }
  );
}

function createEditorExtensions(
  onCodeChange: (value: string) => void,
  editorTheme: ContestEditorThemeId,
  language: string,
  onBlockedPaste?: () => void,
  proctorMeta?: { problemId?: () => string | undefined }
): Extension[] {
  // Asked at the moment of the paste: these extensions outlive a change of problem.
  const metaPayload = {
    get problem_id() {
      return proctorMeta?.problemId?.();
    },
  };
  return [
    EditorView.domEventHandlers({
      focus: () => {
        setEditorEscapeFocused(true);
      },
      blur: () => {
        setEditorEscapeFocused(false);
      },
      // The same rule for text that comes with the mouse. The editor's own text
      // goes through the filter below when a drag starts, so it can still be moved.
      drop: (event, view): boolean => {
        const data = event.dataTransfer;
        if (!data || view.state.readOnly) return false;
        const text = data.getData("text/plain");
        if (data.files.length === 0 && (!text || isAllowedClipboard(text))) return false;
        event.preventDefault();
        reportBlockedPaste(
          { ...metaPayload, external: true, len: text.length, lines: text.split("\n").length },
          text
        );
        onBlockedPaste?.();
        return true;
      },
      paste: (event, _view): boolean => {
        const text = event.clipboardData?.getData("text/plain") ?? "";
        if (!text) return false;

        if (isAllowedClipboard(text)) return false; // Their own: allow.

        // External content is blocked regardless of length, including text
        // copied before entering the contest. No clipboard content is logged.
        event.preventDefault();
        reportBlockedPaste(
          {
            ...metaPayload,
            external: true,
            len: text.length,
            lines: text.split("\n").length,
          },
          text
        );
        onBlockedPaste?.();
        return true;
      },
    }),
    // CodeMirror's own text for the clipboard, copied, cut or dragged: also the whole line
    // when nothing is selected, and all parts of a selection with several.
    EditorView.clipboardOutputFilter.of((text) => {
      registerAllowedClipboard(text);
      return text;
    }),
    lineNumbers(),
    foldGutter(),
    highlightActiveLineGutter(),
    history(),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    // Match the starter files, and what Ctrl+S will produce.
    indentUnit.of(CONTEST_INDENT_UNIT),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    // Language extension + its autocomplete, swapped via compartment on language change
    languageCompartment.of(resolveLanguageBundle(language)),
    keymap.of([
      {
        // Ctrl/Cmd-S formats. The reflex it overrides is "save", and there
        // is nothing to save: the draft is written continuously and on
        // submit. Binding it here also stops the browser's own save dialog
        // appearing over a locked-down exam.
        key: "Mod-s",
        preventDefault: true,
        run: (view) => {
          formatWithNotice(view);
          // Handled either way. Returning false would let the keypress fall
          // through to the browser.
          return true;
        },
      },
      { key: "Mod-/", run: toggleComment },
      indentWithTab,
      ...closeBracketsKeymap,
      ...completionKeymap,
      ...searchKeymap,
      ...foldKeymap,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    preferencesCompartment.of(editorPreferenceExtensions(DEFAULT_EDITOR_PREFERENCES)),
    editorThemeCompartment.of(createContestEditorTheme(editorTheme)),
    editableCompartment.of(editorLockExtensions(false)),
    // Hidden text may still describe: screen readers read it on focus (D-09).
    EditorView.contentAttributes.of({ "aria-describedby": "contest-editor-keys" }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) onCodeChange(update.state.doc.toString());
    }),
  ];
}

export default function EditorPane({
  diagnosticNavigation,
  fileId,
  activeQ,
  activeTab,
  currentCode,
  onCodeChange,
  editorTheme,
  selectedLanguage,
  problemId,
  readOnly = false,
  preferences = DEFAULT_EDITOR_PREFERENCES,
}: EditorPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onCodeChangeRef = useRef(onCodeChange);
  const applyingExternalUpdateRef = useRef(false);
  const documentTextRef = useRef(currentCode);
  // Each file's undo history, cursor and place, while the room is open. In memory
  // only: the text that counts is always `currentCode`.
  const keptStatesRef = useRef(
    new Map<string, { state: EditorState; scroll: StateEffect<unknown> }>()
  );
  // Ref so the init effect can read the current language without being in its
  // dep array (which would destroy and recreate the editor on every language change).
  const selectedLanguageRef = useRef(selectedLanguage);
  // Latest problemId, read by the (mount-time) memoised paste handler without
  // forcing an editor recreation when the candidate switches problems.
  const problemIdRef = useRef(problemId);

  // Transient, non-accusatory notice shown when an external paste is soft-blocked.
  // Auto-dismisses; never blocks typing.
  const [pasteNotice, setPasteNotice] = useState<string | null>(null);
  const pasteNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    problemIdRef.current = problemId;
  }, [problemId]);

  const showPasteNotice = (text = "Pasting external content is disabled during the exam.") => {
    setPasteNotice(text);
    if (pasteNoticeTimerRef.current) clearTimeout(pasteNoticeTimerRef.current);
    pasteNoticeTimerRef.current = setTimeout(() => setPasteNotice(null), 3000);
  };
  const showPasteNoticeRef = useRef(showPasteNotice);
  showPasteNoticeRef.current = showPasteNotice;

  useEffect(() => {
    return () => {
      if (pasteNoticeTimerRef.current) clearTimeout(pasteNoticeTimerRef.current);
    };
  }, []);

  useEffect(() => {
    onCodeChangeRef.current = onCodeChange;
  }, [onCodeChange]);

  useEffect(() => {
    selectedLanguageRef.current = selectedLanguage;
  }, [selectedLanguage]);

  // Extensions are created once, language and theme are reconfigured via compartments.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const extensions = useMemo(
    () =>
      createEditorExtensions(
        (value) => {
          documentTextRef.current = value;
          if (!applyingExternalUpdateRef.current) onCodeChangeRef.current(value);
        },
        editorTheme,
        selectedLanguage,
        () => showPasteNoticeRef.current(),
        { problemId: () => problemIdRef.current }
      ),
    []
  );

  // Recreate the editor when the active question or file tab changes.
  useEffect(() => {
    const parent = containerRef.current;
    if (!parent) return;

    // Used again only for the very same text. Code that changed elsewhere (a
    // restored draft, a corrected paper) opens fresh, so undo cannot go back
    // behind it. Theme, font, lock and language are set again by the effects below.
    const stateKey = `${problemId ?? activeQ}:${fileId ?? activeTab}`;
    const kept = keptStatesRef.current.get(stateKey);
    const reuse = kept?.state.doc.toString() === currentCode ? kept : undefined;
    const view = new EditorView({
      parent,
      state: reuse?.state ?? EditorState.create({ doc: currentCode, extensions }),
      scrollTo: reuse?.scroll,
    });
    viewRef.current = view;
    activeView = view;
    activeNotice = (text) => showPasteNoticeRef.current(text);
    documentTextRef.current = currentCode;

    // Seed the correct language on recreation, the memoised extensions carry the
    // language from mount time; subsequent question/tab switches need the current one.
    view.dispatch({
      effects: languageCompartment.reconfigure(resolveLanguageBundle(selectedLanguageRef.current)),
    });

    return () => {
      // An open list of suggestions must not come back with the file.
      closeCompletion(view);
      keptStatesRef.current.set(stateKey, { state: view.state, scroll: view.scrollSnapshot() });
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
      if (activeView === view) {
        activeView = null;
        activeNotice = null;
      }
      // The destroyed view never fires blur; release its Escape ownership.
      // An open ordinary popover retains its own ownership until it closes.
      setEditorEscapeFocused(false);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeQ, activeTab, extensions]);

  // Reconfigure theme without recreating the editor.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editorThemeCompartment.reconfigure(createContestEditorTheme(editorTheme)),
    });
  }, [editorTheme, activeQ, activeTab]);

  // Preserve the current document, selection, history and read-only compartment.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: preferencesCompartment.reconfigure(editorPreferenceExtensions(preferences)),
    });
  }, [preferences.fontSize, preferences.wordWrap, activeQ, activeTab]);

  // Reapply both DOM editing and command-level locks after each file/question
  // recreation as well as at the bell. External draft restoration still works.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editableCompartment.reconfigure(editorLockExtensions(readOnly)),
    });
  }, [readOnly, activeQ, activeTab]);

  // Reconfigure language (+ its autocomplete) without recreating the editor.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartment.reconfigure(resolveLanguageBundle(selectedLanguage)),
    });
  }, [selectedLanguage]);

  // Sync external content changes (e.g. switching tabs) into the editor.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (documentTextRef.current === currentCode) return;

    applyingExternalUpdateRef.current = true;
    try {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: currentCode },
      });
    } finally {
      applyingExternalUpdateRef.current = false;
    }
  }, [currentCode]);

  // Selection-only navigation: never replaces text, recreates the editor, or changes undo history.
  useEffect(() => {
    const view = viewRef.current;
    const request = diagnosticNavigation;
    if (!view || !request) return;
    const current = {
      questionId: problemId ?? "",
      fileId: fileId ?? "",
      filename: activeTab,
      source: view.state.doc.toString(),
      language: toLanguageId(selectedLanguage),
    };
    if (
      !canNavigateDiagnostic(
        { filename: request.filename, line: request.line, column: request.column, message: "" },
        request,
        current
      )
    )
      return;
    const line = view.state.doc.line(request.line);
    // Compiler columns may count bytes or expanded tabs; the control promises a line.
    const position = line.from;
    view.dispatch({
      selection: { anchor: position },
      effects: EditorView.scrollIntoView(position, { y: "center" }),
    });
    view.focus();
    // A new request is the only trigger; later edits/tab changes must not replay a jump.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagnosticNavigation]);

  return (
    // About four lines stay in sight while notices stand above: they scroll instead.
    // In a very low panel both get their part of it.
    <div
      style={{
        position: "relative",
        flex: 1,
        minHeight: "min(calc(var(--spacing-10) * 2.5), 33%)",
        display: "flex",
      }}
    >
      <div
        ref={containerRef}
        className="contest-editor-pane contest-editor-pane--codemirror"
        aria-label={`${activeTab} ${selectedLanguage} editor`}
        data-active-question={activeQ}
        data-active-file={activeTab}
        style={{ flex: 1, minWidth: 0 }}
      />
      <span id="contest-editor-keys" hidden>
        {EDITOR_KEYS_HINT}
      </span>
      {pasteNotice && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "absolute",
            top: "var(--spacing-2)",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 9,
            padding: "var(--spacing-2) var(--spacing-3)",
            borderRadius: "var(--radius-container)",
            background: "var(--color-background-popover)",
            border: "var(--border-width) solid var(--color-border)",
            color: "var(--color-text-primary)",
            fontSize: "var(--font-size-sm)",
            boxShadow: "var(--shadow-high)",
            pointerEvents: "none",
            // Bounded by the editor pane and wrapped, so a longer notice (the
            // format refusal) never runs past the window (V29).
            width: "max-content",
            maxWidth: "calc(100% - 24px)",
            textAlign: "center",
          }}
        >
          {pasteNotice}
        </div>
      )}
    </div>
  );
}
