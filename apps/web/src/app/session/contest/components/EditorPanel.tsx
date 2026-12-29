import type { DiagnosticNavigation } from "../compiler-diagnostics";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import dynamic from "next/dynamic";
import { Play, Send, Check, X, Settings2, AlignLeft, Plus, Trash2 } from "lucide-react";
import { Button } from "@astryxdesign/core/Button";
import { IconButton } from "@astryxdesign/core/IconButton";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Card } from "@astryxdesign/core/Card";
import { Banner } from "@astryxdesign/core/Banner";
import { Spinner } from "@astryxdesign/core/Spinner";
import { Switch } from "@astryxdesign/core/Switch";
import {
  DEFAULT_EDITOR_PREFERENCES,
  EDITOR_FONT_SIZES,
  EDITOR_PREFERENCES_KEY,
  parseEditorPreferences,
  type EditorPreferences,
} from "../editor-preferences";
import {
  CONTEST_EDITOR_THEMES,
  formatActiveEditor,
  type ContestEditorThemeId,
} from "../editor-pane";
import { type ContestMeta } from "./questions";
import { type SubmitButtonView } from "../submit-button";
import { AccessDialog } from "@/components/AccessDialog";
import { RoomNotices } from "./RoomNotices";

// Module-scope so identity + the lazy chunk stay stable across renders (same
// target module as before the move, only the relative import path changed).
const EditorPane = dynamic(() => import("../editor-pane"), {
  ssr: false,
  loading: () => (
    <VStack
      gap={3}
      align="center"
      justify="center"
      role="status"
      style={{ flex: 1, minHeight: 0, background: "var(--color-background-surface)" }}
    >
      <Spinner size="sm" />
      <Text type="supporting" color="secondary">
        Loading editor…
      </Text>
    </VStack>
  ),
});

// CodeMirror's Mod-s is Command+S on a Mac, where Ctrl+S does nothing.
const formatHint = () =>
  typeof navigator !== "undefined" && /^Mac/.test(navigator.platform)
    ? "Format code (⌘S)"
    : "Format code (Ctrl+S)";

export type EditorFile = {
  id: string;
  name: string;
  content: string;
};

export interface EditorPanelProps {
  diagnosticNavigation?: DiagnosticNavigation | null;
  editorFiles: EditorFile[];
  activeFileId: string;
  setQuestionActiveFile: Dispatch<SetStateAction<Record<string, string>>>;
  currentQId: string;
  selectedLanguage: string;
  handleLanguageChange: (newLanguage: string) => void;
  contest: ContestMeta | null;
  /** Named options with their effective limits (Polygon problems). */
  languageOptions?: { value: string; label: string }[];
  themeMenuOpen: boolean;
  setThemeMenuOpen: Dispatch<SetStateAction<boolean>>;
  editorTheme: ContestEditorThemeId;
  handleEditorThemeChange: (value: string) => void;
  isRunning: boolean;
  sessionId: string | null;
  triggerRun: () => Promise<void>;
  judgingUnavailableReason: string | null;
  readOnly: boolean;
  allowReadOnlyRun?: boolean;
  /** A screen that has to be seen lies over the room: no question over it. */
  suspended?: boolean;
  teamSubmissionBlock?: string | null;
  teamRevisionWarning?: boolean;
  submitButton: SubmitButtonView;
  isSubmitting: boolean;
  isEditorEmpty: boolean;
  handleSubmitSolution: () => Promise<void>;
  submissionError: string | null;
  /** Red only when the press failed, not when its code was received. */
  submissionErrorStatus: "error" | "warning" | "info";
  activeQ: number;
  activeFile: EditorFile | null;
  currentCode: string;
  handleCodeChange: (value: string) => void;
  handleResetCode: () => void;
  multiFile?: boolean;
  entrypoint?: string;
  referenceDocs?: { path: string; content: string }[];
  onAddFile?: (path: string) => string | null;
  onRemoveFile?: (id: string) => void;
  onSetEntrypoint?: (path: string) => void;
  /** The room's notices about this code. */
  children?: ReactNode;
}

