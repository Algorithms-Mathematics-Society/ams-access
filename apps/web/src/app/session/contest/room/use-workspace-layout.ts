import { useEffect, useRef, useState } from "react";
import { getSnapshot as getAppThemeSnapshot, useTheme } from "@/lib/theme";
import { CONTEST_EDITOR_THEMES, type ContestEditorThemeId } from "../editor-pane";
import { boundedPercent } from "../workspace-preferences";
const EDITOR_THEME_KEY = "ams_contest_editor_theme";
const ASSISTANT_WIDTH_KEY = "ams_contest_assistant_width";
const PROBLEM_SPLIT_WIDTH_KEY = "ams_contest_problem_split_width";
const DEFAULT_EDITOR_THEME: ContestEditorThemeId = "ams-terminal";
function isContestEditorTheme(value: string | null): value is ContestEditorThemeId {
  return Boolean(value && CONTEST_EDITOR_THEMES.some((theme) => theme.id === value));
}
export const ASSISTANT_MAX_WIDTH = 60;

/** Widths, heights, what is folded away and the editor's theme. Kept on this device for each contest. */
export function useWorkspaceLayout(contestId: string) {
  const { theme: appTheme } = useTheme();
  const [editorThemeOverride, setEditorThemeOverride] = useState<ContestEditorThemeId | null>(null);
  const editorTheme =
    editorThemeOverride ?? (appTheme === "light" ? "monaco-light" : DEFAULT_EDITOR_THEME);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [problemPaneWidth, setProblemPaneWidth] = useState(35);
  const [assistantWidth, setAssistantWidth] = useState(24);
  const [outputHeightPercent, setOutputHeightPercent] = useState(34);
  const [editorFocused, setEditorFocused] = useState(false);
  const previousLayoutRef = useRef({ sidebarCollapsed: false, terminalCollapsed: false });
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [terminalCollapsed, setTerminalCollapsed] = useState(false);

  useEffect(() => {
    try {
      const storedTheme = localStorage.getItem(EDITOR_THEME_KEY);
      // Light-mode entry takes precedence over a previous dark editor choice.
      // Read the applied theme directly: hydration initially reports dark.
      if (
        isContestEditorTheme(storedTheme) &&
        (getAppThemeSnapshot() !== "light" || storedTheme === "monaco-light")
      ) {
        setEditorThemeOverride(storedTheme);
      }
    } catch {
      /* Without storage, the editor follows the app theme. */
    }
  }, []);

  useEffect(() => {
    try {
      setProblemPaneWidth(
        boundedPercent(
          localStorage.getItem(`${PROBLEM_SPLIT_WIDTH_KEY}:${contestId || "default"}`),
          35,
          28,
          52
        )
      );
      setAssistantWidth(
        boundedPercent(localStorage.getItem(ASSISTANT_WIDTH_KEY), 24, 18, ASSISTANT_MAX_WIDTH)
      );
      setOutputHeightPercent(
        boundedPercent(localStorage.getItem(`ams_contest_output_height:${contestId}`), 34, 18, 55)
      );
    } catch {
      /* Layout preferences must never block a contest. */
    }
  }, [contestId]);

  function handleEditorThemeChange(value: string) {
    if (isContestEditorTheme(value) === false) return;
    setEditorThemeOverride(value);
    try {
      localStorage.setItem(EDITOR_THEME_KEY, value);
    } catch {
      /* In-memory preference still applies. */
    }
    setThemeMenuOpen(false);
  }

  function updateProblemWidth(value: number) {
    setProblemPaneWidth(value);
  }
  function updateOutputHeight(value: number) {
    setOutputHeightPercent(value);
  }
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(
          `${PROBLEM_SPLIT_WIDTH_KEY}:${contestId || "default"}`,
          String(problemPaneWidth)
        );
        localStorage.setItem(ASSISTANT_WIDTH_KEY, String(assistantWidth));
        localStorage.setItem(`ams_contest_output_height:${contestId}`, String(outputHeightPercent));
      } catch {}
    }, 200);
    return () => window.clearTimeout(timer);
  }, [contestId, problemPaneWidth, assistantWidth, outputHeightPercent]);
  function toggleEditorFocus() {
    if (editorFocused) {
      setSidebarCollapsed(previousLayoutRef.current.sidebarCollapsed);
      setTerminalCollapsed(previousLayoutRef.current.terminalCollapsed);
    } else {
      previousLayoutRef.current = { sidebarCollapsed, terminalCollapsed };
      setSidebarCollapsed(true);
      setTerminalCollapsed(true);
    }
    setEditorFocused((value) => !value);
  }
  function resetWorkspaceLayout() {
    setEditorFocused(false);
    setSidebarCollapsed(false);
    setTerminalCollapsed(false);
    updateProblemWidth(35);
    setAssistantWidth(24);
    updateOutputHeight(34);
  }
  function navigateWorkspace(region: "problem" | "code" | "output") {
    if (region === "problem" && editorFocused) {
      setEditorFocused(false);
      setSidebarCollapsed(previousLayoutRef.current.sidebarCollapsed);
      setTerminalCollapsed(previousLayoutRef.current.terminalCollapsed);
    }
    if (region === "output") setTerminalCollapsed(false);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        const selector =
          region === "problem"
            ? ".contest-problem-pane"
            : region === "code"
              ? ".cm-content"
              : "#contest-output-body";
        const target = document.querySelector<HTMLElement>(selector);
        if (!target) return;
        target.scrollIntoView({ block: "start", behavior: "instant" });
        if (region !== "code") target.tabIndex = -1;
        target.focus({ preventScroll: true });
      })
    );
  }

  return {
    editorTheme,
    themeMenuOpen,
    setThemeMenuOpen,
    handleEditorThemeChange,
    problemPaneWidth,
    updateProblemWidth,
    assistantWidth,
    setAssistantWidth,
    outputHeightPercent,
    updateOutputHeight,
    editorFocused,
    toggleEditorFocus,
    sidebarCollapsed,
    setSidebarCollapsed,
    terminalCollapsed,
    setTerminalCollapsed,
    resetWorkspaceLayout,
    navigateWorkspace,
  };
}