export function EditorPanel({
  diagnosticNavigation,
  editorFiles,
  activeFileId,
  setQuestionActiveFile,
  currentQId,
  selectedLanguage,
  handleLanguageChange,
  contest,
  languageOptions,
  themeMenuOpen,
  setThemeMenuOpen,
  editorTheme,
  handleEditorThemeChange,
  isRunning,
  sessionId,
  triggerRun,
  judgingUnavailableReason,
  readOnly,
  allowReadOnlyRun = false,
  suspended = false,
  teamSubmissionBlock,
  teamRevisionWarning = false,
  submitButton,
  isSubmitting,
  isEditorEmpty,
  handleSubmitSolution,
  submissionError,
  submissionErrorStatus,
  activeQ,
  activeFile,
  currentCode,
  handleCodeChange,
  handleResetCode,
  multiFile = false,
  entrypoint,
  referenceDocs = [],
  onAddFile,
  onRemoveFile,
  onSetEntrypoint,
  children,
}: EditorPanelProps) {
  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [newFileError, setNewFileError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<EditorFile | null>(null);
  const [activeReferencePath, setActiveReferencePath] = useState<string | null>(null);
  const activeReference = referenceDocs.find((doc) => doc.path === activeReferencePath) ?? null;
  useEffect(() => setActiveReferencePath(null), [currentQId]);
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const resetContext = JSON.stringify([sessionId, currentQId, activeFileId, selectedLanguage]);
  const resetOpen = resetTarget === resetContext && !readOnly;
  // A question that closes for another reason than its answer is over: it must
  // not come back by itself, or be about something else.
  useEffect(() => {
    setResetTarget(null);
    setRemoveTarget(null);
    setNewFileOpen(false);
  }, [resetContext, readOnly, suspended]);
  const suspendedRef = useRef(suspended);
  suspendedRef.current = suspended;
  const shouldRestoreFocus = useCallback(() => !suspendedRef.current, []);
  const [preferences, setPreferences] = useState<EditorPreferences>(DEFAULT_EDITOR_PREFERENCES);
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [preferencesStorageUnavailable, setPreferencesStorageUnavailable] = useState(false);
  useEffect(() => {
    try {
      setPreferences(parseEditorPreferences(localStorage.getItem(EDITOR_PREFERENCES_KEY)));
    } catch {
      setPreferencesStorageUnavailable(true);
    }
    setPreferencesLoaded(true);
  }, []);
  useEffect(() => {
    if (!preferencesLoaded) return;
    try {
      localStorage.setItem(EDITOR_PREFERENCES_KEY, JSON.stringify(preferences));
      setPreferencesStorageUnavailable(false);
    } catch {
      setPreferencesStorageUnavailable(true);
    }
  }, [preferences, preferencesLoaded]);
  const closeSettings = () => {
    setThemeMenuOpen(false);
    document.getElementById("contest-editor-settings-trigger")?.focus();
  };

  useEffect(() => {
    if (!themeMenuOpen) return;
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // Higher-priority overlays own focus; never restore behind one.
      const blockingDialog = Array.from(
        document.querySelectorAll<HTMLElement>('[role="dialog"], [role="alertdialog"]')
      ).some(
        (dialog) =>
          !dialog.closest("[hidden], [inert]") &&
          dialog.getClientRects().length > 0 &&
          getComputedStyle(dialog).visibility !== "hidden"
      );
      if (blockingDialog) return;
      event.preventDefault();
      setThemeMenuOpen(false);
      document.getElementById("contest-editor-settings-trigger")?.focus();
    };
    const dismissOutside = (event: Event) => {
      const target = event.target as Node;
      if (
        !document.getElementById("contest-editor-themes")?.contains(target) &&
        !document.getElementById("contest-editor-settings-trigger")?.contains(target)
      )
        setThemeMenuOpen(false);
    };
    const resized = () => setThemeMenuOpen(false);
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", dismissOutside);
    window.addEventListener("focusin", dismissOutside);
    window.addEventListener("resize", resized);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", dismissOutside);
      window.removeEventListener("focusin", dismissOutside);
      window.removeEventListener("resize", resized);
    };
  }, [themeMenuOpen, setThemeMenuOpen]);

  const [settingsTriggerBottom, setSettingsTriggerBottom] = useState(0);
  useLayoutEffect(() => {
    if (!themeMenuOpen) return;
    const trigger = document.getElementById("contest-editor-settings-trigger");
    if (!trigger) return;
    const measure = () => setSettingsTriggerBottom(trigger.getBoundingClientRect().bottom);
    measure();
    // Ancestor sizes cover toolbar wrapping and workspace resizing, including
    // position-only movement of the trigger. Scrolling can move it too.
    const observer = new ResizeObserver(measure);
    let ancestor: HTMLElement | null = trigger;
    while (ancestor) {
      observer.observe(ancestor);
      if (ancestor.matches("[data-contest-page]")) break;
      ancestor = ancestor.parentElement;
    }
    window.addEventListener("scroll", measure, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("scroll", measure, true);
    };
  }, [themeMenuOpen]);
  const settingsTop = `clamp(var(--spacing-4), calc(${settingsTriggerBottom}px + var(--spacing-2)), calc(100dvh - var(--spacing-10) * 8))`;

  const runDisabled =
    (readOnly && !allowReadOnlyRun) || isRunning || !sessionId || Boolean(judgingUnavailableReason);
  const submitDisabled =
    Boolean(teamSubmissionBlock) ||
    readOnly ||
    submitButton.disabled ||
    Boolean(judgingUnavailableReason);

  const activeFileName = activeFile?.name ?? "main.cpp";
  const displayedName = activeReference?.path ?? activeFileName;

  return (
    <VStack
      gap={0}
      role="region"
      aria-label="Code editor"
      style={{
        position: "relative",
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        borderBottom: "var(--border-width) solid var(--color-border)",
        background: "var(--color-background-surface)",
      }}
    >
      <HStack
        gap={3}
        align="center"
        justify="between"
        wrap="wrap"
        paddingInline={4}
        paddingBlock={3}
        style={{ flexShrink: 0, borderBottom: "var(--border-width) solid var(--color-border)" }}
      >
        <HStack gap={2} align="center">
          <label htmlFor="contest-language">
            <Text type="supporting" color="secondary">
              Language
            </Text>
          </label>
          <select
            id="contest-language"
            aria-label="Programming language"
            value={selectedLanguage}
            disabled={readOnly}
            onChange={(e) => handleLanguageChange(e.target.value)}
            style={{
              minWidth: 0,
              height: "var(--spacing-8)",
              paddingInline: "var(--spacing-2)",
              border: "var(--border-width) solid var(--color-border)",
              borderRadius: "var(--radius-element)",
              background: "var(--color-background-surface)",
              color: "var(--color-text-primary)",
              fontFamily: "inherit",
              fontSize: "var(--font-size-sm)",
            }}
          >
            {(languageOptions?.length
              ? languageOptions
              : (contest?.allowed_languages?.length ? contest.allowed_languages : ["C++17"]).map(
                  (lang) => ({ value: lang, label: lang })
                )
            ).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </HStack>
        <HStack gap={2} align="center" wrap="wrap">
          {!readOnly && activeFileId.endsWith(":main") && (
            <Button
              label="Reset code"
              variant="secondary"
              size="sm"
              onClick={() => setResetTarget(resetContext)}
            />
          )}
          {/* Indentation only, and the same command Ctrl/Cmd-S runs. Hidden
              once the bell has rung, when the document is read-only and the
              button could only fail. */}
          {!readOnly && !activeReference && (
            <IconButton
              label="Format code"
              {...{ title: formatHint() }}
              variant="secondary"
              icon={<AlignLeft size={16} aria-hidden="true" />}
              onClick={() => formatActiveEditor()}
            />
          )}
          <VStack gap={0}>
            <IconButton
              id="contest-editor-settings-trigger"
              label="Editor settings"
              {...{ title: "Editor settings" }}
              variant="secondary"
              aria-expanded={themeMenuOpen}
              aria-controls="contest-editor-themes"
              icon={<Settings2 size={16} aria-hidden="true" />}
              onClick={() => setThemeMenuOpen((open) => !open)}
            />
            {themeMenuOpen && (
              <Card
                id="contest-editor-themes"
                role="group"
                aria-label="Editor preferences"
                padding={4}
                style={{
                  position: "fixed",
                  top: settingsTop,
                  right: "var(--spacing-4)",
                  zIndex: "var(--layer-panel)",
                  width: "calc(var(--spacing-10) * 8)",
                  maxWidth: "calc(100vw - var(--spacing-8))",
                  maxHeight: `calc(100dvh - ${settingsTop} - var(--spacing-4))`,
                  overflowY: "auto",
                  border: "var(--border-width) solid var(--color-border)",
                  boxShadow: "var(--shadow-high)",
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    closeSettings();
                  }
                }}
              >
                <VStack gap={4}>
                  <HStack gap={2} justify="between" align="center">
                    <Text type="label" weight="semibold">
                      Editor preferences
                    </Text>
                    <IconButton
                      label="Close editor preferences"
                      variant="secondary"
                      size="sm"
                      icon={<X size={14} aria-hidden="true" />}
                      onClick={closeSettings}
                    />
                  </HStack>
                  <VStack gap={3}>
                    <HStack justify="between" align="center" gap={3}>
                      <label htmlFor="contest-editor-font-size">
                        <Text type="supporting">Font size</Text>
                      </label>
                      <select
                        id="contest-editor-font-size"
                        value={preferences.fontSize}
                        onChange={(event) =>
                          setPreferences((previous) => ({
                            ...previous,
                            fontSize: Number(event.target.value),
                          }))
                        }
                        style={{
                          height: "var(--spacing-8)",
                          paddingInline: "var(--spacing-2)",
                          border: "var(--border-width) solid var(--color-border)",
                          borderRadius: "var(--radius-element)",
                          background: "var(--color-background-surface)",
                          color: "var(--color-text-primary)",
                          fontFamily: "inherit",
                          fontSize: "var(--font-size-sm)",
                        }}
                      >
                        {EDITOR_FONT_SIZES.map((size) => (
                          <option key={size} value={size}>
                            {size} px
                          </option>
                        ))}
                      </select>
                    </HStack>
                    <Switch
                      label="Wrap long lines"
                      labelPosition="start"
                      labelSpacing="spread"
                      value={preferences.wordWrap}
                      onChange={(wordWrap) =>
                        setPreferences((previous) => ({ ...previous, wordWrap }))
                      }
                    />
                  </VStack>
                  <VStack
                    gap={1}
                    style={{
                      borderTop: "var(--border-width) solid var(--color-border)",
                      paddingTop: "var(--spacing-3)",
                    }}
                  >
                    <Text type="supporting" color="secondary">
                      Editor theme
                    </Text>
                    {CONTEST_EDITOR_THEMES.map((theme) => (
                      <Button
                        key={theme.id}
                        label={theme.label}
                        variant="ghost"
                        size="sm"
                        aria-pressed={editorTheme === theme.id}
                        onClick={() => {
                          handleEditorThemeChange(theme.id);
                          closeSettings();
                        }}
                        endContent={
                          editorTheme === theme.id ? (
                            <Check size={14} aria-hidden="true" />
                          ) : undefined
                        }
                        style={{ justifyContent: "space-between" }}
                      />
                    ))}
                  </VStack>
                  <VStack
                    gap={2}
                    style={{
                      borderTop: "var(--border-width) solid var(--color-border)",
                      paddingTop: "var(--spacing-3)",
                    }}
                  >
                    <Text type="supporting" color="secondary">
                      {preferencesStorageUnavailable
                        ? "Preferences apply for this visit. Device storage is unavailable."
                        : "Preferences are remembered on this device."}
                    </Text>
                    <Button
                      label="Reset editor preferences"
                      variant="secondary"
                      size="sm"
                      onClick={() => {
                        setPreferences({ ...DEFAULT_EDITOR_PREFERENCES });
                        handleEditorThemeChange("ams-terminal");
                        closeSettings();
                      }}
                      style={{ alignSelf: "start" }}
                    />
                  </VStack>
                </VStack>
              </Card>
            )}
          </VStack>
          <Button
            label="Run"
            aria-label={`Run ${multiFile ? "workspace" : activeFileName} on sample tests`}
            variant="secondary"
            icon={isRunning ? <Spinner size="sm" /> : <Play size={14} aria-hidden="true" />}
            isDisabled={runDisabled}
            onClick={() => void triggerRun()}
            {...{
              title:
                judgingUnavailableReason ??
                "Runs your code against the sample tests only. Does not count toward your score.",
            }}
          />
          <Button
            label={teamSubmissionBlock ?? submitButton.label}
            aria-label={
              teamSubmissionBlock ??
              `${submitButton.label} ${multiFile ? "workspace" : activeFileName} for scoring`
            }
            variant="primary"
            icon={
              submitButton.icon === "spinner" ? (
                <Spinner size="sm" />
              ) : (
                <Send size={14} aria-hidden="true" />
              )
            }
            isDisabled={submitDisabled}
            onClick={handleSubmitSolution}
            // Room for "Submitting" and "Judging…", so that the buttons beside it stay in place:
            // icon, gap and padding, and the word, which grows with the size of the text.
            style={{ minWidth: "calc(var(--spacing-12) + 4.75rem)" }}
            // A held key repeats the click; a repeat is not a decision.
            onKeyDown={(event: { repeat: boolean; key: string; preventDefault: () => void }) => {
              if (event.repeat && (event.key === "Enter" || event.key === " "))
                event.preventDefault();
            }}
            {...{
              title:
                judgingUnavailableReason ??
                (isSubmitting
                  ? "Submitting…"
                  : !sessionId
                    ? "Waiting for your session…"
                    : isEditorEmpty
                      ? "Write some code to submit"
                      : "Submit your solution for scoring"),
            }}
          />
        </HStack>
      </HStack>

      {multiFile && (
        <HStack
          gap={2}
          align="center"
          wrap="wrap"
          paddingInline={4}
          paddingBlock={2}
          role="group"
          aria-label="Workspace files"
          style={{
            flexShrink: 0,
            maxHeight: "calc(var(--spacing-10) * 3)",
            overflowY: "auto",
            borderBottom: "var(--border-width) solid var(--color-border)",
          }}
        >
          {editorFiles.map((file) => (
            <Button
              key={file.id}
              size="sm"
              variant="ghost"
              label={file.name}
              aria-pressed={!activeReference && file.id === activeFileId}
              {...{ title: file.name }}
              style={{
                maxWidth: "min(100%, calc(var(--spacing-10) * 6))",
                background:
                  !activeReference && file.id === activeFileId
                    ? "var(--color-background-muted)"
                    : undefined,
              }}
              onClick={() => {
                setActiveReferencePath(null);
                setQuestionActiveFile((previous) => ({ ...previous, [currentQId]: file.id }));
              }}
            />
          ))}
          {referenceDocs.map((doc) => (
            <Button
              key={`reference:${doc.path}`}
              size="sm"
              variant="ghost"
              label={`${doc.path} · Reference`}
              aria-pressed={activeReferencePath === doc.path}
              {...{ title: `Organizer reference: ${doc.path}` }}
              style={{
                maxWidth: "min(100%, calc(var(--spacing-10) * 6))",
                background:
                  activeReferencePath === doc.path ? "var(--color-background-muted)" : undefined,
              }}
              onClick={() => setActiveReferencePath(doc.path)}
            />
          ))}
          {!readOnly && (
            <IconButton
              label="Add source file"
              icon={<Plus size={14} aria-hidden="true" />}
              size="sm"
              variant="secondary"
              onClick={() => {
                setNewFilePath("");
                setNewFileError(null);
                setNewFileOpen(true);
              }}
            />
          )}
          {!readOnly &&
            !activeReference &&
            activeFile &&
            editorFiles.length > 1 &&
            editorFiles.some(
              (file) => file.id !== activeFile.id && /\.(?:cpp|cc|cxx)$/i.test(file.name)
            ) && (
              <IconButton
                label={`Delete ${activeFile.name}`}
                icon={<Trash2 size={14} aria-hidden="true" />}
                size="sm"
                variant="secondary"
                onClick={() => setRemoveTarget(activeFile)}
              />
            )}
          {!readOnly &&
            !activeReference &&
            activeFile &&
            /\.(?:cpp|cc|cxx)$/i.test(activeFile.name) &&
            activeFile.name !== entrypoint && (
              <Button
                size="sm"
                variant="secondary"
                label="Set as entrypoint"
                onClick={() => onSetEntrypoint?.(activeFile.name)}
              />
            )}
          {entrypoint && (
            <Text type="supporting" color="secondary">
              Entrypoint: {entrypoint}
            </Text>
          )}
        </HStack>
      )}

      {teamRevisionWarning && (
        <Text type="supporting" style={{ padding: "var(--spacing-2)" }}>
          Submitting starts a new team revision. Your teammates keep their approval; yours clears,
          so mark your part done again.
        </Text>
      )}
      {/* Below the toolbar, so that Run and Submit keep their place while a notice comes and goes. */}
      <RoomNotices>
        {children}
        {judgingUnavailableReason && (
          <Banner
            status="warning"
            container="section"
            title={judgingUnavailableReason}
            role="status"
          />
        )}
        {submissionError && (
          <Banner
            status={submissionErrorStatus}
            container="section"
            title={submissionError}
            role="status"
          />
        )}
      </RoomNotices>

      {/* Keep the lazy editor at a stable position and pass through its original
          props: presentation changes must not remount CodeMirror or lose drafts. */}
      <EditorPane
        diagnosticNavigation={diagnosticNavigation}
        fileId={activeReference ? `reference:${activeReference.path}` : activeFileId}
        activeQ={activeQ}
        activeTab={displayedName}
        currentCode={activeReference?.content ?? currentCode}
        onCodeChange={activeReference ? () => {} : handleCodeChange}
        editorTheme={editorTheme}
        selectedLanguage={selectedLanguage}
        problemId={currentQId}
        readOnly={readOnly || Boolean(activeReference)}
        preferences={preferences}
      />
      {activeReference && (
        <Text type="supporting" color="secondary" style={{ padding: "var(--spacing-2)" }}>
          Organizer reference · Read only · Excluded from Run and Submit
        </Text>
      )}
      {!suspended && (
        <>
          <AccessDialog
            open={newFileOpen && !readOnly}
            onClose={() => setNewFileOpen(false)}
            title="Add source file"
            subtitle="Use a relative C++ source or header path."
            width="min(100%, calc(var(--spacing-10) * 12))"
            labelId="add-source-file-dialog"
            shouldRestoreFocus={shouldRestoreFocus}
          >
            <VStack gap={3}>
              <label htmlFor="new-source-path">
                <Text type="supporting">File path</Text>
              </label>
              <input
                id="new-source-path"
                value={newFilePath}
                onChange={(event) => setNewFilePath(event.target.value)}
                maxLength={160}
                autoFocus
                style={{
                  width: "100%",
                  color: "var(--color-text-primary)",
                  background: "var(--color-background-surface)",
                  border: "var(--border-width) solid var(--color-border)",
                  borderRadius: "var(--radius-element)",
                  padding: "var(--spacing-2)",
                }}
              />
              {newFileError && (
                <Text type="supporting" role="alert" color="secondary">
                  {newFileError}
                </Text>
              )}
              <HStack gap={2} justify="end">
                <Button label="Cancel" onClick={() => setNewFileOpen(false)} />
                <Button
                  label="Add file"
                  variant="primary"
                  onClick={() => {
                    const error = onAddFile?.(newFilePath) ?? null;
                    if (error) setNewFileError(error);
                    else {
                      setActiveReferencePath(null);
                      setNewFileOpen(false);
                    }
                  }}
                />
              </HStack>
            </VStack>
          </AccessDialog>
          <AccessDialog
            open={Boolean(removeTarget) && !readOnly}
            onClose={() => setRemoveTarget(null)}
            title={`Delete ${removeTarget?.name ?? "file"}?`}
            subtitle="This removes the file from your current workspace. You can restore it only from a saved copy."
            width="min(100%, calc(var(--spacing-10) * 12))"
            labelId="delete-source-file-dialog"
            shouldRestoreFocus={shouldRestoreFocus}
          >
            <HStack gap={2} justify="end">
              <Button label="Cancel" onClick={() => setRemoveTarget(null)} />
              <Button
                label="Delete file"
                variant="destructive"
                onClick={() => {
                  if (removeTarget) onRemoveFile?.(removeTarget.id);
                  setRemoveTarget(null);
                }}
              />
            </HStack>
          </AccessDialog>
          <AccessDialog
            open={resetOpen}
            onClose={() => setResetTarget(null)}
            title="Reset code to template?"
            subtitle="This replaces your code for the current question with its starter template. Your submissions and other questions are kept."
            width="min(100%, calc(var(--spacing-10) * 12))"
            labelId="reset-code-dialog"
            shouldRestoreFocus={shouldRestoreFocus}
          >
            <HStack gap={3} justify="end" wrap="wrap">
              <Button label="Cancel" onClick={() => setResetTarget(null)} />
              <Button
                label="Reset code"
                variant="destructive"
                onClick={() => {
                  if (!resetOpen) return;
                  handleResetCode();
                  setResetTarget(null);
                }}
              />
            </HStack>
          </AccessDialog>
        </>
      )}
    </VStack>
  );
}
