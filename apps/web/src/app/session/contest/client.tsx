"use client";
import { ThemeToggle } from "@/components/ThemeToggle";

import { supportsTeamDesktopWebView } from "@/lib/team-platform";

import {
  openAllowedClipboard,
  registerAllowedClipboard,
  resetAllowedClipboard,
} from "./clipboard-provenance";

import { formatSource } from "./format-code";
import { AnimatePresence, LazyMotion, domAnimation, m, useReducedMotion } from "framer-motion";

import { HelpRequestModal } from "@/components/HelpRequestModal";
import { ContestSponsor } from "@/components/ContestSponsor";
import { AppShell } from "@astryxdesign/core/AppShell";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text, Heading } from "@astryxdesign/core/Text";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { Dialog } from "@astryxdesign/core/Dialog";
import { AccessDialog } from "@/components/AccessDialog";
import { releaseDeviceControls, releaseRestoreStatus } from "@/lib/release-device-controls";
import { List, ListItem } from "@astryxdesign/core/List";
import { Spinner } from "@astryxdesign/core/Spinner";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { TextArea } from "@astryxdesign/core/TextArea";
import {
  canNavigateDiagnostic,
  firstCompilerError,
  type DiagnosticNavigation,
} from "./compiler-diagnostics";
import { ContestOverlay } from "./components/ContestOverlay";
import { KeptDraftNotice } from "./components/KeptDraftNotice";
import { SubmitReminder } from "./components/SubmitReminder";
import { problemLetter } from "./components/problem-letter";
import {
  NOT_AUTO_SUBMITTED,
  bestScore,
  classicMode,
  contestRules,
  outOf,
  readContestScoring,
} from "./classic-scoring";
import { WorkspaceControls } from "./components/WorkspaceControls";
import { WorkspaceResizeHandle } from "./components/WorkspaceResizeHandle";
import { boundedPercent, parseQuestionMarks } from "./workspace-preferences";
import { CONTEST_STYLES } from "./components/workspace-styles";

import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  memo,
  Fragment,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { fetchOrganizerOverrides, invoke, listen, type RestoreStatus } from "@ams/api-client";
import { useRouter, useSearchParams } from "next/navigation";
import { resolveApiBase } from "@/lib/api-base";
import {
  createTeamLobbyController,
  probeTeamRound,
  startTeamRoundProbeLoop,
  TEAM_CHOOSING_DETAIL,
  TEAM_CHOOSING_MESSAGE,
  TEAM_WRONG_CONTEST_MESSAGE,
  type LobbyState,
  type TeamRoundProbe,
} from "@/lib/team-lobby";
import {
  assignedWorkspaceLabel,
  teamWorkspaceAllowed,
  judgeWorkspaceAllowed,
  teamWorkspaceLabels,
  teamPartAccess,
  teamSubmissionBlock,
  finishReviewQuestions,
  workspaceAlreadyLoaded,
  type WorkspaceIdentity,
} from "./team-workspace-entry";
import { clearQueryCache, fetchJson, postJsonKeepalive } from "@/lib/api-client";
import { authHeaders, participantToken } from "@/lib/candidate-auth";
import { cameraSession, isTrackDelivering } from "@/lib/camera-session";
import { returnCameraVideo, showCamera, switchCamera, takeCameraVideo } from "@/lib/camera-preview";
import { startCameraPreview } from "@/lib/camera-readiness";
import { createPictureWatch } from "@/lib/camera-frame-progress";
import {
  INTERVAL_MS,
  captureFrame,
  firstPhotoNumber,
  holdPhoto,
  jitterOffset,
  sendEntryPhoto,
  sendHeldPhoto,
  type EntryPhoto,
  type HeldPhoto,
} from "@/lib/identity-photo";
import {
  drawForObjects,
  objectMonitorFailure,
  sampleObjects,
  type ObjectDetector,
} from "@/lib/object-watch";
import { loadBackgroundObjectDetector, ObjectMonitorLost } from "@/lib/object-watch-client";
import { createDetectorHold, type DetectorHold } from "@/lib/detector-hold";
import {
  createCameraRules,
  faceHidden,
  LOOK_AGAIN_MS,
  personWithin,
  QUICK_LOOK_MS,
} from "@/lib/camera-rules";
import { isGatingRelaxed } from "@/lib/gating";
import {
  loadPresenceDetector,
  samplePresence,
  PRESENCE_SAMPLE_MS,
  type Framing,
  type PresenceStatus,
  type PresenceDetector,
} from "@/lib/presence-monitor";
import { STORAGE_KEYS, finishedContestKey } from "@/constants/storage-keys";
import {
  CONTEST_EDITOR_THEMES,
  resolveLanguageBundle,
  type ContestEditorThemeId,
} from "./editor-pane";
import {
  attemptsForProblem,
  isPendingSubmissionStatus,
  isUiBlockingPending,
  judgingLockLeftMs,
  failedPollDelayMs,
  jittered,
  rateLimitWait,
  verdictPollDelayMs,
  submitRefusal,
  submitRetryDelayMs,
  isSubmitReceipt,
  earlierRowsNotice,
  keptKeyIsOld,
  SUBMIT_UNKNOWN_MESSAGE,
  SUBMIT_STALE_CONFIRM_MESSAGE,
  SUBMIT_SETTLE_MS,
  editorNote,
  heldKeyMessage,
  uncertainRowPresent,
  readRetryRecord,
  keptRetryRecord,
  replayDiffers,
  shownOutcome,
  submitMessageStatus,
  type SubmitMessageOutcome,
  replayArmed,
  sendableDraft,
  SUBMIT_SWITCHED_MESSAGE,
  SUBMIT_EARLIER_SETTLED_MESSAGE,
  signInCheckMessage,
  normalizeAttemptForRunResult,
  normalizeSubmissionVerdict,
  shouldAutoExpandAttempt,
  type RunAttempt,
  type RunVerdict,
  type SubmissionAttemptRecord,
} from "./submission-state";
import { memoryLabel } from "./memory-label";
import { classifyRunPollError, RUN_GONE_LABEL, RUN_GONE_MESSAGE } from "./run-poll-refusal";
import {
  isMathLoaded,
  loadMath,
  mathBeforePaper,
  parseDescription,
  splitProblemDescription,
  getAvailableProblemTabs,
  enhanceSampleBlocks,
  type ProblemSectionKey,
} from "./components/markdown";
import { VERDICT_COLORS, VERDICT_BG, VERDICT_BORDER } from "./components/verdict-styles";
import { firstFailedTest } from "./result-summary";
import {
  LANGUAGE_ID_MAP,
  toLanguageId,
  normalizeLanguageLabel,
  defaultCppStarter,
  defaultStarterFor,
  isPristineStarter,
  questionFileName,
  cpLanguageLabels,
  cpLanguageOption,
} from "./components/language";
import { type Question, type ContestMeta } from "./components/questions";
import { useFocusTrap } from "./components/hooks";
import { paperWaitCopy } from "./entry-wait";
import { BootScreen, ContestLoadErrorScreen, entryWaitPhase } from "./components/GateScreens";
import { teamRoundUnresolved, teamRoundWaitCopy } from "./team-entry-view";
import { finishLockNotice } from "./finish-lock";
import { escapeReachesPage, watchDialogEscape } from "./escape-ownership";
import { LockGraceToast, BlockedAppsOverlay } from "./components/BlockedOverlay";
import { KioskBanner } from "./components/KioskBanner";
import { FooterTrustStrip as FooterTrustStripView } from "./components/FooterTrustStrip";
import { footerCameraStatus } from "./camera-status";
import { createFocusLeave, type NativeWord } from "./focus-leave";
import {
  closeSignals,
  currentRun,
  endNativeWatchers,
  eventClock,
  flushNativeEvents,
  nativeStreamArmed,
  recordProctorSignal,
  setNativeStreamSession,
  setRun,
  stopNativeRecording,
  type NativeBridge,
} from "./proctor-signal";
import { createStaffEvents, type CheckRan } from "@/lib/staff-events";
import { couldNotLook } from "@/lib/program-scan";
import { createAllowances, DISPLAY_NOTE_ONLY, type Allowances } from "@/lib/contest-allowances";
import { createSessionReopener, reopenNotice, type ReopenState } from "./session-reopen";
import { scheduleAutoFinish } from "./auto-finish";
import { createBlockedAppIncidents, keepSameList, type ProgramScan } from "./blocked-app-incidents";
import { TopBar as TopBarView } from "./components/TopBar";
import { startDisconnectGrace } from "./disconnect-grace";
import { QuestionRail } from "./components/QuestionRail";
import { ProblemPane } from "./components/ProblemPane";
import { EditorPanel, type EditorFile } from "./components/EditorPanel";
import { TerminalPanel as TerminalPanelView } from "./components/TerminalPanel";
import { CameraTile as CameraTileView } from "./components/CameraTile";
import dynamic from "next/dynamic";

// Voice is optional, Windows/Linux desktop media UI. Keep its engine and controls out
// of the contest's initial JS; the component still owns auth/media teardown.
const TeamLobby = dynamic(
  () => import("./components/TeamLobby").then((module) => module.TeamLobby),
  { ssr: false }
);
const TeamLobbyMembers = dynamic(
  () => import("./components/TeamLobby").then((module) => module.TeamLobbyMembers),
  { ssr: false }
);
// Mounted on the first "Ask docs" only, so it is not part of the entry load.
const AssistantPanel = lazyPanel("documentation assistant", () =>
  import("./components/AssistantPanel").then((module) => module.AssistantPanel)
);
// Mounted when it is first opened, so not part of the entry load either.
const ReferencePanel = lazyPanel("documentation", () =>
  import("./components/ReferencePanel").then((module) => module.ReferencePanel)
);
const TeamWorkspacePanel = dynamic(() => import("./components/TeamWorkspacePanel"), { ssr: false });
const JudgeWorkspacePanel = dynamic(() => import("./components/JudgeWorkspacePanel"), {
  ssr: false,
});
const TeamActivityNotices = dynamic(
  () => import("./components/TeamActivityNotices").then((m) => m.TeamActivityNotices),
  { ssr: false }
);
const TeamVoiceControls = dynamic(
  () => import("./components/TeamVoiceControls").then((module) => module.TeamVoiceControls),
  { ssr: false }
);
import { lazyPanel } from "./components/lazy-panel";
import { deriveSaveIndicator } from "./save-indicator";
import { getSnapshot as getAppThemeSnapshot, useTheme } from "@/lib/theme";
import {
  connectionDraftAssurance,
  draftStatus,
  requestFinish,
  finishReceiptView,
  type SourceSnapshot,
} from "./contest-confidence";
import { deriveSubmitButton } from "./submit-button";
import {
  DRAFT_BACKUP_MS,
  bufferFingerprint,
  createLastSave,
  createDraftSaveQueue,
  indexAfterReload,
  restorePaper,
  type ScreenDraft,
  skipsDraftBackup,
  stopsDraftBackup,
} from "./draft-workspace";
import { readReferenceSheet } from "./reference-sheet";
import {
  isFirstEntry,
  loadContestPaper,
  loadWholePaper,
  patiently,
  type PaperProgress,
} from "./load-contest-problems";
import { readStart, startWaitMs } from "./start-slot";
import {
  clearSetupHandoff,
  createSetupHandoffValidator,
  readSetupHandoff,
} from "../onboarding/setup-handoff";
import { getOrCreateDeviceId } from "../onboarding/support";
import {
  type Announcement,
  nextToShow,
  readAnnouncements,
  rememberAck,
  shouldFetch,
} from "./announcements";
import { AnnouncementOverlay } from "./components/AnnouncementOverlay";
import {
  releaseCandidateQuestionAssets,
  type ProjectionAsset,
} from "./candidate-question-projection";
import {
  expectRejudge,
  mergeAttemptTestResults,
  sameAttempts,
  newSubmissionHistory,
  refreshPendingSubmissions,
  refreshSubmissionHistory,
  toAttemptRecords,
  type SubmissionHistory,
} from "./attempt-adapter";
import {
  flush as flushViolationQueue,
  flushBeforeExit as flushViolationsBeforeExit,
  currentSession as currentViolationSession,
  pendingCount as pendingViolationCount,
  enqueueFor as enqueueViolationFor,
  setActiveSession as setViolationSession,
} from "@/lib/violation-queue";
import {
  activeContent,
  clear as clearAnswerBuffer,
  dropNewestKept as dropNewestKeptDraft,
  keep as keepDraft,
  keepWouldDrop,
  read as readAnswerBuffer,
  readKept as readKeptDraft,
  swapKept as swapKeptDraft,
  write as writeAnswerBuffer,
  type BufferedAnswer,
  type ServerDraft,
  type KeptAnswer,
} from "./answer-buffer";
import {
  clearSettledDrafts,
  finalDrafts,
  finalDraftText,
  isStarterCopy,
  knownOnServer,
} from "./settled-drafts";
import {
  DRAFT_LIST_WAIT_MS,
  DRAFT_LIST_WAIT_SPARE_MS,
  DraftSync,
  MISSED_LIST_MS,
  answerWithin,
} from "./draft-sync";
import { AUTH_RECHECK_MS, onUnauthorized } from "./auth-loss";
import { createRetryStore } from "./retry-store";
import { attemptLimitError, runCooldownMessage } from "./attempt-limits";
import {
  MAX_SOURCE_FILES,
  isCompilationUnit,
  sourcePathError,
  sourceWorkspaceError,
  workspaceFingerprint,
  workspaceFromFiles,
} from "./source-workspace";
import {
  AUTO_FINISH_AFTER_BELL_MS,
  bellNotice,
  isBell,
  paperIsOpen,
  type ClockPhase,
  type ClockSnapshot,
} from "./session-clock";
import {
  connectionLevel,
  heartbeatRetryMs,
  initialHeartbeatState,
  onFailure as onHeartbeatFailure,
  onSuccess as onHeartbeatSuccess,
} from "@/lib/heartbeat-policy";
import { repeatInSlot } from "@/lib/repeat-in-slot";
import {
  ProctorApiError,
  authGeneration,
  currentParticipantUid,
  subscribeAuthChanges,
  acknowledgeAnnouncement,
  getPublishedReferenceSheet,
  getRun,
  getSession,
  startSession,
  heartbeat,
  listAnnouncements,
  listContests,
  listDrafts,
  listMySubmissions,
  SUBMISSION_HISTORY_LIMIT,
  saveDraft,
  type Draft,
  type ProctorSession,
  run as runAgainstSamples,
  serverNow,
  newIdempotencyKey,
  submit as submitSolution,
  storedDeviceId,
  uploadIdentityPhoto,
} from "@/lib/proctor-api";
import { endParticipantSession, markSessionOwner } from "@/lib/participant-exit";
import { Info, ShieldCheck, Shield, Wifi, WifiOff, Save } from "lucide-react";
import { rememberLoginNotice } from "@/lib/login-notice";
import {
  MAX_CUSTOM_CASES,
  type CustomCase,
  type SentCase,
  canRun as canRunCustom,
  newCase,
  toWire,
} from "./custom-cases";

const SUPPORT_CATEGORIES = [
  { value: "camera_not_detected", label: "Camera not detected" },
  { value: "internet_unstable", label: "Internet unstable" },
  { value: "app_crashed", label: "App crashed" },
  { value: "fullscreen_issue", label: "Fullscreen issue" },
  { value: "audio_issue", label: "Audio issue" },
  { value: "submission_issue", label: "Submission issue" },
  { value: "other", label: "Other issue" },
];

const API_URL = resolveApiBase();
const ACTIVE_SESSION_KEY = STORAGE_KEYS.ACTIVE_SESSION;
const MOVED_SESSION_HOME = "/home?handoff=complete";
const EDITOR_THEME_KEY = "ams_contest_editor_theme";
const ASSISTANT_WIDTH_KEY = "ams_contest_assistant_width";
// Wide enough to read answers and code side by side with the editor.
const ASSISTANT_MAX_WIDTH = 60;
const PROBLEM_SPLIT_WIDTH_KEY = "ams_contest_problem_split_width";
const DEFAULT_EDITOR_THEME: ContestEditorThemeId = "ams-terminal";

// Autosave delay policy lives in ./autosave-timing (computeAutosaveDelayMs).
// Caps the interactive submit request so it cannot hang unbounded. 10s is
// comfortably above warm latency and well below "hung". Draft saving no longer
// uses this: it is a local write that cannot time out.
const SAVE_TIMEOUT_MS = 10_000;
// Automatic reloads after a retryable load failure (prestart 409, timeout,
// unreachable). Backoff doubles from 2 s to a 15 s cap; after this many the
// gate keeps its Retry button and stops polling on its own.
const MAX_AUTO_LOAD_RETRIES = 20;

// Below every revision that a heartbeat reports: the paper on screen misses a
// correction, so the next one loads it again.
const PAPER_OUTDATED = -1;

// A camera that another program holds is free again when that program ends, and
// no event says so.
const CAMERA_RETRY_MS = 30_000;

// Where a proctoring signal goes: see `recordProctorSignal`.
// The session is read when the signal is raised: a late fallback still goes
// to that session, never to whichever is active by then.
const signalDeps = () => ({
  bridge: window.__TAURI__,
  session: currentViolationSession(),
  enqueue: enqueueViolationFor,
});
const PROGRAM_SCAN_MS = 5_000;
// One incident is one start and one end for staff, however often we look.
const staffEvents = createStaffEvents({
  now: eventClock,
  ready: () => currentViolationSession() !== null,
  // How often this page looks.
  checks: {
    camera: PRESENCE_SAMPLE_MS,
    face: PRESENCE_SAMPLE_MS,
    phone: PRESENCE_SAMPLE_MS,
    photos: INTERVAL_MS,
    displays: 10_000,
    programs: PROGRAM_SCAN_MS,
  },
  record: ({ sentence, ...event }) =>
    recordProctorSignal({ ...event, detail: sentence }, signalDeps()),
});

/** What the desktop side says about its own checks. Versions without that answer
 * leave all of it to the page. */
async function askNativeCoverage(core: NativeBridge["core"]): Promise<CheckRan[]> {
  const answer = await withTimeout(core.invoke("get_check_coverage"), 1000, "No answer").catch(
    () => null
  );
  return Array.isArray(answer) ? (answer as CheckRan[]) : [];
}

/** Storage can be switched off; then only this page knows. */
function ownStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// A page that loads again goes on counting. This storage ends with the app, as
// the run does.
const COVERAGE_KEY = "ams_check_coverage";
function openCoverage(store: Storage, session: string): void {
  let before = {};
  try {
    const kept = JSON.parse(store.getItem(COVERAGE_KEY) ?? "null");
    if (kept?.session === session) {
      setRun(kept.run);
      before = kept.totals;
    }
  } catch {
    // It counts from here.
  }
  staffEvents.openExam(session, before);
}
function keepCoverage(store: Storage, session: string): void {
  try {
    store.setItem(
      COVERAGE_KEY,
      JSON.stringify({ session, run: currentRun(), totals: staffEvents.totals() })
    );
  } catch {
    // Only a page that loads again would need it.
  }
}

/** Why there is no camera, from what the candidate is told about it. */
function cameraFailureReason(error: string | null): string {
  if (!error) return "start_failed";
  if (error.includes("denied")) return "permission_missing";
  if (error.includes("in this environment")) return "not_supported";
  return /No camera|disconnected|Reconnect/.test(error) ? "device_missing" : "start_failed";
}

function isContestEditorTheme(value: string | null): value is ContestEditorThemeId {
  return Boolean(value && CONTEST_EDITOR_THEMES.some((theme) => theme.id === value));
}

// Cmd shortcuts that leave the exam or open system UI. Mirrors the native key
// tap in platform-rs; every other Cmd combo (copy, paste, undo, find, select
// all...) must reach the editor. `code` is used because Shift changes `key`.
function isBlockedCmdShortcut(e: KeyboardEvent): boolean {
  // macOS: Quit, Close, Hide and Minimize go by the letter typed. On AZERTY or
  // Dvorak "q" is not on KeyQ, and KeyQ / KeyW type "a" / "z" on AZERTY, whose
  // Cmd+A and Cmd+Z must reach the editor.
  const letter =
    /^Mac/i.test(navigator.platform) && /^[a-z]$/i.test(e.key) ? e.key.toLowerCase() : null;
  if (letter) {
    if (["q", "w", "h", "m"].includes(letter)) return true;
  } else if (["KeyQ", "KeyW", "KeyH", "KeyM"].includes(e.code)) {
    return true;
  }
  if (["Tab", "Backquote", "Space"].includes(e.code)) return true;
  if (e.altKey && ["Escape", "KeyD", "KeyI", "KeyJ", "KeyU"].includes(e.code)) return true;
  if (e.shiftKey && ["Digit3", "Digit4", "Digit5", "Digit6"].includes(e.code)) return true;
  return e.ctrlKey && e.code === "KeyF";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

type StoredSession = { id: string; contest_id: string };

/** The session onboarding created, if this device has one.
 *
 * Tolerant of junk: a half-written or hand-edited entry is treated as absent,
 * which routes the candidate back through onboarding rather than throwing
 * inside the bootstrap.
 */
function readStoredSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(ACTIVE_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (!parsed?.id || !parsed?.contest_id) return null;
    return { id: parsed.id, contest_id: parsed.contest_id };
  } catch {
    return null;
  }
}

declare global {
  interface Window {
    __TAURI__?: {
      core: { invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
      window: {
        availableMonitors: () => Promise<
          Array<{
            name: string | null;
            position: { x: number; y: number };
            size: { width: number; height: number };
            scaleFactor: number;
          }>
        >;
        getCurrentWindow: () => {
          close: () => Promise<void>;
          setFullscreen: (v: boolean) => Promise<void>;
          /** macOS: full-screen without a Space of its own. Elsewhere the same as setFullscreen. */
          setSimpleFullscreen: (v: boolean) => Promise<void>;
          isFullscreen: () => Promise<boolean>;
          setAlwaysOnTop: (v: boolean) => Promise<void>;
          setDecorations: (v: boolean) => Promise<void>;
          setResizable: (v: boolean) => Promise<void>;
        };
      };
    };
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise
      .then(resolve)
      .catch(reject)
      .finally(() => clearTimeout(timer));
  });
}

function isVideoRendering(video: HTMLVideoElement): boolean {
  return video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth > 0;
}

async function attachVideoStream(video: HTMLVideoElement, stream: MediaStream): Promise<boolean> {
  try {
    // WebKit can leave play() pending. The shared preview path starts playback
    // without awaiting it and proves a decoded frame within this deadline.
    await startCameraPreview(video, stream, 3000);
    return isVideoRendering(video);
  } catch {
    return false;
  }
}

const RecoveryBannerRegion = m.create(VStack);
const LOBBY_UNKNOWN: LobbyState = {
  board: null,
  status: "loading",
  pending: false,
  error: null,
  sampledAt: 0,
};

// Constants, so that a panel sees at each render the same thing as before.
const NO_CASES: CustomCase[] = [];
const RUN_PROGRESS_STEPS = ["Queued", "Judging", "Result"];
const footerStatusDot = (color: string) => (
  <VStack
    as="span"
    aria-hidden="true"
    style={{
      display: "inline-block",
      width: "var(--spacing-1-5, var(--spacing-2))",
      height: "var(--spacing-1-5, var(--spacing-2))",
      borderRadius: "50%",
      background: color,
    }}
  />
);
// Drawn only when something they show has changed. Wrapped here and not in their
// files, whose tests load them with a stand-in for React that has no `memo`.
const TopBar = memo(TopBarView);
const TerminalPanel = memo(TerminalPanelView);
const CameraTile = memo(CameraTileView);
const FooterTrustStrip = memo(FooterTrustStripView);

/** The same function for the room's life; it always runs the newest `handler`. */
function useStableCallback<A extends unknown[], R>(handler: (...args: A) => R): (...args: A) => R {
  const latest = useRef(handler);
  latest.current = handler;
  return useCallback((...args: A) => latest.current(...args), []);
}

export default function ContestPageClient() {
  const reduceMotion = useReducedMotion();
  const router = useRouter();
  const searchParams = useSearchParams();
  const contestId = searchParams?.get("contestId") ?? "";
  const isDryRun = (searchParams?.get("mode") ?? "") === "dry-run";

  // Completion, exact server authorization, then the native lockdown gate.
  // An existing early-created session or engaged lock alone grants no entry.
  const [lockGate, setLockGate] = useState<"checking" | "ok" | "redirecting">("checking");
  const setupValidatorRef = useRef(createSetupHandoffValidator());
  const setupContextRef = useRef<{
    contestId: string;
    generation: number;
    token: string;
    isCurrent: () => boolean;
  } | null>(null);
  const entryReady =
    lockGate === "ok" &&
    setupContextRef.current?.contestId === contestId &&
    setupContextRef.current.generation === authGeneration() &&
    setupContextRef.current.token === (participantToken() ?? "") &&
    setupContextRef.current.isCurrent();

  const desktopTeamRoom =
    entryReady &&
    !isDryRun &&
    typeof window !== "undefined" &&
    supportsTeamDesktopWebView(Boolean(window.__TAURI__), navigator.platform, navigator.userAgent);
  const [lobbyState, setLobbyState] = useState<LobbyState>(LOBBY_UNKNOWN);
  // The entry reply of a first entry that setup knows to be solo. It stands in
  // for the session read, and for the team check until the one-request paper,
  // which the server refuses for a team round, has confirmed it.
  const [entryReply, setEntryReply] = useState<ProctorSession | null>(null);
  // The last thing the server said about this session, on the monotonic clock.
  const lastReplyRef = useRef<{ live: ProctorSession; at: number } | null>(null);
  const lobbyController = useRef<ReturnType<typeof createTeamLobbyController> | null>(null);
  const [cameraVoiceTarget, setCameraVoiceTarget] = useState<HTMLDivElement | null>(null);
  const [voiceFooterTarget, setVoiceFooterTarget] = useState<HTMLDivElement | null>(null);
  const [lobbyVoiceTarget, setLobbyVoiceTarget] = useState<HTMLElement | null>(null);
  const [lobbyMembersTarget, setLobbyMembersTarget] = useState<HTMLElement | null>(null);
  const [voiceMembersReady, setVoiceMembersReady] = useState(false);
  const [enteredTeamPart, setEnteredTeamPart] = useState(false);
  const loadedTeamWorkspace = useRef<WorkspaceIdentity | null>(null);
  const paperAssets = useRef<string[]>([]);
  // Images that came after the room had opened, by problem: all it has by now.
  // Never put them into `questions`: a new list there restarts the draft backup.
  const [lateImages, setLateImages] = useState<Record<string, ProjectionAsset[]>>({});
  const [imagesPending, setImagesPending] = useState<string[]>([]);
  useEffect(
    () => () => {
      releaseCandidateQuestionAssets(paperAssets.current);
      paperAssets.current = [];
      loadedTeamWorkspace.current = null;
    },
    [contestId, entryReady]
  );
  useEffect(() => {
    setEnteredTeamPart(false);
    if (!desktopTeamRoom) return;
    const stored = readStoredSession();
    if (stored?.contest_id === contestId) setSessionId(stored.id);
    if (entryReply) return;
    const generation = authGeneration();
    const token = participantToken();
    const controller = createTeamLobbyController({
      apiBase: API_URL,
      contestUid: contestId,
      headers: authHeaders,
      hidden: () => document.hidden,
      onState: (state) => {
        if (generation === authGeneration() && token === participantToken()) setLobbyState(state);
      },
    });
    lobbyController.current = controller;
    const stop = subscribeAuthChanges(() => controller.stop());
    const visible = () => {
      if (!document.hidden) controller.refresh();
    };
    document.addEventListener("visibilitychange", visible);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", visible);
      controller.stop();
      lobbyController.current = null;
    };
  }, [desktopTeamRoom, contestId, entryReply]);
  // A native client that cannot run team rooms (e.g. Linux ARM) must learn
  // whether this is a team round before it loads any paper, so a team round
  // never opens as a solo workspace showing every part (#314).
  const nativeTeamUnsupported =
    entryReady &&
    !isDryRun &&
    typeof window !== "undefined" &&
    Boolean(window.__TAURI__) &&
    !supportsTeamDesktopWebView(Boolean(window.__TAURI__), navigator.platform, navigator.userAgent);
  const [teamProbe, setTeamProbe] = useState<{
    contestId: string;
    generation: number;
    token: string | null;
    result: Exclude<TeamRoundProbe, "error">;
  } | null>(null);
  // Bumped to discard a non-solo pass and probe again before any paper fetch.
  const [teamProbeRound, setTeamProbeRound] = useState(0);
  // Consecutive defer passes that re-probed after a good session, per contest
  // and identity. Capped so a refusal the session read ignores cannot keep the
  // boot screen up forever.
  const teamDeferPassesRef = useRef<{ identity: string; count: number } | null>(null);
  // Never apply a result from another contest or another signed-in identity.
  const teamProbeResult =
    teamProbe &&
    teamProbe.contestId === contestId &&
    teamProbe.generation === authGeneration() &&
    teamProbe.token === participantToken()
      ? teamProbe.result
      : null;
  useEffect(() => {
    if (!nativeTeamUnsupported || !contestId) return;
    const generation = authGeneration();
    const token = participantToken();
    // Unknown is never solo: the loop keeps the boot screen and retries, and a
    // re-probe after a non-solo pass waits first (see startTeamRoundProbeLoop).
    const stop = startTeamRoundProbeLoop({
      round: teamProbeRound,
      probe: (signal) =>
        probeTeamRound({
          apiBase: API_URL,
          contestUid: contestId,
          headers: authHeaders(),
          signal,
        }),
      // Never apply a result fetched for another signed-in identity.
      isCurrent: () => generation === authGeneration() && token === participantToken(),
      onResult: (result) => setTeamProbe({ contestId, generation, token, result }),
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle),
      random: Math.random,
    });
    const unsubscribe = subscribeAuthChanges(stop);
    return () => {
      unsubscribe();
      stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeTeamUnsupported, contestId, teamProbeRound]);
  const teamOwnLabel = assignedWorkspaceLabel(lobbyState);
  const teamWorkspaceReady = teamWorkspaceAllowed(lobbyState, enteredTeamPart);
  // A token for another contest never shows the lobby: the paper-load effect
  // shows the sign-in-again screen instead (#326).
  const showTeamLobby =
    desktopTeamRoom && !teamWorkspaceReady && lobbyState.status !== "wrong-contest";

  const [contest, setContest] = useState<ContestMeta | null>(null);
  const activeContestIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeContestIdRef.current = contest?.id ?? null;
  }, [contest?.id]);
  // The server's own view of where we are in the contest window. Outranks any
  // deadline arithmetic done here, see `isBell`.
  const [contestPhase, setContestPhase] = useState<ClockPhase>("running");
  // True once the contest is over. The editor goes read-only and Run/Submit
  // stop; nothing is auto-submitted.
  const [bellRung, setBellRung] = useState(false);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [activeQ, setActiveQ] = useState(0);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [questionFiles, setQuestionFiles] = useState<Record<string, EditorFile[]>>({});
  const [questionActiveFile, setQuestionActiveFile] = useState<Record<string, string>>({});
  const [questionEntrypoints, setQuestionEntrypoints] = useState<Record<string, string>>({});
  const { theme: appTheme } = useTheme();
  const [editorThemeOverride, setEditorThemeOverride] = useState<ContestEditorThemeId | null>(null);
  const editorTheme =
    editorThemeOverride ?? (appTheme === "light" ? "monaco-light" : DEFAULT_EDITOR_THEME);
  const [themeMenuOpen, setThemeMenuOpen] = useState(false);
  const [selectedLanguage, setSelectedLanguage] = useState("C++17");
  const [problemPaneWidth, setProblemPaneWidth] = useState(35);
  const [assistantWidth, setAssistantWidth] = useState(24);
  const [outputHeightPercent, setOutputHeightPercent] = useState(34);
  const [editorFocused, setEditorFocused] = useState(false);
  const [markedQuestionIds, setMarkedQuestionIds] = useState<string[]>([]);
  const previousLayoutRef = useRef({ sidebarCollapsed: false, terminalCollapsed: false });
  const [diagnosticNavigation, setDiagnosticNavigation] = useState<DiagnosticNavigation | null>(
    null
  );
  const runQuestionKey = `${sessionId ?? ""}:${questions[activeQ]?.id ?? ""}`;
  type RunSourceSnapshot = SourceSnapshot & {
    questionId: string;
    fileId: string;
    filename: string;
    problemTitle?: string;
    workspaceFingerprint?: string;
    /** The custom cases this run was given (B-14). */
    cases?: SentCase[];
  };
  const [runSources, setRunSources] = useState<
    Record<string, Partial<Record<"all" | "custom", RunSourceSnapshot | null>>>
  >({});
  const setRunSourceSnapshot = (snapshot: RunSourceSnapshot | null, mode: "all" | "custom") =>
    setRunSources((previous) => ({
      ...previous,
      [runQuestionKey]: { ...previous[runQuestionKey], [mode]: snapshot },
    }));
  const [problemTab, setProblemTab] = useState<ProblemSectionKey>("statement");
  // A sample run and a custom run are two different questions, so they keep
  // two different answers. They used to share one set of slots with `runMode`
  // saying who wrote last, which meant running custom cases destroyed the
  // sample results sitting in the other tab, and vice versa -- the two tabs
  // were a single value drawn twice.
  //
  // `isRunning` stays shared on purpose: the API enforces
  // RUN_COOLDOWN_SECONDS, so letting both start at once only earns a 429.
  type RunSlice = {
    result: RunAttempt | null;
    attemptId: string | null;
    error: string | null;
    /** Heading for `error` when "Run didn’t start" would be untrue. */
    errorLabel?: string | null;
    timedOut: boolean;
  };
  const EMPTY_RUN: RunSlice = { result: null, attemptId: null, error: null, timedOut: false };
  type RunSlices = Record<"all" | "custom", RunSlice>;
  const [questionRuns, setQuestionRuns] = useState<Record<string, RunSlices>>({});
  // One object for the room's life: a problem without a run is not news.
  const [EMPTY_RUNS] = useState<RunSlices>({ all: EMPTY_RUN, custom: EMPTY_RUN });
  const runSlices = questionRuns[runQuestionKey] ?? EMPTY_RUNS;
  const setRunSlices = (update: (previous: RunSlices) => RunSlices) =>
    setQuestionRuns((previous) => ({
      ...previous,
      [runQuestionKey]: update(previous[runQuestionKey] ?? { all: EMPTY_RUN, custom: EMPTY_RUN }),
    }));
  const patchRun = useCallback(
    (mode: "all" | "custom", patch: Partial<RunSlice>) => {
      setRunSlices((prev) => ({ ...prev, [mode]: { ...prev[mode], ...patch } }));
    },
    [runQuestionKey]
  );
  const [isRunning, setIsRunning] = useState(false);
  const [runningQuestionKey, setRunningQuestionKey] = useState<string | null>(null);
  const [questionRunModes, setQuestionRunModes] = useState<Record<string, "all" | "custom">>({});
  const runMode = questionRunModes[runQuestionKey] ?? "all";
  const runSourceSnapshot = runSources[runQuestionKey]?.[runMode] ?? null;
  const setRunMode = (mode: "all" | "custom") => {
    setRunningQuestionKey(runQuestionKey);
    setQuestionRunModes((previous) => ({ ...previous, [runQuestionKey]: mode }));
  };
  // What the lifecycle code means by "the run": whichever kind started last.
  // Display picks its own slice by tab -- see TerminalPanel.
  const runResult = runSlices[runMode].result;
  const runResultAttemptId = runSlices[runMode].attemptId;
  const runError = runSlices[runMode].error;
  const runTimedOut = runSlices[runMode].timedOut;
  // Set when the judge hasn't returned a verdict within the polling window, the
  // submission is still queued (distinct from a hard connection error).
  // The candidate's own cases, per question. Local only, exactly like the
  // code itself -- there is no server copy of a draft any more, and a test
  // case someone typed is no more worth persisting than the code it tests.
  const [questionCustomCases, setQuestionCustomCases] = useState<Record<string, CustomCase[]>>({});
  const [loading, setLoading] = useState(true);
  // What the organizers have told this contest, and which of it this
  // candidate has not yet read. `seenRevision` is the integer the heartbeat
  // carries; the text is fetched only when it moves.
  const [announcements, setAnnouncements] = useState<Announcement[]>([]);
  const [ackBusy, setAckBusy] = useState(false);
  const seenRevisionRef = useRef(0);
  const announcementFetchInFlightRef = useRef(false);
  // How long entry has been waiting, so the boot screen can say something
  // true about it. Ticks only while `loading` holds, and stops the moment
  // the workspace mounts -- a timer left running behind the contest would
  // re-render the editor every second for nothing.
  const [bootWaitedMs, setBootWaitedMs] = useState(0);

  useEffect(() => {
    setPaperWait(null);
    if (!loading) return;
    const startedAt = Date.now();
    const timer = setInterval(() => setBootWaitedMs(Date.now() - startedAt), 1_000);
    return () => clearInterval(timer);
  }, [loading]);
  // Set from the wait before the first request until the paper is in.
  const [paperWait, setPaperWait] = useState<{ progress: PaperProgress | null } | null>(null);
  // The server does not offer the one-request paper: not asked twice.
  const wholePaperGoneRef = useRef(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Bumped to re-run the load effect: by the backoff timer, or by Retry.
  const [loadAttempt, setLoadAttempt] = useState(0);
  // How often a corrected paper has replaced one with judged attempts.
  const [paperCorrections, setPaperCorrections] = useState(0);
  const [loadRetryable, setLoadRetryable] = useState(false);
  const autoLoadRetriesRef = useRef(0);
  // When an unconfirmed 401 arrived; see `auth-loss.ts`. Shared by the loader
  // and the heartbeat so either can confirm what the other first saw.
  const unauthorizedAtRef = useRef<number | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState(false);
  const latestActiveDraftRef = useRef<{
    sessionId: string | null;
    questionId: string;
    fileId: string;
    source: string;
    language: string;
    files: EditorFile[];
    entrypoint?: string;
  } | null>(null);
  const screenDraftRef = useRef<(id: string) => ScreenDraft | null>(() => null);
  // Bumped on a failed save so the debounced autosave effect re-arms and retries
  // even when the candidate has stopped typing (e.g. a transient network blip).
  const [saveRetryNonce, setSaveRetryNonce] = useState(0);
  // Consecutive failed-save count, drives the exponential backoff in the autosave
  // In-flight guards so double-clicks / rapid retries can't fire a second POST to
  // /submissions while one is already pending (prevents duplicate QUEUED rows).
  const runInFlightRef = useRef(false);
  const runVisitRef = useRef(0);
  // True when the initial draft load failed. The autosave path re-seeds its
  // revision from the server's reply instead of assuming it starts at zero.
  // Problems whose editor was opened from this device's local buffer rather
  // than the server's draft, so the candidate can be told.
  const [restoredFromDevice, setRestoredFromDevice] = useState<string[]>([]);
  // Code this device held that a restore did not open (see `keep`).
  const [keptDrafts, setKeptDrafts] = useState<
    Record<string, KeptAnswer & { restoreFailed?: boolean; listFull?: boolean }>
  >({});
  // The kept copy whose notice the candidate put away, per problem (nothing
  // discarded). A copy offered later is another object: its notice shows.
  const [hiddenKeptNotices, setHiddenKeptNotices] = useState<Record<string, unknown>>({});
  // Problems whose losing text could not be stored aside: it lives only in
  // `keptDrafts`, so nothing writes or backs up the problem until the
  // candidate restores or dismisses it.
  const heldDraftsRef = useRef<Set<string>>(new Set());
  // What this device knows of the server's drafts, and whether it may write
  // there. Not state: it is read and changed inside the save paths and must
  // never cause a render.
  const [draftSync] = useState(() => new DraftSync());
  // The server's drafts could not be read, and this device has no code of the
  // session: the candidate has to know why the editor shows the starter.
  const [earlierCodeUnread, setEarlierCodeUnread] = useState(false);
  // Problems whose latest local write failed (quota, blocked storage). Their
  // only copy is the in-memory editor. The ref is read by the finish path,
  // which runs after awaits and would otherwise see a stale closure.
  const [unsavedOnDevice, setUnsavedOnDevice] = useState<string[]>([]);
  const unsavedOnDeviceRef = useRef<string[]>([]);
  // Copies removed once the session was over (`session:problem`). The room can
  // stay open behind the receipt for hours, and the bell or a connection that
  // returns saves once more: that must not bring a removed copy back.
  const settledDraftsRef = useRef(new Set<string>());
  const draftBackupFlightRef = useRef(false);
  // The backup pass now running, and the last one before a finish (set by the
  // backup effect; see `createLastSave`).
  const draftBackupPassRef = useRef<Promise<void>>(Promise.resolve());
  const lastDraftSaveRef = useRef<(isOver: () => boolean) => Promise<void>>(async () => {});
  // `resume_count` when this device last heard of its session.
  const resumeCountRef = useRef<number | undefined>(undefined);
  const submitInFlightRef = useRef(false);
  // Which press holds the in-flight flag: only that press releases it.
  const submitPressRef = useRef(0);
  // Retain an unacknowledged request only for retries of its exact payload.
  const submitKeyRef = useRef<{
    sessionId: string;
    problemLabel: string;
    language: string;
    source: string;
    sourceFiles?: { path: string; content: string }[];
    entrypoint?: string;
    compilationUnits?: string[];
    idempotencyKey: string;
    /** Server time of the first and the latest send, and the rows the problem
     * had when the key was minted. See `uncertainRowPresent`. */
    sentAt?: number;
    lastSentAt?: number;
    before?: string[];
  } | null>(null);
  const acknowledgedSubmitKeysRef = useRef<Record<string, string>>({});
  const [retryStore] = useState(() => createRetryStore());
  // Problems whose earlier submissions on the server were pointed out, and
  // when (monotonic clock), because this device could not keep track of them.
  const earlierRowsShownRef = useRef<Record<string, number>>({});
  // The kept key whose earlier code the candidate was told would be re-sent,
  // and when (monotonic clock): presses within a second of that are ignored, so
  // a double click cannot skip the announcement. `armedReplay` is the problem
  // whose Submit button says what the next press sends.
  const staleReplayConfirmedRef = useRef<{ key: string; at: number } | null>(null);
  const [armedReplay, setArmedReplay] = useState<string | null>(null);
  // Guards finish/teardown against duplicate clicks and submissions during exit.
  // Failed acknowledgements reset it so the candidate can explicitly retry.
  const exitInFlightRef = useRef(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Non-blocking warning surfaced after the candidate has been unlocked/exited but
  // we could NOT confirm the final save/submit landed (their work is buffered
  // locally). The exit teardown still runs: they are never trapped.
  const [submitWarning, setSubmitWarning] = useState<string | null>(null);
  const [submitConfirm, setSubmitConfirm] = useState(false);
  const [leaveConfirm, setLeaveConfirm] = useState(false);
  const [leaveDraftSaved, setLeaveDraftSaved] = useState(false);
  const leavingWorkspaceRef = useRef(false);
  const [proctoringOk, setProctoringOk] = useState(true);
  // Drives the full-screen soft-block/grace-period ONLY, a cheap, fast (1s)
  // camera-stream-health check, NOT real face detection. Left untouched here.
  const [faceStatus, setFaceStatus] = useState<"ok" | "away" | "unknown">("unknown");
  // Presence is sampled and logged for the invigilator; it is deliberately
  // not held in state any more, because state is what gets rendered. See
  // camera health. Deliberately does NOT feed the block/grace-period above;
  // it only reflects the existing audit-tick's result (see the presence
  // monitor effect), so there is zero added inference cost.
  // Ambient connection signal for the trust strip. Defaults online; the effect
  // syncs the real value on mount (navigator is unavailable during SSR).
  const [browserOnline, setBrowserOnline] = useState(true);
  const [heartbeatState, setHeartbeatState] = useState(initialHeartbeatState);
  // Set by the heartbeat effect so the offline dialog can ask for one
  // immediately instead of waiting out the poll interval. Useful exactly
  // when the browser thinks it is online and the server is still
  // unreachable -- a captive portal, or a network joined seconds ago.
  const retryBeatRef = useRef<() => void>(() => {});
  // The heartbeat's AUTH-1 handling of a 401, for a 401 on Submit or Run
  // (D-07): rechecked at once, signed out through the room's one exit.
  const authRefusedRef = useRef<(caught: ProctorApiError) => void>(() => {});
  const referenceRevisionRef = useRef(0);
  // What the paper on screen was built from. Null until the first load
  // records one, so an opening heartbeat never counts as a correction.
  const statementRevisionRef = useRef<number | null>(null);
  // The newest value any heartbeat has reported, whether or not the paper has
  // caught up to it yet.
  const lastStatementRevisionRef = useRef<number | null>(null);
  const referenceFetchInFlightRef = useRef(false);
  // The one-request paper leaves the reference sheet out: read it afterwards.
  const referenceDueRef = useRef(false);
  // Set when the *server* says this session is over, terminated by an
  // invigilator, or finished elsewhere. Distinct from the bell.
  const [sessionEnded, setSessionEnded] = useState<"terminated" | "submitted" | null>(null);
  // The browser's hint AND the server's silence. Either alone is wrong: the
  // browser lies on a captive portal, and the heartbeat is only sampled once
  // a minute.
  const connection = connectionLevel(heartbeatState);
  const online = browserOnline && connection !== "offline";
  // macOS simple fullscreen draws the page under a MacBook notch, which hid
  // the countdown in the middle of the top bar. Keep the page below it; the
  // desktop reports 0 everywhere else, and a browser has no __TAURI__.
  const [topSafeInset, setTopSafeInset] = useState(0);
  useEffect(() => {
    const tauri = window.__TAURI__;
    if (!tauri) return;
    const measure = () => {
      void tauri.core
        .invoke<number>("get_top_safe_inset")
        .then((inset) => setTopSafeInset(inset > 0 ? inset : 0))
        .catch(() => {});
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  const [blockedApps, putBlockedApps] = useState<string[]>([]);
  const setBlockedApps = useCallback((next: string[]) => putBlockedApps(keepSameList(next)), []);
  const cameraVideoRef = useRef<HTMLVideoElement>(null);
  // The <video> mounts only once the lobby or the paper is on screen, which a
  // slow or failing team probe delays. Kept in state so the stream is bound to
  // whichever element is mounted, whenever it mounts (PR #537 review).
  const [cameraVideoEl, setCameraVideoEl] = useState<HTMLVideoElement | null>(null);
  const bindCameraVideo = useCallback((el: HTMLVideoElement | null) => {
    cameraVideoRef.current = el;
    setCameraVideoEl(el);
  }, []);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  // Set once the exam is over: no retry or reconnect may reopen the camera.
  const cameraClosedRef = useRef(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraVideoReady, setCameraVideoReady] = useState(false);
  const processScanInFlightRef = useRef(false);
  const focusLeaveRef = useRef<ReturnType<typeof createFocusLeave> | null>(null);
  const lastStatementCopyRef = useRef(-Infinity);
  const [showSupportModal, setShowSupportModal] = useState(false);
  const [showSupportChat, setShowSupportChat] = useState(false);
  const [supportCategory, setSupportCategory] = useState("camera_not_detected");
  const [customIssueDetail, setCustomIssueDetail] = useState("");
  const [isSendingReport, setIsSendingReport] = useState(false);
  const [reportSentSuccess, setReportSentSuccess] = useState(false);
  const [supportReportError, setSupportReportError] = useState<string | null>(null);
  // Local acknowledgements only: no organizer read/reply status is inferred.
  const [sentReports, setSentReports] = useState<
    Array<{ sessionId: string; category: string; sentAt: string }>
  >([]);
  const supportInFlightRef = useRef(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // The offline C++ reference, shown over the workspace rather than in place
  // of it: swapping it in would unmount the editor, and an unmounted
  // CodeMirror is unsaved code waiting to be lost.
  const [referenceOpen, setReferenceOpen] = useState(false);
  const closeReference = useCallback(() => setReferenceOpen(false), []);
  // Once the reference has been opened it stays mounted, hidden, for the
  // rest of the session. Unmounting it threw away the book, the page, the
  // search, the result you were on and the scroll position, so every trip
  // back to the editor cost a contestant their whole lookup and they
  // started again from the home page. Mounting is still lazy: somebody who
  // never opens it never pays for it.
  const [referenceMounted, setReferenceMounted] = useState(false);
  useEffect(() => {
    if (referenceOpen) setReferenceMounted(true);
  }, [referenceOpen]);
  // Fetched in a quiet moment, so that the first opening shows it at once.
  const paperOnScreen = questions.length > 0;
  useEffect(() => {
    if (!paperOnScreen) return;
    let idle = 0;
    const timer = setTimeout(() => {
      const preload = () => {
        ReferencePanel.preload();
        AssistantPanel.preload();
      };
      if (typeof requestIdleCallback === "function") idle = requestIdleCallback(preload);
      else preload();
    }, 15_000);
    return () => {
      clearTimeout(timer);
      if (idle) cancelIdleCallback(idle);
    };
  }, [paperOnScreen]);
  const [assistantOpen, setAssistantOpen] = useState(false);
  // Same for the assistant: its history reloads from the server, but the
  // half-written question did not survive a trip to the editor, and every
  // open refetched the conversation.
  const [assistantMounted, setAssistantMounted] = useState(false);
  useEffect(() => {
    if (assistantOpen) setAssistantMounted(true);
  }, [assistantOpen]);
  const closeAssistant = useCallback(() => setAssistantOpen(false), []);
  const [lockGraceActive, setLockGraceActive] = useState(false);
  const [lockGraceCountdown, setLockGraceCountdown] = useState(3);
  const [cameraCollapsed, setCameraCollapsed] = useState(true);
  // The same functions at every render: the problem list is drawn only for news.
  const toggleCameraPreview = useCallback(() => setCameraCollapsed((collapsed) => !collapsed), []);
  // The reference overlay covers the assistant, so only one is open.
  const toggleReference = useCallback(() => {
    setAssistantOpen(false);
    setReferenceOpen((open) => !open);
  }, []);
  const toggleAssistant = useCallback(() => {
    setReferenceOpen(false);
    setAssistantOpen((open) => !open);
  }, []);
  const [faceGraceCountdown, setFaceGraceCountdown] = useState(5);
  const [faceGraceActive, setFaceGraceActive] = useState(false);

  const [softBlockActive, setSoftBlockActive] = useState(false);
  // Staff permitted this exam without a camera, and the candidate has read it.
  const [cameraWaived, setCameraWaived] = useState(false);
  const [cameraWaiverTold, setCameraWaiverTold] = useState(false);
  const cameraFailed = softBlockActive && faceStatus !== "ok";
  const prevCameraStatusRef = useRef<{ cameraOk: boolean; blockedCount: number } | null>(null);
  // Camera defaults ON (permission was granted during onboarding); microphone
  // defaults OFF, contestants opt in once inside the contest area. Refs mirror
  // the state so stream (re)acquisition applies the current toggle, and every
  // change is audit-logged for organizers (see applyMediaToggle).
  const [cameraEnabled, setCameraEnabled] = useState(true);
  const [micEnabled, setMicEnabled] = useState(false);
  const cameraEnabledRef = useRef(true);
  // Read by the presence loop, which must not restart when the session id
  // arrives -- reloading BlazeFace mid-exam to learn a string it could have
  // been handed is a cost nobody gets anything for.
  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = sessionId;
  // Set when the exit teardown starts. From then on the device is being
  // released and the receipt shown, so no detector may record anything more
  // against this session. A ref: listeners and timers read it when they fire.
  const sittingOverRef = useRef(false);
  // Detectors that sit far from this component -- the paste handler inside
  // CodeMirror, the window focus listener -- report against this rather than
  // having a session id threaded down to them.
  useEffect(() => {
    if (sessionId) openAllowedClipboard(sessionId, ownStorage());
    setViolationSession(sessionId);
    return () => {
      resetAllowedClipboard();
      setViolationSession(null);
    };
  }, [sessionId]);
  // Advice to the candidate about how they are sitting, never sent anywhere.
  const [framingHint, setFramingHint] = useState<Framing>("ok");
  // The watched object currently in frame, or null. Drives the banner only;
  // the flag itself goes to the invigilation timeline.
  const [objectHint, setObjectHint] = useState<string | null>(null);
  // Screens the exam can see. 1 is the only acceptable answer during a paper.
  const [monitorCount, setMonitorCount] = useState(1);
  // What the detector last saw. Drives the tile border, nothing else.
  const [presenceStatus, setPresenceStatus] = useState<PresenceStatus>("presence_ok");
  // Bumped when the candidate picks a different camera, to re-run the
  // acquisition effect below against the new preference.
  const [cameraPickKey, setCameraPickKey] = useState(0);

  /**
   * Switch camera without leaving the exam.
   *
   * The wrong camera is not always obvious until the contest is running: a
   * laptop that opened its infrared sensor shows a black tile, and until now
   * the candidate's only options were to sit with it or abandon the sitting.
   * The preference is shared with onboarding and Settings, so the choice
   * sticks for the rest of the paper and the next one.
   */
  async function handlePickCamera(deviceId: string) {
    try {
      await cameraSession.setPreferredVideoDevice(deviceId || null);
      if (cameraClosedRef.current) return;
      setCameraPickKey((key) => key + 1);
    } catch (error) {
      if (cameraClosedRef.current) return;
      setCameraError("The selected camera is unavailable. Reconnect it or choose another camera.");
    }
  }
  const micEnabledRef = useRef(false);
  // The microphone was on when its device went away: restore it on reconnect.
  const micResumeRef = useRef(false);
  const micOpeningRef = useRef(false);
  const [micUnavailable, setMicUnavailable] = useState(false);
  const hasToggledMediaRef = useRef(false);
  const [showMediaToggleWarning, setShowMediaToggleWarning] = useState(false);
  const pendingMediaToggleRef = useRef<{
    type: "camera" | "mic";
    value: boolean;
  } | null>(null);
  // Deferred terminal-collapse feature. Shrink-to-tab-strip; the editor (flex:1) reclaims the
  // freed height automatically. Output is NEVER silently hidden on the exam: auto-expand is the
  // primary guarantee, the unread dot is the fallback. All of this only READS run state, the
  // three renderers, isRunSubmission, and the run/submit handlers are untouched.
  const [terminalCollapsed, setTerminalCollapsed] = useState(false);
  const [terminalUnread, setTerminalUnread] = useState(false);
  const terminalCollapsedRef = useRef(false);
  const lastResultExpandIdRef = useRef<string | null>(null);
  const lastResultStatusRef = useRef<string | null>(null);
  const prevSubmittingRef = useRef(false);
  const [allSubmissionsList, setAllSubmissionsList] = useState<SubmissionAttemptRecord[]>([]);
  const [loadingSubmissions, setLoadingSubmissions] = useState(false);
  const [submissionHistoryStatus, setSubmissionHistoryStatus] = useState<
    "loading" | "available" | "unavailable" | "stale"
  >("loading");
  const [expandedAttemptId, setExpandedAttemptId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, any[]>>({});
  const [testResultFilter, setTestResultFilter] = useState<"all" | "failed" | "passed">("all");
  const [isSubmitting, setIsSubmitting] = useState(false);
  // Terminal-collapse effects (state/refs declared above; placed here so isSubmitting is in
  // scope). All READ run state only: no renderer/handler/isRunSubmission is touched.
  // Mirror collapsed state into a ref (so the result effect reads it without re-running on every
  // collapse), and clear the unread dot the moment the panel is expanded/viewed.
  useEffect(() => {
    terminalCollapsedRef.current = terminalCollapsed;
    if (!terminalCollapsed) setTerminalUnread(false);
  }, [terminalCollapsed]);
  // Leaving the session cancels any run poll still waiting on the judge.
  useEffect(() => {
    runInFlightRef.current = false;
    setIsRunning(false);
    return () => {
      runVisitRef.current += 1;
    };
  }, [sessionId]);
  // PRIMARY, auto-expand ONCE per NEW attempt result, keyed on the runResultAttemptId
  // transition (a new id), NOT on runResult presence. A candidate who reads the output and
  // deliberately re-collapses stays collapsed until the NEXT run's result. A same-attempt status
  // update (e.g. QUEUED -> verdict) does NOT re-expand: it lights the unread dot (FALLBACK) if
  // collapsed, so they still get a signal that their result landed.
  useEffect(() => {
    if (runResultAttemptId && runResultAttemptId !== lastResultExpandIdRef.current) {
      lastResultExpandIdRef.current = runResultAttemptId;
      lastResultStatusRef.current = runResult?.status ?? null;
      setTerminalCollapsed(false);
      return;
    }
    const status = runResult?.status ?? null;
    if (status && status !== lastResultStatusRef.current) {
      lastResultStatusRef.current = status;
      if (terminalCollapsedRef.current) setTerminalUnread(true);
    }
  }, [runResultAttemptId, runResult]);
  // Submit lands in Attempts, open the panel once when a submit is initiated.
  useEffect(() => {
    if (isSubmitting && !prevSubmittingRef.current) setTerminalCollapsed(false);
    prevSubmittingRef.current = isSubmitting;
  }, [isSubmitting]);
  type SubmissionFailure = {
    message: string;
    clearOnRun: boolean;
    outcome: SubmitMessageOutcome;
  };
  const [submissionErrors, setSubmissionErrors] = useState<
    Record<string, SubmissionFailure | null>
  >({});
  const submissionFailure = submissionErrors[runQuestionKey] ?? null;
  const submissionError = submissionFailure?.message ?? null;
  // Async Submit handlers retain their original session/question key.
  const setSubmissionError = (
    message: string | null,
    clearOnRun = false,
    outcome: SubmitMessageOutcome = "failed"
  ) => {
    const error = message === null ? null : { message, clearOnRun, outcome };
    setSubmissionErrors((previous) => ({ ...previous, [runQuestionKey]: error }));
  };
  // Timer expiry auto-submit overlay state.
  const [timeUpState, setTimeUpState] = useState<
    "idle" | "submitting" | "submitted" | "closed" | "terminated" | "running" | "error"
  >("idle");
  // The server's answer to the finish, known before the device is released.
  const [finishAnswered, setFinishAnswered] = useState(false);
  // Nothing on the finish receipt reads a heartbeat reply. Only where the server
  // said that this is no team round: there a member it has not heard from for 15
  // minutes is counted as absent.
  const heartbeatOver =
    lobbyState.status === "solo" &&
    (timeUpState === "submitted" || timeUpState === "closed" || timeUpState === "terminated");
  // Settings a finished exam could not put back; shown on the end screen.
  const [restoreStatus, setRestoreStatus] = useState<RestoreStatus | null>(null);
  const redirectInFlightRef = useRef(false);
  const redirectSaveRef = useRef(writeLocalAnswerBuffer);
  redirectSaveRef.current = writeLocalAnswerBuffer;
  const [pendingRedirect, setPendingRedirect] = useState<string | null>(null);
  const [submittedSources, setSubmittedSources] = useState<Record<string, SourceSnapshot>>({});
  const [resultSelections, setResultSelections] = useState<
    Record<string, { source: "run" | "submission" }>
  >({});
  const [dismissedRecoveryQuestions, setDismissedRecoveryQuestions] = useState<string[]>([]);
  const [finalDraftSaved, setFinalDraftSaved] = useState(false);
  const [finalDraftNote, setFinalDraftNote] = useState<string | null>(null);
  const [savedAnswers, setSavedAnswers] = useState<
    Record<string, { language: string; content: string }>
  >({});

  // No native probe, paper fetch or proctor acquisition before completed setup.
  // URL mode=dry-run exempts native lockdown only, never setup authorization.
  useEffect(() => {
    let cancelled = false;
    const generation = authGeneration();
    const token = participantToken() ?? "";
    setupContextRef.current = null;
    setLockGate("checking");
    setEntryReply(null);
    const unsubscribe = subscribeAuthChanges(() => {
      cancelled = true;
      setupContextRef.current = null;
      setLockGate("redirecting");
      setSessionId(null);
      setQuestions([]);
      void redirectAfterRelease("/home");
    });
    const currentAuth = () =>
      generation === authGeneration() && token === (participantToken() ?? "");
    let currentSetup = currentAuth;
    const redirect = () => {
      if (cancelled || !currentAuth() || leavingWorkspaceRef.current) return;
      setLockGate("redirecting");
      void redirectAfterRelease(`/session/onboarding?contestId=${encodeURIComponent(contestId)}`);
    };
    (async () => {
      const mockFixture =
        (contestId === "mock-contest-dev" || contestId === "mock-contest-scheduled") &&
        isDryRun &&
        isGatingRelaxed();
      let reply: ProctorSession | null = null;
      if (!mockFixture) {
        const stored = readStoredSession();
        const handoff =
          stored?.contest_id === contestId
            ? readSetupHandoff(sessionStorage, contestId, stored.id)
            : null;
        if (!token || !handoff) {
          redirect();
          return;
        }
        const current = () => {
          try {
            return (
              currentAuth() &&
              readStoredSession()?.id === handoff.sessionId &&
              readStoredSession()?.contest_id === contestId &&
              readSetupHandoff(sessionStorage, contestId, handoff.sessionId)?.entryAttemptId ===
                handoff.entryAttemptId
            );
          } catch {
            return false;
          }
        };
        currentSetup = current;
        const enter = () =>
          startSession({
            contestUid: contestId,
            entryAttemptId: handoff.entryAttemptId,
            deviceFingerprint: getOrCreateDeviceId(),
          });
        const start = readStart(contestId);
        const wait = start?.solo ? startWaitMs(start, serverNow()) : 0;
        if (wait) {
          setPaperWait({ progress: null });
          await new Promise((resume) => setTimeout(resume, wait));
          if (cancelled || leavingWorkspaceRef.current) return;
        }
        await setupValidatorRef.current(
          handoff,
          generation,
          async () => {
            // The entry is idempotent. A solo candidate waits a busy or lost
            // server out here: going back to setup only asks it for more.
            const session = start?.solo
              ? await patiently(
                  enter,
                  () => !cancelled && !leavingWorkspaceRef.current && current(),
                  (trouble) => setPaperWait({ progress: { loaded: 0, total: 0, trouble } })
                )
              : await enter();
            // The room shows the camera before its first heartbeat, and the
            // number of the entry photo counts from here.
            sessionStartedAtRef.current = session.started_at;
            if (start?.solo && isFirstEntry(session)) reply = session;
            return session;
          },
          current
        );
        if (cancelled || leavingWorkspaceRef.current) return;
        if (!current()) {
          redirect();
          return;
        }
      }
      if (cancelled || !currentAuth() || leavingWorkspaceRef.current) return;
      if (!isDryRun) {
        try {
          const engaged = await invoke<boolean>("is_lockdown_engaged");
          if (cancelled || !currentAuth() || leavingWorkspaceRef.current) return;
          if (!engaged) {
            redirect();
            return;
          }
        } catch {
          // Browser fixtures have no native lock. Native probe failures deny entry.
          if (window.__TAURI__) {
            redirect();
            return;
          }
        }
      }
      if (cancelled || !currentAuth() || leavingWorkspaceRef.current) return;
      if (!currentSetup()) {
        redirect();
        return;
      }
      setupContextRef.current = { contestId, generation, token, isCurrent: currentSetup };
      if (reply) {
        lastReplyRef.current = { live: reply, at: performance.now() };
        setEntryReply(reply);
        setLobbyState({ ...LOBBY_UNKNOWN, status: "solo" });
      }
      setLockGate("ok");
    })().catch(redirect);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [isDryRun, contestId, router]);

  const submissionRefreshRef = useRef<{
    sessionId: string | null;
    active: boolean;
    pending: Promise<void> | null;
    queued: Promise<void> | null;
    accepted: Map<string, SubmissionAttemptRecord>;
    history: SubmissionHistory;
    /** The waiting refresh must read the whole history. */
    queuedFull: boolean;
    /** When the whole history was last read, on the monotonic clock. */
    fullAt: number | null;
    /** Failed reads in a row, and the last one's Retry-After. */
    failures: number;
    retryAfterSeconds: number;
  } | null>(null);

  useEffect(() => {
    const owner = {
      sessionId,
      active: true,
      pending: null,
      queued: null,
      accepted: new Map<string, SubmissionAttemptRecord>(),
      history: newSubmissionHistory(),
      queuedFull: false,
      fullAt: null,
      failures: 0,
      retryAfterSeconds: 0,
    };
    submissionRefreshRef.current = owner;
    return () => {
      owner.active = false;
    };
  }, [sessionId]);

  // `pendingOnly` is the verdict poll: it reads just the rows still being
  // judged, once the whole history has been read.
  const fetchSubmissions = useCallback(
    (pendingOnly = false): Promise<void> => {
      const owner = submissionRefreshRef.current;
      if (!sessionId || !questions[activeQ] || !owner?.active || owner.sessionId !== sessionId) {
        return Promise.resolve();
      }
      const isCurrent = () => owner.active && submissionRefreshRef.current === owner;
      const refresh = (full: boolean): Promise<void> => {
        if (!isCurrent()) return Promise.resolve();
        // The verdict poll says nothing: the word shows only over an empty list.
        if (full) setLoadingSubmissions(true);
        // Defer execution so ownership is installed even if the API call throws.
        owner.pending = Promise.resolve().then(async () => {
          try {
            if (!isCurrent()) return;
            // This session-wide list excludes Runs. Keep their separate polling
            // and results intact; the active problem's history is derived below.
            const narrowed =
              !full &&
              owner.fullAt !== null &&
              (await refreshPendingSubmissions(
                owner.history,
                [...owner.accepted.values()],
                SUBMISSION_HISTORY_LIMIT,
                (label, limit) => listMySubmissions(sessionId, label, limit)
              ));
            if (!isCurrent()) return;
            if (!narrowed) {
              await refreshSubmissionHistory(
                owner.history,
                questions.map((question) => question.id),
                SUBMISSION_HISTORY_LIMIT,
                (label) => listMySubmissions(sessionId, label)
              );
              owner.fullAt = performance.now();
            }
            const attempts = toAttemptRecords([...owner.history.rows.values()]);
            if (!isCurrent()) return;
            owner.failures = 0;
            owner.retryAfterSeconds = 0;
            for (const attempt of attempts) owner.accepted.delete(attempt.id);
            // A GET started before acceptance may not contain the new attempt.
            // Retain the POST receipt until a fresh history response includes it.
            const fresh = [...attempts, ...owner.accepted.values()];
            // An answer without news keeps the list on screen, and the room is not
            // drawn. The poll goes on all the same: see `arm` below.
            setAllSubmissionsList((shown) => (sameAttempts(shown, fresh) ? shown : fresh));
            setTestResults((previous) => mergeAttemptTestResults(previous, attempts));
            setSubmissionHistoryStatus("available");
          } catch (err) {
            if (!isCurrent()) return;
            owner.failures += 1;
            owner.retryAfterSeconds = err instanceof ProctorApiError ? err.retryAfterSeconds : 0;
            setSubmissionHistoryStatus((prev) =>
              prev === "available" || prev === "stale" ? "stale" : "unavailable"
            );
            console.error("Failed to fetch submissions:", err);
          } finally {
            owner.pending = null;
            if (isCurrent() && !owner.queued) setLoadingSubmissions(false);
          }
        });
        return owner.pending;
      };
      if (owner.pending && !pendingOnly) owner.queuedFull = true;
      if (owner.queued) return owner.queued;
      if (owner.pending) {
        // A submission accepted during a GET needs a subsequent GET. Share that
        // follow-up across question switches/poll ticks, and await only that GET
        // so later poll ticks cannot keep the Submit action waiting indefinitely.
        owner.queued ??= owner.pending.then(() => {
          owner.queued = null;
          const full = owner.queuedFull;
          owner.queuedFull = false;
          return refresh(full);
        });
        return owner.queued;
      }
      return refresh(!pendingOnly);
    },
    [sessionId, activeQ, questions]
  );

  /**
   * The active problem's attempts, newest first.
   *
   * Derived, so it cannot disagree with the problem on screen. The old stored
   * version needed a `submissionsListQId` beside it to say which problem it
   * described, and that guard was only ever consulted by the Submit button,
   * never by the panel that rendered the rows.
   */
  const activeQLabel = questions[activeQ]?.id ?? "";
  const activeProblemRef = useRef(activeQLabel);
  activeProblemRef.current = activeQLabel;
  const submissionsList = useMemo(
    () => attemptsForProblem(allSubmissionsList, activeQLabel),
    [allSubmissionsList, activeQLabel]
  );

  // The room holds every problem's history, so moving between problems reads
  // it again only if the last whole read is a minute old or something failed.
  useEffect(() => {
    const owner = submissionRefreshRef.current;
    if (
      owner?.sessionId === sessionId &&
      owner.fullAt !== null &&
      owner.failures === 0 &&
      performance.now() - owner.fullAt < 60_000
    )
      return;
    fetchSubmissions();
  }, [activeQ, sessionId, fetchSubmissions]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    // One read at a time, each scheduled after the last has answered. A read
    // with news replaces the list and so restarts this effect; after any other
    // the next one is set here, with a longer wait after a failure.
    const arm = () => {
      const owner = submissionRefreshRef.current;
      const every = verdictPollDelayMs(
        allSubmissionsList,
        activeQLabel,
        serverNow(),
        owner?.history.unreachable
      );
      if (stopped || !every) return;
      timer = setTimeout(
        () => void fetchSubmissions(true).then(arm),
        owner?.failures
          ? Math.max(every, failedPollDelayMs(owner.failures, owner.retryAfterSeconds))
          : every
      );
    };
    arm();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [allSubmissionsList, activeQLabel, fetchSubmissions]);

  const toggleExpandAttempt = useCallback((attemptId: string) => {
    setExpandedAttemptId((current) => (current === attemptId ? null : attemptId));
  }, []);

  // Rejudging starts only after the corrected paper is out, and thousands of
  // attempts take a while to queue: the read made with the new paper can still
  // get the old verdict, with nothing pending to poll for. Read once more.
  const fetchSubmissionsRef = useRef(fetchSubmissions);
  fetchSubmissionsRef.current = fetchSubmissions;
  useEffect(() => {
    if (!paperCorrections) return;
    const timer = setTimeout(
      () => void fetchSubmissionsRef.current(),
      60_000 + Math.random() * 60_000
    );
    return () => clearTimeout(timer);
  }, [paperCorrections]);

  const prevSubmissionsRef = useRef<SubmissionAttemptRecord[]>([]);
  useEffect(() => {
    if (submissionsList.length > 0) {
      const latest = submissionsList[0];
      const prevLatest = prevSubmissionsRef.current[0];
      if (shouldAutoExpandAttempt(latest, prevLatest)) {
        setExpandedAttemptId(latest.id);
      }
    }
    prevSubmissionsRef.current = submissionsList;
  }, [submissionsList]);

  function logMediaToggle(type: "camera" | "mic", enabled: boolean, cause = "by contestant") {
    // Releasing the camera at exit also drops the microphone track.
    if (sittingOverRef.current) return;
    if (type === "camera") {
      // Off: said now, not at the next look. On: the next picture ends it.
      if (!enabled) staffEvents.bad("camera", "switched_off", {}, true);
      return;
    }
    staffEvents.single(
      "media_toggle",
      "info",
      `Microphone turned ${enabled ? "on" : "off"} ${cause}.`,
      { media: type, enabled, contest_id: contestId }
    );
  }

  function applyMediaToggle(type: "camera" | "mic", value: boolean) {
    // Repeated events can retain the previous render’s target value. Only a
    // real transition owns a track update and its audit event.
    const enabled = type === "camera" ? cameraEnabledRef : micEnabledRef;
    if (enabled.current === value) {
      // A turn-off confirmed after the device was lost changes nothing now,
      // but it is the contestant's choice: stay off when the device returns.
      if (type === "mic" && !value) micResumeRef.current = false;
      return;
    }
    if (type === "camera") {
      setCameraEnabled(value);
      cameraEnabledRef.current = value;
      // The sampling loop stops while the camera is off, so the last status
      // would otherwise stay on screen for the rest of the paper.
      if (!value) setPresenceStatus("presence_ok");
      if (cameraStreamRef.current) switchCamera(cameraStreamRef.current, value);
    } else {
      // Without a live audio track (denied, or no device) the microphone
      // cannot be on, never report or audit-log a state that isn't real.
      const hasLiveAudio = cameraStreamRef.current
        ?.getAudioTracks()
        .some((t) => t.readyState === "live");
      // Every platform: ask for a working microphone first, and report on
      // only once one is live in the stream.
      if (value && !hasLiveAudio) return requestMic();
      micResumeRef.current = false;
      setMicUnavailable(false);
      setMicEnabled(value);
      micEnabledRef.current = value;
      if (cameraStreamRef.current) {
        cameraStreamRef.current.getAudioTracks().forEach((t) => (t.enabled = value));
      }
    }
    logMediaToggle(type, value);
  }

  /** Follow the session's microphone track: adopted, replaced, or lost (null).
   * Returns whether live audio is now in the bound stream. */
  function syncMicTrack(track: MediaStreamTrack | null) {
    const stream = cameraStreamRef.current;
    if (stream && track?.readyState === "live") {
      for (const old of stream.getAudioTracks()) {
        if (old !== track && old.readyState === "ended") stream.removeTrack(old);
      }
      if (!stream.getAudioTracks().includes(track)) stream.addTrack(track);
      const resume = micResumeRef.current;
      micResumeRef.current = false;
      // A new track arrives enabled; mute intent must survive the replacement.
      track.enabled = resume || micEnabledRef.current;
      setMicUnavailable(false);
      if (resume) {
        setMicEnabled(true);
        micEnabledRef.current = true;
        logMediaToggle("mic", true, "after the device reconnected");
      }
      return true;
    }
    if (!track && micEnabledRef.current) {
      // Unplugged while on. The control must stop reading on, and the record
      // must say why: the contestant did not turn it off.
      micResumeRef.current = true;
      setMicEnabled(false);
      micEnabledRef.current = false;
      setMicUnavailable(true);
      logMediaToggle("mic", false, "after the device disconnected");
    }
    return false;
  }

  function requestMic() {
    // A burst of activations shares the one bounded request.
    if (micOpeningRef.current) return;
    micOpeningRef.current = true;
    // The request can take seconds. Settle through the ref so the audit entry
    // carries the session id of the render that is current by then.
    void cameraSession.reopenAudio().then((track) => settleMicRequestRef.current(track));
  }

  function settleMicRequest(track: MediaStreamTrack | null) {
    micOpeningRef.current = false;
    if (micEnabledRef.current) return;
    if (syncMicTrack(track)) return applyMediaToggle("mic", true);
    // Still no device. A restore armed by a loss stays armed: trying again
    // too early must not cost the contestant the microphone they had on.
    setMicUnavailable(true);
  }

  function handleToggleMedia(type: "camera" | "mic", value: boolean) {
    const enabled = type === "camera" ? cameraEnabledRef : micEnabledRef;
    if (enabled.current === value) return;
    // The one-time confirmation only applies when turning a device OFF,
    // enabling the (default-off) microphone needs no proctoring warning.
    if (pendingMediaToggleRef.current) return;
    if (!hasToggledMediaRef.current && !value) {
      pendingMediaToggleRef.current = { type, value };
      setShowMediaToggleWarning(true);
      return;
    }
    applyMediaToggle(type, value);
  }

  function confirmMediaToggle() {
    const pending = pendingMediaToggleRef.current;
    if (!pending) return;
    pendingMediaToggleRef.current = null;
    hasToggledMediaRef.current = true;
    setShowMediaToggleWarning(false);
    applyMediaToggle(pending.type, pending.value);
  }

  const cancelMediaToggle = useCallback(() => {
    setShowMediaToggleWarning(false);
    pendingMediaToggleRef.current = null;
  }, []);

  // A microphone unplugged or replugged while the camera stayed healthy used
  // to change nothing here. Through a ref so the audit entry carries the
  // current session id.
  const syncMicTrackRef = useRef(syncMicTrack);
  syncMicTrackRef.current = syncMicTrack;
  const settleMicRequestRef = useRef(settleMicRequest);
  settleMicRequestRef.current = settleMicRequest;
  useEffect(() => cameraSession.subscribeAudio((track) => syncMicTrackRef.current(track)), []);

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

  useEffect(() => {
    if (!sessionId) return;
    try {
      setMarkedQuestionIds(
        parseQuestionMarks(localStorage.getItem(`ams_contest_marks:${sessionId}`))
      );
    } catch {
      setMarkedQuestionIds([]);
    }
  }, [sessionId]);

  const toggleQuestionMark = useCallback(
    (id: string) => {
      if (!sessionId) return;
      const next = markedQuestionIds.includes(id)
        ? markedQuestionIds.filter((item) => item !== id)
        : [...markedQuestionIds, id];
      setMarkedQuestionIds(next);
      try {
        localStorage.setItem(`ams_contest_marks:${sessionId}`, JSON.stringify(next));
      } catch {
        /* Keep the in-memory mark. */
      }
    },
    [sessionId, markedQuestionIds]
  );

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

  const handleProblemBodyClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const target = event.target instanceof HTMLElement ? event.target : null;
    const button = target?.closest<HTMLButtonElement>("[data-copy-key]");
    if (!button) return;

    const sample = (button.nextElementSibling?.textContent ?? "").replace(/\n$/, "");
    void navigator.clipboard?.writeText(sample).catch(() => {});
    // Mark this sample as an allowed clipboard source so pasting it back into the
    // editor is classified internal (F6), not flagged as an external code dump.
    registerAllowedClipboard(sample);
    // On the button itself: as room state it would build the statement again.
    button.textContent = "Copied";
    window.setTimeout(() => {
      button.textContent = "Copy";
    }, 1400);
  }, []);

  // Monitor faceStatus to trigger face grace period countdown
  useEffect(() => {
    if (faceStatus === "away") {
      if (!faceGraceActive) {
        setFaceGraceActive(true);
        setFaceGraceCountdown(5);
      }
    } else if (faceStatus === "ok") {
      setFaceGraceActive(false);
      setFaceGraceCountdown(5);
      setSoftBlockActive(false);
    }
  }, [faceStatus, faceGraceActive]);

  // Face grace countdown timer
  useEffect(() => {
    if (faceGraceActive && faceGraceCountdown > 0) {
      const timer = setTimeout(() => {
        setFaceGraceCountdown(faceGraceCountdown - 1);
      }, 1000);
      return () => clearTimeout(timer);
    } else if (faceGraceActive && faceGraceCountdown === 0) {
      setSoftBlockActive(true);
    }
  }, [faceGraceActive, faceGraceCountdown]);
  useEffect(() => {
    if (!cameraFailed || !cameraWaived) return;
    const timer = setTimeout(() => setCameraWaiverTold(true), 12_000);
    return () => clearTimeout(timer);
  }, [cameraFailed, cameraWaived]);

  // Monitor blockedApps changes to trigger the grace period
  useEffect(() => {
    if (blockedApps.length > 0) {
      if (!lockGraceActive) {
        setLockGraceActive(true);
        setLockGraceCountdown(3);
      }
    } else {
      setLockGraceActive(false);
      setLockGraceCountdown(3);
    }
  }, [blockedApps, lockGraceActive]);

  // Countdown timer for locking
  useEffect(() => {
    if (lockGraceActive && lockGraceCountdown > 0) {
      const timer = setTimeout(() => {
        setLockGraceCountdown(lockGraceCountdown - 1);
      }, 1000);
      return () => clearTimeout(timer);
    }
  }, [lockGraceActive, lockGraceCountdown]);

  const supportTelemetry = useMemo(() => {
    return {
      timestamp: new Date().toISOString(),
      contest_id: contestId,
      session_id: sessionId ?? "unregistered",
      device: {
        user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "node",
        screen_resolution:
          typeof window !== "undefined"
            ? `${window.screen.width}x${window.screen.height}`
            : "unknown",
        pixel_ratio: typeof window !== "undefined" ? window.devicePixelRatio : 1,
      },
      proctoring_snapshot: {
        camera_error: cameraError ?? "none",
        face_status: faceStatus,
        restricted_apps: blockedApps,
        proctoring_ok: proctoringOk,
      },
    };
  }, [contestId, sessionId, cameraError, faceStatus, blockedApps, proctoringOk, showSupportModal]);

  async function handleSendSupportReport() {
    if (supportInFlightRef.current) return;
    if (!sessionId) {
      setSupportReportError("No active session is available. Ask an invigilator for help.");
      return;
    }
    supportInFlightRef.current = true;
    setIsSendingReport(true);
    setSupportReportError(null);
    setReportSentSuccess(false);
    try {
      const response = await postJsonKeepalive(
        `${API_URL}/participant/sessions/${sessionId}/incidents`,
        {
          category: supportCategory,
          message: customIssueDetail.trim(),
          diagnostics: { ...supportTelemetry, timestamp: new Date().toISOString() },
          contact: "",
          contest_uid: contestId,
        },
        { headers: authHeaders() },
        { timeoutMs: 10000 }
      );
      if (!response.ok) throw new Error("Report not acknowledged");
      setSentReports((reports) =>
        [
          { sessionId, category: supportCategory, sentAt: new Date().toISOString() },
          ...reports,
        ].slice(0, 10)
      );
      setReportSentSuccess(true);
    } catch {
      setSupportReportError(
        "Could not confirm your report was sent. Your details are still here. Retry, or ask an invigilator for help."
      );
    } finally {
      supportInFlightRef.current = false;
      setIsSendingReport(false);
    }
  }

  const closeSupport = useCallback(() => {
    if (supportInFlightRef.current) return;
    setShowSupportModal(false);
    setSupportReportError(null);
    if (reportSentSuccess) {
      setReportSentSuccess(false);
      setSupportCategory("camera_not_detected");
      setCustomIssueDetail("");
    }
  }, [reportSentSuccess]);

  // stable fallback so useCountdown's effect doesn't restart on every render
  // Whether any server clock answer has arrived. Distinguishes "no deadline"
  // from "no answer yet", both leave endsAtMs null, and conflating them
  // showed a practice contest a broken-looking clock for its whole duration.
  const [clockSynced, setClockSynced] = useState(false);

  // The clock, straight from the server. There is deliberately no fallback:
  // a fabricated deadline renders identically to a real one, and the previous
  // "one hour from page load" default was what every candidate actually got,
  // because the contest metadata came from a staff route that 403s.
  const clock: ClockSnapshot = useMemo(
    () => ({
      endsAtMs: contest?.end_at ? Date.parse(contest.end_at) : null,
      phase: contestPhase,
      // Only once the server has actually answered. Before that a null
      // deadline means "not told yet", and calling that untimed would show a
      // candidate "No time limit" on a contest that has one.
      untimed: clockSynced && !contest?.end_at,
    }),
    [contest?.end_at, contestPhase, clockSynced]
  );

  // The contest route does not send the scoring rules yet; the candidate's
  // contest list does. Read it only for a paper whose rules are unknown, and
  // not with the whole room at once. Without it the wording stays general.
  const rulesUnknown =
    contest !== null && !contest.scoring && questions.some((q) => q.judge_engine === "cp");
  useEffect(() => {
    if (!rulesUnknown) return;
    let timer: number;
    const read = (tries: number, waitMs: number) => {
      timer = window.setTimeout(async () => {
        const own = (await listContests().catch(() => [])).find((c) => c.uid === contestId);
        const scoring = own && readContestScoring(own);
        if (scoring)
          setContest((prev) =>
            prev?.id === contestId && !prev.scoring ? { ...prev, scoring } : prev
          );
        else if (tries > 1 && timer) read(tries - 1, 45_000 + Math.random() * 30_000);
      }, waitMs);
    };
    read(3, Math.random() * 20_000);
    return () => {
      window.clearTimeout(timer);
      timer = 0;
    };
  }, [rulesUnknown, contestId]);

  useEffect(() => {
    if (!entryReady || showTeamLobby) return;
    // The team lobby proved the sign-in is for another contest: only signing
    // in again can help, so nothing is read (#326).
    if (desktopTeamRoom && lobbyState.status === "wrong-contest") {
      setLoadError(TEAM_WRONG_CONTEST_MESSAGE);
      setLoadRetryable(false);
      setLoading(false);
      return;
    }
    // A team room never loads the full paper: without the server-confirmed own
    // label the lobby is on screen and nothing is fetched.
    const teamRoom = desktopTeamRoom && lobbyState.status !== "solo";
    if (teamRoom && !teamOwnLabel) return;
    if (!contestId) {
      setLoadError("Missing contest ID. Please relaunch from your contest list.");
      setLoading(false);
      return;
    }
    // Until the probe proves a solo contest, an unsupported native client loads
    // nothing: the boot screen stays up (with Exit) while it is pending. A
    // "defer" (a 401 or another definite refusal) passes only so the session
    // read and its own error handling run as before; the paper fetch below
    // still requires "solo". A token for another contest stops here: only
    // signing in again can help, so nothing is read.
    if (nativeTeamUnsupported && (teamProbeResult === "solo" || teamProbeResult === "team"))
      teamDeferPassesRef.current = null;
    if (nativeTeamUnsupported && teamProbeResult === "wrong-contest") {
      setLoadError(TEAM_WRONG_CONTEST_MESSAGE);
      setLoadRetryable(false);
      setLoading(false);
      return;
    }
    if (nativeTeamUnsupported && teamProbeResult !== "solo" && teamProbeResult !== "defer") {
      if (teamProbeResult === "team") {
        setLoadError(
          "This is a team round. Team rounds need the AMS Access app on Windows, macOS or Linux. Contact your organizer."
        );
        setLoadRetryable(false);
        setLoading(false);
      }
      return;
    }

    if (
      (contestId === "mock-contest-dev" || contestId === "mock-contest-scheduled") &&
      isDryRun &&
      isGatingRelaxed()
    ) {
      const mockEnd = new Date(Date.now() + 5400000).toISOString();
      const titles: Record<string, string> = {
        "mock-contest-dev": "AMS Internal: Dev Test",
        "mock-contest-scheduled": "AMS Internal: Scheduled Test",
      };
      const mockMeta: ContestMeta = {
        id: contestId,
        title: titles[contestId],
        end_at: mockEnd,
        status: "ACTIVE",
        allowed_languages: ["C++17", "Python3"],
      };
      setContest(mockMeta);
      setSelectedLanguage(mockMeta.allowed_languages![0]);
      const mockQuestions: Question[] = [
        {
          id: "mock-q-1",
          title: "A. Binary Search",
          description:
            "You are given a non-decreasing array $A$ of $N$ integers and $Q$ query values. For each query $x$, print the 1-based index of the first element $A[i]$ such that $A[i] >= x$. If no such element exists, print $-1$.",
          starter_code: defaultCppStarter(),
          order_index: 0,
          question_type: "code",
        },
        {
          id: "mock-q-2",
          title: "B. Alice and Bob",
          description:
            "Given two integers $a$ and $b$, determine the winner under the rules in the statement. Read input from stdin and print the required answer for each test case.",
          starter_code: defaultCppStarter(),
          order_index: 1,
          question_type: "code",
        },
      ];
      setQuestions(mockQuestions);
      loadQuestion(mockQuestions[0], mockMeta.allowed_languages![0]);
      setLoadError(null);
      setLoading(false);
      return;
    }

    if (!participantToken()) {
      setLoadError("Your sign-in has expired. Please sign in again.");
      setLoading(false);
      void redirectAfterRelease("/login");
      return;
    }

    const abortController = new AbortController();
    let disposed = false;
    const context = setupContextRef.current;
    const isCurrentLoad = () =>
      !disposed &&
      !leavingWorkspaceRef.current &&
      context === setupContextRef.current &&
      context?.isCurrent();
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    // Server phase from the session read, so a 409 after the end is not
    // mistaken for "not started yet" and polled for nothing.
    let livePhase: string | null = null;
    // Only a correction is missing. The paper, the editor and Submit stay as
    // they are, and the next heartbeat asks for the new paper again.
    const correctLater = () => {
      statementRevisionRef.current = PAPER_OUTDATED;
    };
    // A state the candidate can wait out: show it, offer Retry, and reload on
    // a bounded backoff so the page really does let them in.
    const failRetryable = (message: string) => {
      if (roomStands) return correctLater();
      setLoadError(message);
      setLoadRetryable(true);
      setLoading(false);
      if (autoLoadRetriesRef.current >= MAX_AUTO_LOAD_RETRIES) return;
      const delay = jittered(Math.min(2000 * 2 ** autoLoadRetriesRef.current, 15_000));
      autoLoadRetriesRef.current += 1;
      retryTimer = setTimeout(() => setLoadAttempt((n) => n + 1), delay);
    };

    // Loading again behind a paper already on screen: staff corrected it.
    const paperShown = questions.length > 0 && contest?.id === contestId;
    const shownIds = questions.map((question) => question.id);
    // The room works with that paper, whatever becomes of the new one. A team
    // member who was given another part has no paper yet.
    const roomStands = paperShown && (!teamRoom || shownIds.includes(teamOwnLabel ?? ""));
    const firstPaper = questions.length === 0 && !wholePaperGoneRef.current;
    // Adopt only the completed setup whose exact nonce POST passed the gate.
    let loadedObjectUrls: string[] = [];

    const stored = readStoredSession();
    if (!stored || stored.contest_id !== contestId) {
      void redirectAfterRelease(`/session/onboarding?contestId=${encodeURIComponent(contestId)}`);
      return;
    }

    (async () => {
      // `getSession` validates ownership server-side, someone else's session
      // is a 404, not a 403, and syncs the clock offset as a side effect.
      const live =
        entryReply && loadAttempt === 0
          ? entryReply
          : roomStands
            ? await patiently(
                () => getSession(stored.id),
                () => Boolean(isCurrentLoad()),
                () => {}
              )
            : await getSession(stored.id);
      if (!isCurrentLoad()) return;
      unauthorizedAtRef.current = null;
      resumeCountRef.current = live.resume_count;
      sessionStartedAtRef.current = live.started_at;
      livePhase = live.phase;

      if (live.status === "submitted" || live.status === "terminated") {
        // Finished. Re-entering needs an invigilator, and that lives on /home.
        await redirectAfterRelease("/home");
        return;
      }

      // Paper retries use GET; the gate's exact nonce POST is once per mount.
      if (live.status === "pending") {
        failRetryable(
          "Waiting for the server to open your session. This page will retry automatically."
        );
        return;
      }

      const workspaceIdentity =
        teamRoom && teamOwnLabel
          ? { contestId, sessionId: live.uid, generation: authGeneration(), label: teamOwnLabel }
          : null;
      if (
        workspaceIdentity &&
        workspaceAlreadyLoaded(loadedTeamWorkspace.current, workspaceIdentity)
      ) {
        setLoadError(null);
        setLoadRetryable(false);
        autoLoadRetriesRef.current = 0;
        setLoading(false);
        return;
      }
      if (nativeTeamUnsupported && teamProbeResult !== "solo") {
        // The session is good but the round is unproven (a defer pass): discard
        // that pass and probe again, behind the boot screen, before any paper.
        // After 3 such passes in a row for this contest and identity, stop.
        const identity = `${contestId}\n${authGeneration()}\n${participantToken()}`;
        const passes =
          teamDeferPassesRef.current?.identity === identity ? teamDeferPassesRef.current.count : 0;
        if (passes >= 3) {
          setLoadError(
            "This contest could not be opened. Return to your contest list and try again."
          );
          setLoadRetryable(false);
          setLoading(false);
          return;
        }
        teamDeferPassesRef.current = { identity, count: passes + 1 };
        setTeamProbe(null);
        setTeamProbeRound((n) => n + 1);
        setLoadError(null);
        setLoadRetryable(false);
        setLoading(true);
        return;
      }
      // A round only now known to be solo waits here for its moment instead of
      // before its entry. After that moment there is nothing left to wait.
      const wait = teamRoom ? 0 : startWaitMs(readStart(contestId), serverNow());
      if (wait) {
        setPaperWait({ progress: null });
        await new Promise((resume) => setTimeout(resume, wait));
        if (!isCurrentLoad()) return;
      }
      const options = {
        isCurrent: () => Boolean(isCurrentLoad()),
        onProgress: (progress: PaperProgress) => {
          if (isCurrentLoad()) setPaperWait({ progress });
        },
      };
      // Never before the start, and never for a correction to a paper already
      // on screen, which keeps the reads that can answer "unchanged".
      const askWhole = firstPaper && !teamRoom && live.phase === "running";
      // Beside the paper, not after it. Without an answer it is read again below.
      // Not for a correction: that one often needs no list at all.
      const earlyDrafts =
        !paperShown && live.phase === "running" ? listDrafts(live.uid).catch(() => null) : null;
      const whole = askWhole ? await loadWholePaper(contestId, options) : null;
      if (askWhole && !whole) {
        if (!isCurrentLoad()) return;
        wholePaperGoneRef.current = true;
        if (entryReply) {
          // Nothing has confirmed the solo round: ask, as any other entry does.
          setLobbyState(LOBBY_UNKNOWN);
          setEntryReply(null);
          return;
        }
      }
      const paper =
        whole ??
        (await loadContestPaper(
          contestId,
          teamRoom ? teamWorkspaceLabels(lobbyState) : undefined,
          options
        ));
      await mathBeforePaper();
      const index = paper.index;
      const labels = teamRoom ? teamWorkspaceLabels(lobbyState) : null;
      const questions = labels
        ? labels.flatMap((label) => paper.questions.filter((question) => question.id === label))
        : paper.questions;
      if (!isCurrentLoad()) {
        releaseCandidateQuestionAssets(
          questions.flatMap((question) =>
            (question.cxxprobe?.assets ?? []).map((asset) => asset.object_url).filter(Boolean)
          )
        );
        return;
      }
      // A paper with nothing in it corrects nothing.
      if (roomStands && questions.length === 0) return correctLater();
      // Held for the cleanup below. Blob URLs are document references the
      // browser keeps alive until revoked explicitly, not garbage-collected
      // values.
      loadedObjectUrls = questions.flatMap((question) =>
        (question.cxxprobe?.assets ?? []).map((asset) => asset.object_url).filter(Boolean)
      );

      releaseCandidateQuestionAssets(paperAssets.current);
      paperAssets.current = loadedObjectUrls;

      const initialReferenceSheet = readReferenceSheet(index.reference_sheet);
      referenceRevisionRef.current = initialReferenceSheet?.revision ?? 0;
      referenceDueRef.current = whole !== null;
      // The paper is at least as new as the session that was read before it. A
      // correction since then has a higher revision, and the next heartbeat
      // brings it.
      statementRevisionRef.current = live.statement_revision ?? lastStatementRevisionRef.current;
      const scoring = readContestScoring(index);
      setContest((prev) => ({
        id: index.uid,
        // A reloaded paper keeps what an earlier read said.
        scoring: scoring ?? (prev?.id === index.uid ? prev.scoring : null),
        reference_sheet: initialReferenceSheet,
        title: index.title,
        start_at: index.starts_at,
        end_at: index.ends_at,
        status: index.phase === "running" ? "ACTIVE" : index.phase.toUpperCase(),
        // cxxprobe judges C++ only, so there is nothing to negotiate. The old
        // `allowed_languages` came from a contest endpoint v2 does not have.
        allowed_languages: ["C++23"],
        benchmarked: index.benchmarked === true,
      }));
      // Not under an open editor: the room would store the candidate's code
      // with this language before the drafts below are read.
      if (!paperShown) setSelectedLanguage("C++23");
      setContestPhase(index.phase);
      // `Date.parse(null)` is NaN, which compares false against everything and
      // would have quietly meant "never rings", right answer, no reasoning.
      // A practice contest has no end, so it has no bell, and saying so
      // explicitly is what keeps that true if the comparison ever changes.
      setClockSynced(true);
      setBellRung(
        isBell(
          { endsAtMs: index.ends_at ? Date.parse(index.ends_at) : null, phase: index.phase },
          serverNow()
        )
      );
      setSessionId(live.uid);
      try {
        localStorage.setItem(
          ACTIVE_SESSION_KEY,
          JSON.stringify({
            id: live.uid,
            contest_id: contestId,
            contest_title: index.title,
            updated_at: new Date().toISOString(),
          })
        );
      } catch {
        // A full device: the record setup wrote still names this sitting, and
        // the paper must open.
      }

      const answersMap: Record<string, { language: string; content: string }> = {};
      const restored: string[] = [];
      // The device buffer is primary. The server's backup copy only matters
      // when it is newer or the buffer is gone (a spare machine), which
      // `chooseRestore` decides. Without an answer the room opens as well, and
      // sends nothing until there is one (see `draftSync`). For a correction
      // the editor has the newest code: only a problem that is new needs it.
      const serverDrafts =
        paperShown && questions.every((question) => shownIds.includes(question.id))
          ? null
          : await readServerDrafts(live, questions, () => Boolean(isCurrentLoad()), earlyDrafts);
      if (!isCurrentLoad()) return;
      const restoredFiles: Record<string, EditorFile[]> = {};
      const restoredActiveFiles: Record<string, string> = {};
      const restoredEntrypoints: Record<string, string> = {};
      const keptOnDevice: Record<string, KeptAnswer> = {};
      const restoreItems: Parameters<typeof restorePaper>[2][number][] = [];
      // Every problem the editor holds is handed back as it is.
      const onScreen: Record<string, ScreenDraft> = {};
      // A first offline draft may have no server row at all. Enumerate the paper.
      for (const question of questions) {
        const mainName = mainFileName(question);
        const screen = paperShown ? screenDraftRef.current(question.id) : null;
        if (screen) {
          onScreen[question.id] = screen;
          restoreItems.push({
            id: question.id,
            mainName,
            server: null,
            fingerprint: undefined,
          });
          continue;
        }
        const server = serverDrafts?.find((draft) => draft.problem_label === question.id) ?? null;
        restoreItems.push({
          id: question.id,
          mainName,
          ...draftSync.opening(localStorage, live.uid, question, server),
        });
      }
      if (serverDrafts) draftSync.listRead = true;
      // Every problem, not only the one on screen: see `restorePaper`.
      const restoredPaper = restorePaper(
        localStorage,
        live.uid,
        restoreItems,
        heldDraftsRef.current,
        onScreen
      );
      for (const question of questions) {
        const { workspace, kept, held } = restoredPaper[question.id];
        // Held: its code exists only in memory (see `restoreProblem`).
        if (held) markUnsavedOnDevice(question.id, true);
        if (kept) keptOnDevice[question.id] = kept;
        if (workspace) {
          const files = question.multi_file_enabled
            ? workspace.files.filter((file) => !file.id.includes(":reference:"))
            : workspace.files;
          restoredFiles[question.id] = files;
          restoredActiveFiles[question.id] = files.some(
            (file) => file.id === workspace.activeFileId
          )
            ? workspace.activeFileId
            : (files[0]?.id ?? "");
          if (question.multi_file_enabled)
            restoredEntrypoints[question.id] =
              workspace.entrypoint ??
              question.entrypoint ??
              files.find((file) => isCompilationUnit(file.name))?.name ??
              "";
          answersMap[question.id] = {
            language: workspace.language,
            content:
              workspace.files.find((file) => file.id === workspace.activeFileId)?.content ??
              workspace.files[0]?.content ??
              "",
          };
          if (workspace.recovered) restored.push(question.id);
        }
      }
      setQuestionFiles(restoredFiles);
      setQuestionActiveFile(restoredActiveFiles);
      setQuestionEntrypoints(restoredEntrypoints);
      setSavedAnswers(answersMap);
      setRestoredFromDevice(restored);
      setKeptDrafts(keptOnDevice);
      if (restored.length) setHasUnsavedChanges(true);

      const submissions = submissionRefreshRef.current;
      if (paperShown && submissions && expectRejudge(submissions))
        setPaperCorrections((n) => n + 1);
      // The candidate may have changed problem while this was loading.
      const at = paperShown ? indexAfterReload(questions, activeProblemRef.current) : 0;
      setActiveQ(at);
      setQuestions(questions);
      // After the new questions: the old paper's images were released above.
      setLateImages({});
      setImagesPending(whole?.imagesPending ?? []);
      void whole?.loadLateImages(
        (label, assets, last) => {
          if (assets) {
            loadedObjectUrls.push(...assets.map((asset) => asset.object_url));
            setLateImages((shown) => ({ ...shown, [label]: assets }));
          }
          if (last) setImagesPending((labels) => labels.filter((one) => one !== label));
        },
        // Until another paper is on screen or the room is left. A correction that
        // cannot be read yet does not stop them.
        () => paperAssets.current === loadedObjectUrls && !leavingWorkspaceRef.current
      );
      if (questions.length > 0) {
        loadedTeamWorkspace.current = workspaceIdentity;
        loadQuestionWithAnswers(questions[at], answersMap, "C++23");
        setLoadError(null);
        autoLoadRetriesRef.current = 0;
      } else {
        failRetryable("Questions are not available yet. Please retry in a few seconds.");
      }
      setLoading(false);
    })().catch((error) => {
      if (!isCurrentLoad() || (error instanceof DOMException && error.name === "AbortError"))
        return;
      if (error instanceof ProctorApiError && error.code === "SESSION_DEVICE_MISMATCH") {
        void leaveMovedSession(stored.id);
        return;
      }
      if (error instanceof ProctorApiError && error.status === 401) {
        const step = onUnauthorized(unauthorizedAtRef.current, performance.now());
        unauthorizedAtRef.current = step.firstAt;
        if (step.signedOut) {
          void redirectAfterRelease("/login");
          return;
        }
        if (!roomStands) {
          setLoadError("Checking your sign-in. This page will retry in a few seconds.");
          setLoadRetryable(true);
          setLoading(false);
        }
        retryTimer = setTimeout(() => setLoadAttempt((n) => n + 1), AUTH_RECHECK_MS);
        return;
      }
      if (roomStands) return correctLater();
      if (error instanceof ProctorApiError && error.status === 404) {
        // The stored session is gone or was never ours. Go and get a real one.
        void redirectAfterRelease(`/session/onboarding?contestId=${encodeURIComponent(contestId)}`);
        return;
      }
      if (error instanceof ProctorApiError && error.status === 409 && livePhase === "ended") {
        setLoadError("This contest has ended.");
        setLoadRetryable(false);
        setLoading(false);
        return;
      }
      if (error instanceof ProctorApiError && error.status === 409) {
        // Two unrelated states both refuse the paper with a 409, and they need
        // different things from the candidate: the contest window has not opened
        // yet (wait), or the team has not finished choosing parts (go and pick,
        // or get an absent teammate marked absent). Flattening both to "has not
        // started" sent a live round hunting a clock problem that did not exist.
        failRetryable(
          TEAM_CHOOSING_DETAIL.test(error.message)
            ? TEAM_CHOOSING_MESSAGE
            : "The contest has not started yet. This page will let you in when it does."
        );
        return;
      }
      if (error instanceof ProctorApiError && error.isPermanent) {
        // Auth and other refusals: retrying will not change the answer.
        setLoadError("Unable to load contest. Return to your contest list and try again.");
        setLoadRetryable(false);
        setLoading(false);
        return;
      }
      failRetryable("Unable to load contest. Check connection and retry.");
    });

    return () => {
      disposed = true;
      abortController.abort();
      if (retryTimer) clearTimeout(retryTimer);
      // Adopted statement assets remain owned by the authorized workspace.
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    contestId,
    loadAttempt,
    entryReady,
    showTeamLobby,
    teamOwnLabel,
    nativeTeamUnsupported,
    teamProbeResult,
    entryReply,
  ]);

  /** The file that a problem of one file opens with. */
  function mainFileName(question: Question) {
    return question.starter_filename ?? questionFileName(question, "C++23");
  }

  /**
   * The server's drafts for a room that opens, or null for no answer.
   *
   * A candidate who comes back with none of the session's code on this device
   * is waiting for the only copy of it: worth some seconds more than usual, and
   * a word if it does not come. The backup goes on asking for it.
   */
  async function readServerDrafts(
    live: ProctorSession,
    paper: Question[],
    isCurrent: () => boolean,
    early: Promise<Draft[] | null> | null = null
  ): Promise<Draft[] | null> {
    const spare =
      !isFirstEntry(live) && paper.every(({ id }) => !readAnswerBuffer(localStorage, live.uid, id));
    const drafts = await answerWithin(
      async (wanted) =>
        (await early) ??
        patiently(
          () => listDrafts(live.uid),
          () => wanted() && isCurrent(),
          (trouble) => {
            if (spare && wanted() && isCurrent())
              setPaperWait({
                progress: { loaded: paper.length, total: paper.length, trouble },
              });
          }
        ),
      spare ? DRAFT_LIST_WAIT_SPARE_MS : DRAFT_LIST_WAIT_MS
    );
    if (isCurrent()) setEarlierCodeUnread(spare && drafts === null);
    return drafts;
  }

  function loadQuestionWithAnswers(
    q: Question,
    answersMap: Record<string, { language: string; content: string }>,
    language: string
  ) {
    const cxxprobeQuestion = q.judge_engine === "cxxprobe";
    const cpAllowed = q.judge_engine === "cp" ? cpLanguageLabels(q.cp?.languages) : null;
    const candidateSaved = answersMap[q.id];
    const saved =
      !cxxprobeQuestion || candidateSaved?.language === "cpp" ? candidateSaved : undefined;
    // A Polygon problem keeps the candidate's current language when the
    // contest allows it, so moving between problems does not flip C++ to
    // whatever happens to be listed first.
    let lang = cxxprobeQuestion
      ? "C++23"
      : cpAllowed
        ? cpAllowed.includes(language)
          ? language
          : cpAllowed[0]
        : language;
    let content: string;

    if (saved) {
      // Wire format → display format (e.g. "cpp17" → "C++17")
      const displayLang =
        Object.entries(LANGUAGE_ID_MAP).find(([, id]) => id === saved.language)?.[0] ??
        saved.language;
      lang = normalizeLanguageLabel(displayLang);
      if (cpAllowed && !cpAllowed.includes(lang)) lang = cpAllowed[0];
      content = saved.content;
      setSelectedLanguage(lang);
    } else {
      // Indent the starter on the way in, so a skeleton always opens tidy
      // whatever the setter pasted. Only on this branch: a saved draft is
      // the candidate's own work, and reformatting it under them on every
      // question switch would be both a surprise and a diff they did not
      // ask for.
      content = formatSource(
        q.starter_code ?? defaultStarterFor(lang),
        resolveLanguageBundle(lang)
      );
      if (cxxprobeQuestion || cpAllowed) setSelectedLanguage(lang);
    }

    setQuestionFiles((prev) => {
      if (prev[q.id]) return prev;
      if (q.multi_file_enabled) {
        const starterFiles = q.starter_files?.length
          ? q.starter_files
          : [{ path: q.entrypoint ?? q.starter_filename ?? "main.cpp", content }];
        return {
          ...prev,
          [q.id]: starterFiles.map((file) => ({
            id: `${q.id}:source:${file.path}`,
            name: file.path,
            content: file.content,
          })),
        };
      }
      const file: EditorFile = {
        id: `${q.id}:main`,
        name: q.starter_filename ?? questionFileName(q, lang),
        content,
      };
      return { ...prev, [q.id]: [file] };
    });
    setQuestionActiveFile((prev) => {
      if (prev[q.id]) return prev;
      const entrypoint =
        q.entrypoint ??
        q.starter_files?.find((file) => isCompilationUnit(file.path))?.path ??
        q.starter_filename ??
        "main.cpp";
      return {
        ...prev,
        [q.id]:
          q.multi_file_enabled && entrypoint ? `${q.id}:source:${entrypoint}` : `${q.id}:main`,
      };
    });
    if (q.multi_file_enabled)
      setQuestionEntrypoints((prev) =>
        prev[q.id]
          ? prev
          : {
              ...prev,
              [q.id]:
                q.entrypoint ??
                q.starter_files?.find((file) => isCompilationUnit(file.path))?.path ??
                q.starter_filename ??
                "main.cpp",
            }
      );
  }

  function loadQuestion(q: Question, language: string) {
    loadQuestionWithAnswers(q, savedAnswers, language);
  }

  // Starting another Run replaces only that question's selected output kind.
  // Navigation retains its attempt and lets the existing bounded poll finish.
  function resetRunPanelState(mode?: "all" | "custom") {
    runVisitRef.current += 1;
    setRunSourceSnapshot(null, mode ?? runMode);
    setRunSlices((prev) =>
      mode ? { ...prev, [mode]: EMPTY_RUN } : { all: EMPTY_RUN, custom: EMPTY_RUN }
    );
  }

  function switchQuestion(idx: number) {
    if (questions[activeQ] && sessionId) {
      handleSave();
    }
    setActiveQ(idx);
    if (!editorLocked) setHasUnsavedChanges(true);
    loadQuestion(questions[idx], selectedLanguage);
  }

  // Stable child prop, while question switching still saves the latest draft.
  const switchQuestionRef = useRef(switchQuestion);
  switchQuestionRef.current = switchQuestion;
  const onSwitchQuestion = useCallback((idx: number) => switchQuestionRef.current(idx), []);

  function handleLanguageChange(newLanguage: string) {
    if (teamPartReadOnly) return;
    const normalizedLanguage = normalizeLanguageLabel(newLanguage);
    if (questions[activeQ]?.judge_engine === "cxxprobe" && normalizedLanguage !== "C++23") {
      return;
    }
    if (
      questions[activeQ]?.judge_engine === "cp" &&
      !cpLanguageLabels(questions[activeQ]?.cp?.languages).includes(normalizedLanguage)
    ) {
      return;
    }
    setSelectedLanguage(normalizedLanguage);
    setHasUnsavedChanges(true);
    const q = questions[activeQ];
    if (!q) return;
    const changeFiles = (files: EditorFile[]) =>
      files.map((f) => {
        if (!f.id.endsWith(":main")) return f;
        return {
          ...f,
          name: questionFileName(q, normalizedLanguage),
          content: isPristineStarter(f.content) ? defaultStarterFor(normalizedLanguage) : f.content,
        };
      });
    const latest = latestActiveDraftRef.current;
    const files = changeFiles(
      latest?.sessionId === sessionId && latest.questionId === q.id ? latest.files : editorFiles
    );
    latestActiveDraftRef.current = {
      sessionId,
      questionId: q.id,
      fileId: activeFileId,
      source: files.find((f) => f.id === activeFileId)?.content ?? "",
      language: toLanguageId(normalizedLanguage),
      files,
      entrypoint:
        latest?.sessionId === sessionId && latest.questionId === q.id
          ? (latest.entrypoint ?? questionEntrypoints[q.id])
          : questionEntrypoints[q.id],
    };
    writeLocalAnswerBuffer();
    setQuestionFiles((prev) => (prev[q.id] ? { ...prev, [q.id]: changeFiles(prev[q.id]) } : prev));
  }

  function handleResetCode() {
    const question = questions[activeQ];
    if (editorLocked || teamPartReadOnly || !question || !activeFileId.endsWith(":main")) return;
    handleCodeChange(
      formatSource(
        (selectedLanguage.startsWith("C++") ? question.starter_code : null) ??
          defaultStarterFor(selectedLanguage),
        resolveLanguageBundle(selectedLanguage)
      )
    );
  }

  function handleCodeChange(value: string) {
    if (teamPartReadOnly) return;
    setHasUnsavedChanges(true);
    // An edit must NOT clear a real save failure, see save-edit-state.ts. A
    // stale "Not saved" only clears when the next real save attempt runs
    // (autosave re-fires ~600ms after this edit since hasUnsavedChanges stays
    // true), and handleSave clears + re-evaluates it from that attempt's
    // actual outcome.
    const qId = questions[activeQ]?.id ?? "";
    const currentActiveId = questionActiveFile[qId] ?? questionFiles[qId]?.[0]?.id ?? "";
    const latest = latestActiveDraftRef.current;
    const files = (
      latest?.sessionId === sessionId && latest.questionId === qId ? latest.files : editorFiles
    ).map((f) => (f.id === currentActiveId ? { ...f, content: value } : f));
    latestActiveDraftRef.current = {
      sessionId,
      questionId: qId,
      fileId: currentActiveId,
      source: value,
      language:
        latest?.sessionId === sessionId && latest.questionId === qId
          ? latest.language
          : toLanguageId(selectedLanguage),
      files,
      entrypoint:
        latest?.sessionId === sessionId && latest.questionId === qId
          ? (latest.entrypoint ?? questionEntrypoints[qId])
          : questionEntrypoints[qId],
    };
    writeLocalAnswerBuffer();
    setQuestionFiles((prev) => ({
      ...prev,
      [qId]: (prev[qId] ?? []).map((f) =>
        f.id === currentActiveId ? { ...f, content: value } : f
      ),
    }));
  }

  function replaceSourceFiles(files: EditorFile[], fileId: string, entrypoint: string) {
    const qId = questions[activeQ]?.id;
    if (!qId || !sessionId) return;
    const latest = latestActiveDraftRef.current;
    latestActiveDraftRef.current = {
      sessionId,
      questionId: qId,
      fileId,
      source: files.find((file) => file.id === fileId)?.content ?? "",
      language:
        latest?.sessionId === sessionId && latest.questionId === qId
          ? latest.language
          : toLanguageId(selectedLanguage),
      files,
      entrypoint,
    };
    writeLocalAnswerBuffer();
    setQuestionFiles((previous) => ({ ...previous, [qId]: files }));
    setQuestionActiveFile((previous) => ({ ...previous, [qId]: fileId }));
    setQuestionEntrypoints((previous) => ({ ...previous, [qId]: entrypoint }));
    setHasUnsavedChanges(true);
  }

  function addSourceFile(path: string): string | null {
    const q = questions[activeQ];
    if (!q?.multi_file_enabled || editorLocked || teamPartReadOnly)
      return "Editing is unavailable.";
    const error = sourcePathError(path);
    if (error) return error;
    const draft = activeDraftSnapshot();
    if (draft.files.length >= MAX_SOURCE_FILES)
      return `A workspace supports up to ${MAX_SOURCE_FILES} files.`;
    if (
      draft.files.some(
        (file) => file.name.toLocaleLowerCase("en-US") === path.toLocaleLowerCase("en-US")
      )
    )
      return "A file with this path already exists.";
    if (
      draft.files.some((file) => {
        const existing = file.name.toLocaleLowerCase("en-US");
        const candidate = path.toLocaleLowerCase("en-US");
        return existing.startsWith(`${candidate}/`) || candidate.startsWith(`${existing}/`);
      })
    )
      return "A file cannot also be a folder.";
    if (
      q.reference_docs?.some((doc) => {
        const reference = doc.path.toLocaleLowerCase("en-US");
        const candidate = path.toLocaleLowerCase("en-US");
        return (
          reference === candidate ||
          reference.startsWith(`${candidate}/`) ||
          candidate.startsWith(`${reference}/`)
        );
      })
    )
      return "This path is reserved by an organizer reference document.";
    const fileId = `${q.id}:source:${path}`;
    replaceSourceFiles(
      [...draft.files, { id: fileId, name: path, content: "" }],
      fileId,
      draft.entrypoint ?? questionEntrypoints[q.id]
    );
    return null;
  }

  function removeSourceFile(fileId: string) {
    const q = questions[activeQ];
    if (!q?.multi_file_enabled || editorLocked || teamPartReadOnly) return;
    const draft = activeDraftSnapshot();
    const files = draft.files.filter((file) => file.id !== fileId);
    const nextUnit = files.find((file) => isCompilationUnit(file.name));
    if (!nextUnit || files.length === draft.files.length) return;
    const oldEntry = draft.entrypoint ?? questionEntrypoints[q.id];
    const entrypoint = files.some((file) => file.name === oldEntry) ? oldEntry : nextUnit.name;
    replaceSourceFiles(files, files[0].id, entrypoint);
  }

  function setSourceEntrypoint(path: string) {
    const q = questions[activeQ];
    if (!q?.multi_file_enabled || editorLocked || teamPartReadOnly || !isCompilationUnit(path))
      return;
    const draft = activeDraftSnapshot();
    if (!draft.files.some((file) => file.name === path)) return;
    replaceSourceFiles(draft.files, draft.fileId, path);
  }

  function activeDraftSnapshot() {
    const latest = latestActiveDraftRef.current;
    if (latest?.sessionId === sessionId && latest.questionId === questions[activeQ]?.id)
      return latest;
    return {
      files: editorFiles,
      fileId: activeFileId,
      source: editorFiles.find((f) => f.id === activeFileId)?.content ?? "",
      language: toLanguageId(selectedLanguage),
      entrypoint: questionEntrypoints[questions[activeQ]?.id ?? ""],
    };
  }

  // `casesOverride` exists because this reads `customCases` out of the render
  // closure. A caller that has just queued a state update, "run this sample
  // as my own" does exactly that, would otherwise send the list as it was
  // before its own case was added.
  async function triggerRun(useCustomCases = false, casesOverride?: CustomCase[]) {
    if (!questions[activeQ] || !sessionId || isRunning) return;
    // In-flight guard: block a second POST while one is already pending so rapid
    // double-clicks / retries can't enqueue duplicate attempts.
    if (runInFlightRef.current) return;

    const mode: "all" | "custom" = useCustomCases ? "custom" : "all";
    setResultSelections((previous) => ({
      ...previous,
      [questions[activeQ].id]: { source: "run" },
    }));
    const pendingDraft = activeDraftSnapshot();
    const multiFile = questions[activeQ].multi_file_enabled === true;
    const runWorkspace = multiFile
      ? workspaceFromFiles(pendingDraft.files, pendingDraft.entrypoint ?? "")
      : null;
    const limitError = runWorkspace
      ? (sourceWorkspaceError(runWorkspace) ??
        attemptLimitError("source", useCustomCases ? toWire(casesOverride ?? customCases) : null))
      : attemptLimitError(
          pendingDraft.source,
          useCustomCases ? toWire(casesOverride ?? customCases) : null
        );
    if (limitError) {
      setRunMode(mode);
      resetRunPanelState(mode);
      patchRun(mode, { error: limitError });
      return;
    }
    runInFlightRef.current = true;
    setRunMode(mode);
    setIsRunning(true);
    resetRunPanelState(mode);
    const runVisit = runVisitRef.current;
    setSubmitError(null);

    // Persist the current code before dispatching to the judge. A failed
    // device write is surfaced by the draft status; it does not block a run,
    // which sends the source to the judge directly.
    const runDraft = pendingDraft;
    await handleSave();
    if (runVisit !== runVisitRef.current) return;

    // Dispatch the run. Unscored, judged against the samples only, and at a
    // higher priority than submissions, feedback that arrives after the
    // contest is not feedback.
    let attemptId: string | null = null;
    try {
      setRunSourceSnapshot(
        {
          fileId: runWorkspace
            ? (runDraft.files.find((file) => file.name === runWorkspace.entrypoint)?.id ??
              runDraft.fileId)
            : runDraft.fileId,
          questionId: questions[activeQ].id,
          problemTitle: questions[activeQ].title,
          filename:
            runWorkspace?.entrypoint ??
            runDraft.files.find((f) => f.id === runDraft.fileId)?.name ??
            "main.cpp",
          source:
            runWorkspace?.source_files.find((file) => file.path === runWorkspace.entrypoint)
              ?.content ?? runDraft.source,
          language: runDraft.language,
          workspaceFingerprint: runWorkspace
            ? workspaceFingerprint(runDraft.language, runWorkspace)
            : undefined,
          cases: useCustomCases ? toWire(casesOverride ?? customCases) : undefined,
        },
        mode
      );
      const created = await runAgainstSamples(sessionId, {
        problemLabel: questions[activeQ].id,
        language: runDraft.language,
        source: runDraft.source,
        ...(runWorkspace
          ? {
              sourceFiles: runWorkspace.source_files,
              entrypoint: runWorkspace.entrypoint,
              compilationUnits: runWorkspace.compilation_units,
            }
          : {}),
        // Only when the candidate pressed Run Custom. An ordinary Run must
        // send nothing here, or the samples are never reached.
        customCases: useCustomCases ? toWire(casesOverride ?? customCases) : null,
      });
      if (runVisit !== runVisitRef.current) return;
      const resolvedId = created.uid;
      attemptId = resolvedId;
      patchRun(mode, {
        result: { id: resolvedId, attempt_no: 0, status: "QUEUED" },
        attemptId: resolvedId,
      });
    } catch (caught) {
      if (runVisit !== runVisitRef.current) return;
      setIsRunning(false);
      if (caught instanceof ProctorApiError && caught.status === 429) {
        // A live countdown: "Please wait ~300s" was a number to do sums with.
        // Stops when the candidate runs again or switches problem.
        const until = performance.now() + (caught.retryAfterSeconds || 5) * 1000;
        const code = caught.code;
        const tick = () => {
          const left = (until - performance.now()) / 1000;
          if (runVisit !== runVisitRef.current) return clearInterval(timer);
          if (left <= 0) {
            clearInterval(timer);
            patchRun(mode, { error: null });
            return;
          }
          patchRun(mode, { error: runCooldownMessage(code, left) });
        };
        const timer = setInterval(tick, 1000);
        tick();
      } else if (caught instanceof ProctorApiError && caught.status === 503) {
        patchRun(mode, { error: "The judge is temporarily unavailable. Try Run again shortly." });
      } else if (caught instanceof ProctorApiError && caught.status === 401) {
        authRefusedRef.current(caught);
        patchRun(mode, { error: signInCheckMessage("Run", questions, unsavedOnDeviceRef.current) });
      } else if (caught instanceof ProctorApiError && caught.status >= 400) {
        // The server said why (a closed session, a validation error, a server
        // fault with its reference). "Could not reach the judge" was untrue.
        patchRun(mode, { error: caught.message });
      } else {
        patchRun(mode, {
          error: "Could not reach the judge. Check your connection and retry.",
        });
      }
      return;
    } finally {
      if (!attemptId && runVisit === runVisitRef.current) runInFlightRef.current = false;
    }

    // Poll for the result with exponential back-off (max ~87 s total).
    //
    // The old ladder gave up after 23.1 s, which a custom run routinely
    // outlives: it compiles the submission, compiles the IO checker when any
    // case declares expected output, and starts up to MAX_CUSTOM_CASES (20)
    // sandboxes -- all behind a queue poll, under contest load. The worker is
    // allowed 300 s. So the judge finished and the answer was simply never
    // collected, which read to a candidate as "no output".
    //
    // The tail is spaced at 6 s rather than extending the fast steps: a
    // thousand candidates polling at once is load on the API, and past the
    // first few seconds another request a second buys nothing.
    await pollRun(
      mode,
      sessionId,
      attemptId,
      runVisit,
      [
        600, 1000, 1500, 2000, 2500, 3000, 3000, 3000, 3000, 3500, 4000, 4000, 5000, 5000, 5000,
        5000, 6000, 6000, 6000, 6000, 6000, 6000,
      ],
      submissionFailure
    ).finally(() => {
      if (runVisit === runVisitRef.current) runInFlightRef.current = false;
    });
  }

  // Polls one run by uid until it has a verdict or `delays` runs out. Out of
  // budget is not the end of the run: it stays identified by
  // runResultAttemptId, and "Check again" (recheckRun) resumes polling it.
  async function pollRun(
    mode: "all" | "custom",
    sessionId: string,
    attemptId: string,
    runVisit: number,
    delays: number[],
    failureToClear: SubmissionFailure | null
  ) {
    for (const ms of delays) {
      await new Promise<void>((r) => setTimeout(r, jittered(ms)));
      if (runVisit !== runVisitRef.current) return;
      try {
        // The run is polled by its own uid, not by scanning the submission
        // list: the list deliberately excludes runs, so it never contained
        // the thing being waited for.
        const polled = await getRun(sessionId, attemptId);
        if (runVisit !== runVisitRef.current) return;
        const attempt = toAttemptRecords([polled])[0];
        if (attempt) {
          const normalized = normalizeAttemptForRunResult(attempt);
          patchRun(mode, { result: normalized });
          if (!isPendingSubmissionStatus(normalized.status)) {
            setIsRunning(false);
            if (normalized.status === "AC" && failureToClear?.clearOnRun) {
              setSubmissionErrors((previous) =>
                previous[runQuestionKey] === failureToClear
                  ? { ...previous, [runQuestionKey]: null }
                  : previous
              );
            }
            // Verdict, sample results and any compiler messages all render in the
            // run pane; a run is never a row in the attempts list below it.
            // Run records carry their own results. The submissions endpoint
            // excludes runs, so it cannot supply this attempt's sample output.
            setTestResults((prev) => ({ ...prev, [attemptId]: polled.testcases ?? [] }));
            return;
          }
        }
      } catch (caught) {
        const outcome = classifyRunPollError(caught);
        if (outcome === "transient") continue; // network error, 429, 5xx: it may still finish
        if (runVisit !== runVisitRef.current) return;
        // A definitive refusal: more polls cannot change it, and "still
        // running" would be untrue.
        setIsRunning(false);
        if (outcome === "auth") {
          authRefusedRef.current(caught as ProctorApiError);
          patchRun(mode, {
            error: signInCheckMessage("Run", questions, unsavedOnDeviceRef.current),
            timedOut: false,
          });
        } else {
          patchRun(mode, {
            error: RUN_GONE_MESSAGE,
            errorLabel: RUN_GONE_LABEL,
            timedOut: false,
          });
        }
        return;
      }
    }

    // Polling window elapsed without a terminal verdict: the submission is still
    // queued on the judge. Surface that clearly instead of leaving a silent spinner.
    if (runVisit !== runVisitRef.current) return;
    setIsRunning(false);
    patchRun(mode, { error: null, timedOut: true });
    // The timed-out state stays visible in the run pane, the run is never an
    // attempts row to navigate to.
  }

  // Recheck the pane the candidate selected, never POST a duplicate job.
  function recheckRun(mode: "all" | "custom") {
    const attemptId = runSlices[mode].attemptId;
    if (!sessionId || !attemptId || isRunning || runInFlightRef.current) return;
    runVisitRef.current += 1;
    const runVisit = runVisitRef.current;
    runInFlightRef.current = true;
    setRunMode(mode);
    patchRun(mode, { timedOut: false });
    setIsRunning(true);
    void pollRun(
      mode,
      sessionId,
      attemptId,
      runVisit,
      [0, 2000, 4000],
      runSourceChanged(mode) ? null : submissionFailure
    ).finally(() => {
      if (runVisitRef.current === runVisit) runInFlightRef.current = false;
    });
  }

  // Persist the current editor content locally. Storage failures (quota,
  // private mode) must never throw into the save/submit/exit paths, but they
  // are returned and recorded: until the next backup this buffer is the only
  // copy of the newest code.
  //
  // Unlike before, this is *read back*, see `restoreAnswer` in the bootstrap.
  // It previously wrote a key nothing consulted, while the UI told candidates
  // their work was saved locally.
  function writeLocalAnswerBuffer(): boolean {
    if (!sessionId) return false;
    const qId = questions[activeQ]?.id;
    if (!qId) return false;
    // Over, and the editor is closed: there is nothing newer than what was
    // settled (see `settledDraftsRef`).
    if (settledDraftsRef.current.has(`${sessionId}:${qId}`)) return true;
    const draft = activeDraftSnapshot();
    // A held problem's buffer is left alone; the edit is not saved on this
    // device, and is counted so (Finish, banners, backup).
    const saved =
      !heldDraftsRef.current.has(qId) &&
      writeAnswerBuffer(localStorage, sessionId, qId, {
        language: draft.language,
        // Every tab, not just the active one. Scratch tabs were persisted
        // nowhere at all: not locally and not on the server, which only ever
        // receives the active file.
        files: draft.files,
        activeFileId: draft.fileId,
        ...(questions[activeQ]?.multi_file_enabled ? { entrypoint: draft.entrypoint } : {}),
        savedAtMs: Date.now(),
        revision: draftSync.revisions[qId] ?? 0,
      });
    markUnsavedOnDevice(qId, !saved);
    return saved;
  }

  // The problems whose latest code is not in their device buffer. The backup
  // sends the editor's code for them: their buffer is not what the candidate
  // has or chose. Only a successful buffer write takes a problem off this list.
  function markUnsavedOnDevice(questionId: string, unsaved: boolean) {
    const previous = unsavedOnDeviceRef.current;
    if (previous.includes(questionId) === unsaved) return;
    const next = unsaved ? [...previous, questionId] : previous.filter((id) => id !== questionId);
    unsavedOnDeviceRef.current = next;
    setUnsavedOnDevice(next);
  }

  // Offers the next kept copy of a problem (the newest still kept), if any.
  function offerKeptDraft(questionId: string) {
    const next = sessionId ? readKeptDraft(localStorage, sessionId, questionId) : null;
    setKeptDrafts((previous) => {
      const all = { ...previous };
      if (next) all[questionId] = next;
      else delete all[questionId];
      return all;
    });
  }

  // Dismiss discards the copy offered, and only that one; an older kept copy
  // is offered next. A copy held only in memory was never stored.
  function dismissKeptDraft(questionId: string) {
    if (sessionId && !keptDrafts[questionId]?.inMemory)
      dropNewestKeptDraft(localStorage, sessionId, questionId);
    offerKeptDraft(questionId);
    // A held problem saves again from here, starting with what is on screen.
    if (heldDraftsRef.current.delete(questionId) && questions[activeQ]?.id === questionId)
      writeLocalAnswerBuffer();
  }

  // Restore swaps the kept code with the code in the editor, which is kept in
  // its place, so Restore can always be undone (see `swapKept`). Nothing on
  // screen or on this device changes unless every write succeeds.
  function restoreKeptDraft(questionId: string) {
    const kept = keptDrafts[questionId];
    // After the bell the editor is not changed; the code stays kept.
    if (!kept || !sessionId || editorLocked) return;
    const revision = draftSync.revisions[questionId] ?? 0;
    const draft = activeDraftSnapshot();
    const current: BufferedAnswer = {
      language: draft.language,
      files: draft.files,
      activeFileId: draft.fileId,
      ...(questions[activeQ]?.multi_file_enabled && draft.entrypoint
        ? { entrypoint: draft.entrypoint }
        : {}),
      savedAtMs: Date.now(),
      revision,
    };
    const writeRestored = (restored: BufferedAnswer) =>
      writeAnswerBuffer(localStorage, sessionId, questionId, {
        language: restored.language,
        files: restored.files,
        activeFileId: restored.activeFileId,
        ...(restored.entrypoint ? { entrypoint: restored.entrypoint } : {}),
        savedAtMs: Date.now(),
        revision,
      });
    // Restore never drops a stored copy unasked: with the list full the first
    // press only says so; the notice's next action ("Discard oldest and
    // restore") is the press that makes room.
    const restored = kept.inMemory
      ? keepDraft(localStorage, sessionId, questionId, current, kept.listFull === true) &&
        writeRestored(kept)
        ? kept
        : null
      : swapKeptDraft(localStorage, sessionId, questionId, current, writeRestored);
    if (!restored) {
      const listFull =
        kept.inMemory === true &&
        !kept.listFull &&
        keepWouldDrop(localStorage, sessionId, questionId, current);
      setKeptDrafts((previous) => ({
        ...previous,
        [questionId]: { ...kept, restoreFailed: true, listFull },
      }));
      return;
    }
    heldDraftsRef.current.delete(questionId);
    markUnsavedOnDevice(questionId, false);
    setQuestionFiles((previous) => ({ ...previous, [questionId]: restored.files }));
    setQuestionActiveFile((previous) => ({ ...previous, [questionId]: restored.activeFileId }));
    const { entrypoint } = restored;
    if (entrypoint)
      setQuestionEntrypoints((previous) => ({ ...previous, [questionId]: entrypoint }));
    const label = Object.entries(LANGUAGE_ID_MAP).find(([, id]) => id === restored.language)?.[0];
    if (label) setSelectedLanguage(normalizeLanguageLabel(label));
    setSavedAnswers((previous) => ({
      ...previous,
      [questionId]: { language: restored.language, content: activeContent(restored) },
    }));
    // The editor's previous code is now the copy offered: Restore undoes.
    offerKeptDraft(questionId);
  }

  function clearLocalAnswerBuffer(questionId: string) {
    if (!sessionId) return;
    clearAnswerBuffer(localStorage, sessionId, questionId);
  }

  // The copy on the device is the primary one.
  //
  // Drafts used to be PUT to the server on a debounce, with a revision
  // counter, an exponential-backoff retry, and a visible failure banner. All
  // of it is gone: the local buffer is written on every change and read back
  // on restart, so a crash or reload recovers the code without the network
  // being involved at all.
  //
  // What it buys is that a flaky connection can no longer put "Save failed,
  // retry before submitting" in front of someone mid-contest about code that
  // was never actually at risk. So work can still follow the candidate to a
  // spare machine, a silent background backup (below) copies the buffer to
  // the server when it changes; this save never waits on it.
  async function doSave(): Promise<boolean> {
    if (!questions[activeQ] || !sessionId) return false;
    const qId = questions[activeQ].id;
    const written = writeLocalAnswerBuffer();
    const draft = activeDraftSnapshot();
    // Also after a failed write: coming back to this problem takes its language
    // from here, and would otherwise take the other problem's.
    setSavedAnswers((prev) => ({
      ...prev,
      [qId]: {
        language: draft.language,
        content: draft.source,
      },
    }));
    // A failed write leaves the work dirty: nothing durable holds it.
    if (!written) return false;
    setHasUnsavedChanges(false);
    return true;
  }

  function handleSave(): Promise<boolean> {
    return doSave();
  }

  async function handleSubmitSolution() {
    if (!questions[activeQ] || !sessionId) {
      setSubmissionError("No active session is available.");
      return;
    }
    if (desktopTeamRoom && lobbyState.status !== "solo") {
      const blocked = teamSubmissionBlock(lobbyState, questions[activeQ].id);
      if (blocked) {
        setSubmissionError(blocked);
        return;
      }
    }
    // In-flight guard: block a second POST while one is pending so rapid
    // double-clicks / retries can't enqueue duplicate attempts.
    if (submitInFlightRef.current || exitInFlightRef.current) return;
    const snapshot = activeDraftSnapshot();
    const submissionWorkspace = questions[activeQ].multi_file_enabled
      ? workspaceFromFiles(snapshot.files, snapshot.entrypoint ?? "")
      : null;
    const limitError = submissionWorkspace
      ? sourceWorkspaceError(submissionWorkspace)
      : attemptLimitError(snapshot.source);
    if (limitError) {
      setSubmissionError(limitError, true);
      return;
    }
    submitInFlightRef.current = true;
    const press = ++submitPressRef.current;
    const submissionOwner = submissionRefreshRef.current;
    // Whether this press's screen still owns submissions (see each await).
    const owned = () =>
      Boolean(submissionOwner?.active) && submissionOwner === submissionRefreshRef.current;

    setIsSubmitting(true);
    setSubmissionError(null);
    setResultSelections((previous) => ({
      ...previous,
      [questions[activeQ].id]: { source: "submission" },
    }));

    // Set when this press replays a kept key whose code differs from the
    // editor's: every outcome then says the editor's code was not sent.
    let stale = false;
    try {
      const qId = questions[activeQ].id;
      const draft = snapshot;
      const submittedSource = sendableDraft(draft.language, draft.source, submissionWorkspace);
      const retryKey = `ams_pending_submission:${sessionId}:${qId}`;
      let previousRequest = submitKeyRef.current;
      // A kept key was sent before and its outcome is unknown (B-02).
      let earlierUnknown = true;
      let storedRaw: string | null;
      try {
        storedRaw = retryStore.getItem(retryKey);
      } catch {
        setSubmissionError(
          "Could not read the submission retry record on this device. Ask an invigilator before submitting."
        );
        return;
      }
      let recoveredRetry = false;
      const stored = readRetryRecord(
        storedRaw,
        sessionId,
        qId,
        acknowledgedSubmitKeysRef.current[retryKey]
      );
      if (stored) {
        previousRequest = stored;
        recoveredRetry = true;
      }
      const mint = () => ({
        sessionId,
        problemLabel: qId,
        ...submittedSource,
        idempotencyKey: newIdempotencyKey(),
        sentAt: serverNow(),
        before: allSubmissionsList
          .filter((attempt) => attempt.problem_id === qId)
          .map((attempt) => attempt.id),
      });
      if (
        !previousRequest ||
        previousRequest.sessionId !== sessionId ||
        previousRequest.problemLabel !== qId
      ) {
        previousRequest = mint();
        earlierUnknown = false;
      } else if (keptKeyIsOld(previousRequest, serverNow())) {
        // Every send of this key is past the settle window. If history shows
        // no row any of them could have made, none did: the key is retired and
        // this press is a new attempt with the code in the editor (V-02).
        const kept = previousRequest;
        const rows = await listMySubmissions(kept.sessionId, kept.problemLabel).catch(() => null);
        // Nothing is sent for a problem the candidate has left (model check S5),
        // and that problem says so.
        if (!owned()) return;
        if (activeProblemRef.current !== qId) {
          setSubmissionError(SUBMIT_SWITCHED_MESSAGE, false, "again");
          return;
        }
        // A full page may simply not reach back to the row: only a page with
        // room in it proves there is none (model check S1, saturation).
        if (rows && rows.length < SUBMISSION_HISTORY_LIMIT && !uncertainRowPresent(rows, kept)) {
          acknowledgedSubmitKeysRef.current[retryKey] = kept.idempotencyKey;
          // Under "Send earlier code again" the label is no longer true: send
          // nothing under it, clear it, and say what the next press does.
          if (armedReplay === qId && staleReplayConfirmedRef.current?.key === kept.idempotencyKey) {
            if (submitKeyRef.current?.idempotencyKey === kept.idempotencyKey)
              submitKeyRef.current = null;
            try {
              retryStore.removeItem(retryKey);
            } catch {
              // Acknowledged in memory: the next press mints a new key.
            }
            staleReplayConfirmedRef.current = null;
            setArmedReplay(null);
            setSubmissionError(SUBMIT_EARLIER_SETTLED_MESSAGE, false, "notice");
            return;
          }
          previousRequest = mint();
          earlierUnknown = false;
          recoveredRetry = false;
        }
      }
      // The key should survive a crash after server acceptance but before its
      // response arrives. A full device keeps it for as long as the app is open.
      const onDisk = retryStore.setItem(retryKey, JSON.stringify(previousRequest));
      // No record of an earlier press, on a device that could not have kept one:
      // the app may have closed before the answer. What the server lists is
      // pointed out once, since a second attempt can cost penalty time.
      const shownAt = earlierRowsShownRef.current[retryKey];
      if (
        !onDisk &&
        !earlierUnknown &&
        (shownAt === undefined || shownAt > performance.now() - 1000)
      ) {
        const rows = await listMySubmissions(sessionId, qId).catch(() => null);
        const notice = earlierRowsNotice(rows, qId, submittedSources);
        if (notice || !owned() || activeProblemRef.current !== qId) {
          // Nothing was sent under this key.
          retryStore.removeItem(retryKey);
          if (!owned()) return;
          if (activeProblemRef.current !== qId) {
            setSubmissionError(SUBMIT_SWITCHED_MESSAGE, false, "again");
            return;
          }
          earlierRowsShownRef.current[retryKey] = performance.now();
          setSubmissionError(notice, false, "notice");
          return;
        }
        // Looked at: later presses of this problem are this page's own.
        earlierRowsShownRef.current[retryKey] = -Infinity;
      }
      submitKeyRef.current = previousRequest;
      // A lost response must not make changed code (or another problem) reuse
      // the original attempt. Send the same snapshot used to select the key.
      const request = previousRequest;
      stale = earlierUnknown && replayDiffers(request, submittedSource);
      // Say what will be sent before the earlier code is sent again, and send
      // it only from a button that says so: `armedReplay` is this render's.
      const armed = staleReplayConfirmedRef.current;
      if (stale && (armed?.key !== request.idempotencyKey || armedReplay !== qId)) {
        staleReplayConfirmedRef.current = { key: request.idempotencyKey, at: performance.now() };
        setArmedReplay(qId);
        setSubmissionError(SUBMIT_STALE_CONFIRM_MESSAGE, false, "again");
        return;
      }
      // Within a second of the announcement: a double click, not a decision.
      if (stale && armed && performance.now() - armed.at < 1000) {
        setSubmissionError(SUBMIT_STALE_CONFIRM_MESSAGE, false, "again");
        return;
      }
      // Any press past this point settles the announcement for this problem,
      // whether it replays the earlier code or sends the editor's.
      setArmedReplay((current) => (current === qId ? null : current));
      // The settle window runs from the latest send whose outcome is unknown.
      // Recorded before every send (a crash mid-send leaves it unknown), and
      // put back when the API answers that send with a refusal (below).
      let beforeThisSend = request.lastSentAt;
      let thisSendAt: number | undefined;
      const recordSend = (at: number | undefined) => {
        request.lastSentAt = at;
        retryStore.setItem(retryKey, JSON.stringify(request));
      };
      // Undo this send's record after the API refused it, only while the
      // stored record still describes this very send (same key, this send's
      // time) and this screen still owns submissions: a newer screen's later
      // uncertain send must keep its own window.
      const putBack = () => {
        if (!submissionOwner?.active || submissionOwner !== submissionRefreshRef.current) return;
        try {
          const stored = JSON.parse(retryStore.getItem(retryKey) ?? "null");
          if (stored?.idempotencyKey !== request.idempotencyKey || stored.lastSentAt !== thisSendAt)
            return;
        } catch {
          return;
        }
        recordSend(beforeThisSend);
      };
      const post = () => {
        beforeThisSend = request.lastSentAt;
        thisSendAt = serverNow();
        recordSend(thisSendAt);
        return submitSolution(request.sessionId, {
          problemLabel: request.problemLabel,
          language: request.language,
          source: request.source,
          ...(request.sourceFiles
            ? {
                sourceFiles: request.sourceFiles,
                entrypoint: request.entrypoint,
                compilationUnits: request.compilationUnits,
              }
            : {}),
          idempotencyKey: request.idempotencyKey,
        });
      };
      let created;
      try {
        created = await post();
      } catch (first) {
        // After every await: a screen that no longer owns submissions sends
        // and writes nothing; the kept key settles on the next press.
        if (!owned()) return;
        let caught = first;
        // An unexplained 503 leaves the outcome unknown. Sending the same key
        // once more cannot create a second attempt and usually settles it.
        if (caught instanceof ProctorApiError && submitRefusal(caught).probe) {
          earlierUnknown = true;
          // Not at once: it would meet whatever refused the first. Submit stays
          // busy meanwhile. Gone from the room or the problem by then: no send,
          // the key is kept for the next press.
          const refused = caught;
          await new Promise((resume) => setTimeout(resume, submitRetryDelayMs(refused)));
          if (!owned()) return;
          if (activeProblemRef.current !== qId) {
            setSubmissionError(
              submitRefusal(refused).message + (stale ? editorNote(true) : ""),
              false,
              "again"
            );
            return;
          }
          try {
            created = await post();
          } catch (second) {
            if (second instanceof ProctorApiError) caught = second;
          }
          if (!owned()) return;
        }
        if (!created) {
          if (!(caught instanceof ProctorApiError)) throw caught;
          const refused = caught;
          // See `submitRefusal` for when a key is retired and when it is kept.
          let refusal = submitRefusal(refused, earlierUnknown);
          // A refused replay: a finished request that made no row.
          if (refusal.resolve) {
            putBack();
            const last = request.lastSentAt ?? request.sentAt;
            refusal = {
              ...refusal,
              message:
                typeof last === "number"
                  ? (refused.status === 429 ? `${rateLimitWait(refused)} ` : "") +
                    heldKeyMessage((last + SUBMIT_SETTLE_MS - serverNow()) / 60_000)
                  : refusal.message,
            };
          }
          // A row an earlier send may have made belongs in Attempts; it is not
          // claimed as this send's (V-02, see `uncertainRowPresent`).
          // A row the server kept as FAILED belongs in Attempts too.
          if (refusal.resolve || refused.status === 503) void fetchSubmissions();
          // A 401 keeps the key (not a final answer for it) and goes to the
          // room's sign-in check rather than showing the server's words.
          if (refused.status === 401) {
            authRefusedRef.current(refused);
            refusal = {
              ...refusal,
              message: signInCheckMessage("Submit", questions, unsavedOnDeviceRef.current),
            };
          }
          if (refusal.retireKey) {
            if (submitKeyRef.current === request) submitKeyRef.current = null;
            acknowledgedSubmitKeysRef.current[retryKey] = request.idempotencyKey;
            try {
              retryStore.removeItem(retryKey);
            } catch {
              retryStore.setItem(retryKey, JSON.stringify({ acknowledged: true }));
            }
          }
          // A kept key is an open question that the next press settles.
          setSubmissionError(
            refusal.message + (stale ? editorNote(!refusal.retireKey) : ""),
            false,
            refusal.retireKey ? "failed" : "again"
          );
          return;
        }
      }
      if (!owned()) return;
      // A success reply that names no row may still have created one (V-02).
      if (!isSubmitReceipt(created)) {
        setSubmissionError(
          SUBMIT_UNKNOWN_MESSAGE + (stale ? editorNote(true) : ""),
          false,
          "again"
        );
        return;
      }

      // Accepted, so this click is finished with. The next one is a new
      // attempt and must not be deduplicated against this.
      // Released only if it is still this press's key, not another problem's.
      if (submitKeyRef.current === request) submitKeyRef.current = null;
      acknowledgedSubmitKeysRef.current[retryKey] = request.idempotencyKey;
      let cleanupFailed = false;
      try {
        retryStore.removeItem(retryKey);
      } catch {
        // A small tombstone lets a restarted app distinguish an acknowledged
        // attempt from one whose response was lost.
        cleanupFailed = !retryStore.setItem(retryKey, JSON.stringify({ acknowledged: true }));
      }
      if (cleanupFailed)
        setSubmissionError(
          "Submission accepted, but this device could not clear its retry record. A retry after restart may return this attempt; ask an invigilator if you need another.",
          false,
          { received: request }
        );
      else if (recoveredRetry || stale)
        setSubmissionError(
          "Confirmed an earlier submission request. Check the attempt list before submitting again." +
            (stale ? editorNote(false) : ""),
          false,
          { received: request }
        );
      setSubmittedSources((prev) => ({
        ...prev,
        [created.uid]: {
          source: request.source,
          language: request.language,
        },
      }));
      if (
        submissionOwner?.active &&
        submissionOwner === submissionRefreshRef.current &&
        submissionOwner.sessionId === sessionId
      ) {
        const receipt = toAttemptRecords([created])[0];
        receipt.attempt_no =
          Math.max(
            0,
            ...allSubmissionsList
              .filter((entry) => entry.problem_id === receipt.problem_id)
              .map((entry) => entry.attempt_no)
          ) + 1;
        submissionOwner.accepted.set(receipt.id, receipt);
        setAllSubmissionsList((previous) => {
          if (previous.some((attempt) => attempt.id === receipt.id)) return previous;
          return [receipt, ...previous];
        });
        setTestResults((previous) => ({ ...previous, [receipt.id]: receipt.testcases }));
      }
    } catch (err: any) {
      setSubmissionError(
        (err.message || "An unexpected error occurred.") + (stale ? editorNote(true) : ""),
        false,
        "again"
      );
      return;
    } finally {
      // Only the press that holds the flag releases it.
      if (submitPressRef.current === press) {
        setIsSubmitting(false);
        submitInFlightRef.current = false;
      }
    }
    // Acceptance is complete; history refresh must not block Finish or hold
    // the POST guard, and its completion must not clear a newer request.
    await fetchSubmissions(true);
  }

  // Exit teardown: release every OS-level lock and stop proctoring. This MUST run
  // on every exit path, confirmed or not, so a network failure can never trap a
  // candidate inside the locked-down shell. Every step is failure-tolerant.
  async function runExitTeardown(
    preserveSession = false,
    startedExitPhoto?: Promise<void>
  ): Promise<boolean> {
    // The sitting ends here, before anything is released: a detector that
    // fires during or after the release must not flag a finished candidate.
    // What the queue already holds still leaves with the exit photo below.
    if (!sittingOverRef.current) {
      focusLeaveRef.current?.close();
      staffEvents.close();
    }
    sittingOverRef.current = true;
    setViolationSession(null);
    setNativeStreamSession(null);
    const watchersEnded = endNativeWatchers(window.__TAURI__);
    try {
      clearSetupHandoff(sessionStorage);
    } catch {
      /* Storage is inaccessible. */
    }
    let released = true;
    try {
      // Remember which session this was before dropping it. The results
      // screen opens after this runs and has nothing else to go on.
      const stored = readStoredSession();
      if (!preserveSession && stored && stored.id === sessionId) {
        const finished = localStorage.getItem(ACTIVE_SESSION_KEY);
        if (finished) localStorage.setItem(STORAGE_KEYS.LAST_SESSION, finished);
        localStorage.removeItem(ACTIVE_SESSION_KEY);
        const participant = currentParticipantUid();
        if (participant)
          localStorage.setItem(
            finishedContestKey(participant, stored.contest_id),
            JSON.stringify({ id: stored.id, confirmed_at: Date.now() })
          );
      }
    } catch {
      // ignore storage errors
    }
    // Capture reads the bearer synchronously before upload starts. An already
    // started photo is reused after sign-out; upload never gates local recovery.
    void (startedExitPhoto ?? exitPhotoRef.current()).catch(() => {});
    cameraClosedRef.current = true;
    try {
      cameraSession.release();
    } catch {
      released = false;
    }
    cameraStreamRef.current = null;
    setCameraStream(null);
    // Watchers fall silent before the window leaves full screen.
    await watchersEnded;
    const release = await releaseDeviceControls();
    const pending = releaseRestoreStatus(release);
    setRestoreStatus(
      released
        ? pending
        : {
            pending: true,
            items: [
              ...(pending?.items ?? []),
              { label: "Camera release could not be confirmed", fix_command: "" },
            ],
          }
    );
    released = released && (release.outcome === "confirmed" || release.outcome === "browser");
    return released;
  }

  // Redirects release native controls without finishing the exam or removing
  // its recovery record. Upload credentials and the recording binding are
  // dropped once the release has finished and the spool has been flushed.
  function requestLeave() {
    // Refresh local persistence before describing it in the confirmation.
    let saved = false;
    try {
      saved = redirectSaveRef.current() && unsavedOnDeviceRef.current.length === 0;
    } catch {
      /* Save state remains unverified. */
    }
    setLeaveDraftSaved(saved);
    setSubmitConfirm(false);
    setLeaveConfirm(true);
  }

  function leaveMovedSession(movedSessionId: string) {
    try {
      if (readStoredSession()?.id === movedSessionId) localStorage.removeItem(ACTIVE_SESSION_KEY);
    } catch {
      // Native controls must still release when local recovery storage is unavailable.
    }
    return redirectAfterRelease(MOVED_SESSION_HOME, true);
  }

  async function redirectAfterRelease(destination: string, allowPendingFinish = false) {
    if (
      redirectInFlightRef.current ||
      (exitInFlightRef.current && !allowPendingFinish && !leavingWorkspaceRef.current)
    )
      return;
    leavingWorkspaceRef.current = true;
    setLeaveConfirm(false);
    redirectInFlightRef.current = true;
    setPendingRedirect(destination);
    setLoadError(null);
    let signedOut = false;
    const signOut = () => {
      if (destination === "/login" && !signedOut) {
        endParticipantSession("expired", clearQueryCache);
        signedOut = true;
      }
    };
    let revoked = true;
    let exitPhoto: Promise<void> | undefined;
    try {
      try {
        redirectSaveRef.current();
      } catch {
        // Storage failures must never prevent releasing native controls.
      }
      if (destination === "/login") {
        // Start the evidence request while its bearer still exists, then revoke
        // credentials immediately. Do not wait for optional evidence delivery.
        exitPhoto = exitPhotoRef.current().catch(() => {});
        signOut();
      }
      // Start local restoration before credential cleanup. A stalled event
      // stream must not delay restoring fullscreen, input or network controls.
      const releaseWork = runExitTeardown(
        true,
        destination === MOVED_SESSION_HOME ? Promise.resolve() : exitPhoto
      );
      const revokeWork = (async () => {
        try {
          const bridge = window.__TAURI__;
          if (bridge) {
            // After the release, so a cleanup failure is still recorded
            // against the session; then send what is spooled, then disarm.
            // The binding goes too: nothing at Home belongs to the sitting.
            await releaseWork.catch(() => false);
            await flushNativeEvents(bridge);
            await withTimeout(
              bridge.core.invoke("configure_event_stream", {
                apiUrl: "",
                sessionId: null,
                token: null,
              }),
              5000,
              "Credential cleanup timed out"
            );
          }
        } catch {
          revoked = false;
        }
      })();
      const [released] = await Promise.all([releaseWork, revokeWork]);
      if (released && revoked) {
        router.replace(destination);
      } else {
        setLoadError(
          "Device cleanup could not be confirmed. Session recovery is kept, but a local draft is not a submitted solution. Retry restoration; ask an invigilator if device controls remain restricted."
        );
      }
    } finally {
      signOut();
      redirectInFlightRef.current = false;
    }
  }

  // A finish acknowledgement and a draft-save acknowledgement are separate.
  // Retry is bounded; teardown still runs on failure so nobody is trapped.
  async function handleSubmitConfirmed() {
    if (exitInFlightRef.current || leavingWorkspaceRef.current) return;
    // Check the ref as well as disabling the button: React may not have rendered
    // the submitting state yet when a second action arrives. Judging can continue
    // after acceptance; only the outstanding submission request blocks finish.
    if (submitInFlightRef.current) {
      setSubmitError(
        "Wait for your solution submission to finish before finishing the attempt. You can still leave the workspace."
      );
      return;
    }
    exitInFlightRef.current = true;
    setSubmitConfirm(false);
    setShowSupportModal(false);
    setSubmitError(null);
    setSubmitWarning(null);
    setFinishAnswered(false);
    setTimeUpState("submitting");
    const lastSave = createLastSave((isOver) => lastDraftSaveRef.current(isOver));
    const finish = () =>
      requestFinish({
        save: async () => {
          const saved = await handleSave();
          await lastSave();
          return saved;
        },
        isCancelled: () => leavingWorkspaceRef.current,
        finish: async () => {
          if (leavingWorkspaceRef.current) throw new Error("Workspace left");
          const controller = new AbortController();
          try {
            return await withTimeout(
              (async () => {
                const response = await postJsonKeepalive(
                  `${API_URL}/participant/sessions/${sessionId}/finish`,
                  undefined,
                  { headers: authHeaders(), signal: controller.signal }
                );
                // Read on success too: the session it returns says whether
                // this finish was recorded or the server had closed it first.
                const body = await response.json().catch(() => null);
                return { ok: response.ok, json: async () => body };
              })(),
              10000,
              "Finish response timed out"
            );
          } catch (error) {
            controller.abort();
            throw error;
          }
        },
        wait: (attempt) =>
          new Promise<void>((resolve) =>
            setTimeout(
              resolve,
              Math.min(1500 * 2 ** attempt, 8000) + Math.round(Math.random() * 400)
            )
          ),
      });
    // Abandoned in a contest running again: the receipt says so. Finishing
    // never enters the session again: the device is released right after,
    // and a session reopened then left unfinished would be active with no
    // proctoring. The candidate re-enters through setup instead.
    const receipt = sessionId ? await finish() : { confirmed: false, draftSaved: false };
    // Leaving retains recovery for normal server reconciliation. A late finish
    // reply must not clear another session or navigate back into this workspace.
    if (leavingWorkspaceRef.current) return;
    // Closed at the end of the contest, or ended by an invigilator: as final
    // as a confirmed finish, with nothing to retry and nothing to resume.
    const { view, settled } = finishReceiptView(receipt);
    if (settled) setFinishAnswered(true);
    let draftSaved = receipt.draftSaved && unsavedOnDeviceRef.current.length === 0;
    // Over for certain: starter code nobody changed need not stay on this
    // device, nor what the server already holds. Anything else stays (see
    // `clearSettledDrafts`). A failure here must never stand between the
    // candidate and the release below.
    if (settled && sessionId) {
      try {
        const serverHolds = knownOnServer(
          draftSync.server,
          draftSync.revisions,
          draftSync.serverRevisions,
          resumeCountRef.current,
          receipt.resumeCount
        );
        const { cleared, onServer } = clearSettledDrafts(
          localStorage,
          sessionId,
          questions,
          serverHolds,
          new Set([...heldDraftsRef.current, ...unsavedOnDeviceRef.current]),
          (question, buffered) =>
            isStarterCopy(question, buffered, (source, language) =>
              formatSource(source, resolveLanguageBundle(language))
            )
        );
        for (const id of cleared) settledDraftsRef.current.add(`${sessionId}:${id}`);
        const drafts = finalDrafts(
          localStorage,
          sessionId,
          questions,
          serverHolds,
          onServer,
          unsavedOnDeviceRef.current,
          heldDraftsRef.current,
          editorDraft
        );
        if (unsavedOnDeviceRef.current.length > 0) draftSaved = drafts.unsaved.length === 0;
        setFinalDraftNote(finalDraftText(drafts));
      } catch {
        // The copies stay, and Home asks about them.
      }
    }
    setFinalDraftSaved(draftSaved);
    if (!draftSaved)
      setSubmitWarning(
        "The latest draft could not be saved on this device. Previously acknowledged submissions are separate from draft saves."
      );
    try {
      await runExitTeardown(!settled);
    } finally {
      // Keep the workspace locked, but allow an explicit bounded finish retry.
      // An unconfirmed request must retain Home's Resume recovery record.
      if (!settled) exitInFlightRef.current = false;
      // The device is released and the receipt stays on screen, possibly for
      // hours on an unattended machine. Native watchers (sleep, focus) must
      // stop attributing to this session; what they recorded so far uploads.
      stopNativeRecording(window.__TAURI__);
      setTimeUpState(view);
    }
  }

  // Called by the countdown timer when end_at is reached.
  // Auto-submits the session so candidates never need to manually click "Submit & Exit".
  /**
   * The bell. Locks the room; submits nothing.
   *
   * It used to auto-submit and tear the session down. Two problems with that:
   * a half-finished attempt got judged on the candidate's behalf, and a
   * failed final submit still rendered under the heading "You're all done".
   * The contest ending is not an instruction to send work, the server
   * refuses submissions past the deadline anyway (409), so anything sent here
   * could only fail.
   *
   * The candidate keeps their screen, keeps their code, and leaves by their
   * own hand via Submit & Exit.
   */
  function handleContestExpiry() {
    if (bellRung) return;
    setBellRung(true);
    setSubmitConfirm(false);
    setRunSlices((prev) => ({
      all: { ...prev.all, error: null },
      custom: { ...prev.custom, error: null },
    }));
    setSubmissionError(null);
    // One last draft write. If the server has already closed the window it
    // answers 409, which `doSave` renders as "the contest ended" rather than
    // as a save failure.
    void handleSave();
  }

  // The contest is running again but the server still holds this session
  // closed (see `session-reopen.ts`): replay the entry gate's own idempotent
  // request, and keep the editor locked until the session is active.
  const [sessionReopen, setSessionReopen] = useState<ReopenState>("idle");
  const reopenerRef = useRef<ReturnType<typeof createSessionReopener> | null>(null);
  reopenerRef.current ??= createSessionReopener(setSessionReopen);
  const reopenSessionRef = useRef((_live: { status: string; phase: string }) => {});
  reopenSessionRef.current = (live) => {
    // Finishing or leaving (C-02): the heartbeat outlives the sitting, and a
    // released device must never reopen the session it just closed.
    if (sittingOverRef.current || exitInFlightRef.current || leavingWorkspaceRef.current) return;
    reopenerRef.current?.(live, replayEntry);
  };
  /** The entry gate's own idempotent request: same attempt, same device. */
  async function replayEntry() {
    const handoff = sessionId ? readSetupHandoff(sessionStorage, contestId, sessionId) : null;
    if (!handoff) throw new Error("No entry attempt to replay");
    const reopened = await startSession({
      contestUid: contestId,
      entryAttemptId: handoff.entryAttemptId,
      deviceFingerprint: getOrCreateDeviceId(),
    });
    // Draft backup turned itself off on the closed session's first 409.
    if (reopened.status === "active") draftSync.closed = false;
    return reopened;
  }

  // CountdownBadge can stay memoized without capturing an outdated save handler.
  const expiryHandlerRef = useRef(handleContestExpiry);
  expiryHandlerRef.current = handleContestExpiry;
  const onContestExpiry = useCallback(() => expiryHandlerRef.current(), []);

  // Ten minutes after the bell, leave as if Submit & Exit had been pressed.
  // A candidate who walked away otherwise leaves a lab Mac locked until
  // someone finds it; the paper is closed, so nothing can be lost. A ref, so
  // the timer runs the current handler and its in-flight guards.
  const finishHandlerRef = useRef(handleSubmitConfirmed);
  finishHandlerRef.current = handleSubmitConfirmed;
  useEffect(() => {
    if (!bellRung) return;
    // A solution request still in flight at the mark delays it, never cancels it.
    return scheduleAutoFinish({
      finish: () => void finishHandlerRef.current(),
      busy: () => submitInFlightRef.current,
      delayMs: AUTO_FINISH_AFTER_BELL_MS,
    });
  }, [bellRung]);

  // Leaving the contest room by any route ends the exam's use of the camera.
  // The submit teardown releases it too, but a redirect (session already
  // finished, sign-in expired) left the camera light on.
  useEffect(() => () => cameraSession.release(), []);

  // Claim the system media controls (Now Playing, media keys) so they cannot
  // pause the camera feed.
  useEffect(() => {
    const session = navigator.mediaSession;
    if (!session) return;
    const actions: MediaSessionAction[] = ["play", "pause", "stop"];
    for (const action of actions) {
      try {
        session.setActionHandler(action, () => {});
      } catch {
        // An action this WebKit does not support.
      }
    }
    return () => {
      for (const action of actions) {
        try {
          session.setActionHandler(action, null);
        } catch {}
      }
    };
  }, []);

  useEffect(() => {
    if (!entryReady) return;
    if (loading && !desktopTeamRoom) return; // The secured lobby also mounts the camera.
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError("Camera access is unavailable in this environment.");
      setProctoringOk(false);
      setFaceStatus("away");
      return;
    }

    let cancelled = false;
    let acquiring = false;
    let bindingGeneration = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRetry = (callback: () => void, delay: number) => {
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!cancelled) callback();
      }, delay);
    };

    const stopStream = (stream: MediaStream | null) => {
      if (stream) cameraSession.releaseVideo(stream, { preserveRecovery: true });
    };

    // Asking again could open the system's question over the exam.
    const isPermissionRefusal = (msg: string) =>
      /NotAllowed|not allowed|denied|Permission/.test(msg);

    const displayCameraError = (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return isPermissionRefusal(msg)
        ? "Camera access was denied. Please check your system settings to grant camera permission."
        : msg.includes("NotFound") || msg.includes("not found")
          ? "No camera was found. Please ensure your camera is connected securely."
          : "Camera is currently unavailable. Please check your camera settings and try again.";
    };

    async function bindStream(stream: MediaStream, attempt: number) {
      const binding = ++bindingGeneration;
      const video = cameraVideoRef.current;
      if (!video) {
        if (attempt < 3) {
          scheduleRetry(() => {
            if (!cancelled) void bindStream(stream, attempt + 1);
          }, 150);
        }
        return;
      }

      const ready = await attachVideoStream(video, stream);
      if (cancelled || binding !== bindingGeneration || cameraStreamRef.current !== stream) return;

      setCameraVideoReady(ready);
      if (!ready) setProctoringOk(false);
      if (!ready && attempt < 2) {
        stopStream(stream);
        scheduleRetry(() => {
          if (!cancelled) void acquire(attempt + 1);
        }, 700);
      } else if (!ready) {
        setCameraError(
          "Camera opened, but no video frames were received. Close other camera apps and try again."
        );
      }
    }

    async function acquire(attempt = 0) {
      if (cameraClosedRef.current || cancelled || acquiring) return;
      acquiring = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      try {
        // Through the shared session, so the track onboarding already opened
        // is adopted rather than the device being closed and reopened across
        // the navigation. On a webcam slow to hand its handle back, that
        // second open is what surfaced as NotReadableError, a candidate
        // arriving at the contest with a dead camera that had worked a minute
        // earlier, and a message telling them to check their settings.
        const stream = await withTimeout(cameraSession.ensure(), 8000, "Camera request timed out");
        if (cancelled) return;

        cameraStreamRef.current = stream;
        // Honor the current toggles on every (re)acquisition: camera defaults
        // on, microphone defaults off until the contestant enables it.
        switchCamera(stream, cameraEnabledRef.current);
        stream.getAudioTracks().forEach((t) => (t.enabled = micEnabledRef.current));
        setCameraStream(stream);
        setCameraVideoReady(false);
        setCameraError(null);
        void bindStream(stream, attempt);
        // The microphone is advisory. A slow permission/device request must
        // not hold an already-open camera behind its eight-second deadline.
        // Add audio to the bound stream only while this acquisition owns it.
        void cameraSession
          .ensure({ audio: true })
          .then((withAudio) => {
            if (cancelled || cameraClosedRef.current || cameraStreamRef.current !== stream) return;
            if (stream.getVideoTracks()[0]?.readyState !== "live") return;
            for (const track of withAudio.getAudioTracks()) {
              track.enabled = micEnabledRef.current;
              if (!stream.getAudioTracks().includes(track)) stream.addTrack(track);
              // A microphone that came back while no stream was bound had
              // nothing to attach to. Settle its notice and restore here.
              syncMicTrackRef.current(track);
            }
          })
          .catch(() => {
            // Microphone refusal/timeouts must not interrupt video monitoring.
          });
      } catch (err) {
        if (cancelled || cameraClosedRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        // `NotFound` belongs here. A camera unplugged mid-exam fails the
        // retry with NotFoundError, which was not in this list, so the one
        // scheduled attempt gave up and monitoring stayed down until the
        // candidate reloaded, behind a soft-block overlay with no button.
        // Retrying costs nothing: permission is already granted, so a failed
        // open is silent, and `cameraSession` reopens on replug anyway.
        const shouldRetry =
          attempt < 2 &&
          (msg.includes("NotReadable") ||
            msg.includes("NotFound") ||
            msg.includes("Abort") ||
            msg.includes("busy") ||
            msg.includes("timed out"));

        if (shouldRetry) {
          scheduleRetry(() => {
            if (!cancelled) void acquire(attempt + 1);
          }, 900);
          return;
        }

        setCameraVideoReady(false);
        setProctoringOk(false);
        setFaceStatus("away");
        setCameraError(displayCameraError(err));
        if (!isPermissionRefusal(msg)) scheduleRetry(acquireAgain, CAMERA_RETRY_MS);
      } finally {
        acquiring = false;
      }
    }

    // One quiet attempt, unless the candidate has switched the camera off.
    function acquireAgain() {
      if (cameraEnabledRef.current) void acquire(2);
      else scheduleRetry(acquireAgain, CAMERA_RETRY_MS);
    }

    void acquire();

    // A camera unplugged mid-exam previously produced no event at all: the
    // preview froze on its last frame and presence monitoring quietly stopped
    // seeing a face, which reads to a proctor exactly like a candidate who
    // walked away.
    const unsubscribe = cameraSession.subscribe((status) => {
      if (cancelled) return;
      if (status === "live") {
        // It came back -- replugged, or unmuted by whatever had claimed it.
        // Without this the error banner and the soft block stayed up after
        // the camera was working again, and only a reload cleared them.
        setCameraError(null);
        void acquire();
        return;
      }
      if (status !== "lost") return;
      // Keep the audio handle reachable by the microphone toggle while the
      // video is lost. Hide the camera stream and invalidate old preview work.
      bindingGeneration += 1;
      setCameraStream(null);
      setCameraVideoReady(false);
      setProctoringOk(false);
      if (retryTimer) clearTimeout(retryTimer);
      setCameraError("The camera was disconnected. Reconnect it to resume monitoring.");
      scheduleRetry(() => {
        if (!cancelled) void acquire();
      }, 1500);
    });

    return () => {
      cancelled = true;
      unsubscribe();
      if (retryTimer) clearTimeout(retryTimer);
      // The stream is not stopped here. It belongs to `cameraSession`, and
      // this effect re-runs on `loading`, tearing the device down on a
      // re-render is the failure this whole module exists to prevent.
      cameraStreamRef.current = null;
      setCameraVideoReady(false);
    };
  }, [loading && !desktopTeamRoom, cameraPickKey, entryReady]);

  useEffect(() => {
    if (!sessionId || heartbeatOver) return;

    let cancelled = false;
    let recheckTimer: ReturnType<typeof setTimeout> | null = null;
    let quickTimer: ReturnType<typeof setTimeout> | null = null;
    let quickTries = 0;
    let latestRequest = 0;
    let acceptedSuccess = 0;
    let authExpired = false;
    let terminal = false;
    let requestedReferenceRevision = 0;
    let referenceTimer: ReturnType<typeof setTimeout> | null = null;
    let announcementTimer: ReturnType<typeof setTimeout> | null = null;
    let statementTimer: ReturnType<typeof setTimeout> | null = null;
    let requestedAnnouncementRevision = seenRevisionRef.current;

    // Same shape as refreshReference below, for the same reasons: guarded
    // against overlap, staggered so a thousand clients do not arrive at
    // once, and leaving the revision unseen on failure so the next
    // heartbeat retries rather than losing a postponement to one bad
    // request.
    // Fetched with the session's contest id, without waiting for the contest
    // load: the neutral entry screen shows announcements while the load waits
    // for the team probe. A loaded contest that is another one drops them.
    const announcementsFor = () => (activeContestIdRef.current ?? contestId) === contestId;
    const refreshAnnouncements = async () => {
      announcementTimer = null;
      if (cancelled || authExpired || !announcementsFor() || announcementFetchInFlightRef.current)
        return;
      if (requestedAnnouncementRevision <= seenRevisionRef.current) return;
      announcementFetchInFlightRef.current = true;
      const expectedRevision = requestedAnnouncementRevision;
      try {
        const payload = await listAnnouncements(contestId);
        if (cancelled || authExpired || !announcementsFor()) return;
        seenRevisionRef.current = expectedRevision;
        setAnnouncements(readAnnouncements(payload));
      } catch (caught) {
        if (cancelled || authExpired) return;
        if (caught instanceof ProctorApiError && caught.status === 401) unauthorized(caught);
        // Revision deliberately not advanced: retried on the next heartbeat.
      } finally {
        announcementFetchInFlightRef.current = false;
      }
    };

    const refreshReference = async () => {
      referenceTimer = null;
      if (
        cancelled ||
        authExpired ||
        terminal ||
        activeContestIdRef.current !== contestId ||
        referenceFetchInFlightRef.current
      )
        return;
      if (requestedReferenceRevision === referenceRevisionRef.current) return;
      referenceFetchInFlightRef.current = true;
      const requestAtFetch = latestRequest;
      const expectedRevision = requestedReferenceRevision;
      try {
        const latest = await getPublishedReferenceSheet(contestId);
        if (
          cancelled ||
          authExpired ||
          terminal ||
          activeContestIdRef.current !== contestId ||
          latest.revision !== expectedRevision ||
          expectedRevision !== requestedReferenceRevision
        )
          return;
        const sheet = readReferenceSheet(latest.reference_sheet);
        if ((sheet?.revision ?? 0) !== latest.revision) return;
        referenceRevisionRef.current = latest.revision;
        referenceDueRef.current = false;
        setContest((prev) => (prev?.id === contestId ? { ...prev, reference_sheet: sheet } : prev));
      } catch (caught) {
        if (
          cancelled ||
          authExpired ||
          terminal ||
          activeContestIdRef.current !== contestId ||
          requestAtFetch < acceptedSuccess
        )
          return;
        if (caught instanceof ProctorApiError && caught.status === 401) unauthorized(caught);
        // Keep the last published sheet offline; retry a changed revision on the next heartbeat.
      } finally {
        referenceFetchInFlightRef.current = false;
      }
    };

    // AUTH-1: one 401 is provisional; it signs out only if it repeats after a
    // recheck (see `auth-loss.ts`). Every 401 path here goes through this.
    const unauthorized = (caught: ProctorApiError) => {
      const step = onUnauthorized(unauthorizedAtRef.current, performance.now());
      unauthorizedAtRef.current = step.firstAt;
      if (step.signedOut) {
        authExpired = true;
        // A revoked login cannot sign in again: tell the login page why.
        if (/revoked/i.test(caught.message)) rememberLoginNotice("revoked");
        // The token expired mid-exam. Keep `ams_active_session` so the
        // resume path still has something to resume.
        void redirectAfterRelease("/login");
        return;
      }
      // Provisional: recheck soon rather than at the next minute's beat.
      if (recheckTimer === null) {
        recheckTimer = setTimeout(() => {
          recheckTimer = null;
          void beat();
        }, AUTH_RECHECK_MS);
      }
    };

    /** What a session reply means for the room, whichever request brought it. */
    const accept = (live: ProctorSession) => {
      unauthorizedAtRef.current = null;
      resumeCountRef.current = live.resume_count;
      sessionStartedAtRef.current = live.started_at;
      quickTries = 0;
      // A server reply is stronger evidence than navigator.onLine's hint.
      setBrowserOnline(true);
      setHeartbeatState((prev) => onHeartbeatSuccess(prev, Date.now()));

      // The server's word on where we are, once a minute. This corrects any
      // drift and is authoritative over local deadline arithmetic.
      setContestPhase(live.phase);
      setClockSynced(true);

      // An announcement is waiting. Staggered like the reference refresh
      // below: a thousand clients learning of the same publish within the
      // same minute must not all fetch on the same tick.
      if (shouldFetch(seenRevisionRef.current, live.announcement_revision)) {
        requestedAnnouncementRevision = live.announcement_revision!;
        if (announcementTimer === null && !announcementFetchInFlightRef.current) {
          announcementTimer = setTimeout(
            () => void refreshAnnouncements(),
            Math.floor(Math.random() * 10_001)
          );
        }
      }
      // A statement changed under us. Reuse the ordinary paper load rather
      // than patching markdown in place, so assets and saved answers travel
      // the same tested path; drafts are autosaved server-side, so the
      // editor comes back with the candidate's own code. Staggered like the
      // announcement fetch above: a correction must not have every client
      // reload on the same tick.
      if (typeof live.statement_revision === "number") {
        lastStatementRevisionRef.current = live.statement_revision;
        if (statementRevisionRef.current === null) {
          // No paper yet, or a server that did not report one with the session.
          statementRevisionRef.current = live.statement_revision;
        } else if (
          live.statement_revision > statementRevisionRef.current &&
          statementTimer === null
        ) {
          statementTimer = setTimeout(
            () => {
              statementTimer = null;
              // Seen only now: a restart of this effect clears the timer, and
              // the correction must still be waiting for the next reply.
              statementRevisionRef.current = lastStatementRevisionRef.current;
              setLoadAttempt((n) => n + 1);
            },
            Math.floor(Math.random() * 10_001)
          );
        }
      }
      if (live.ends_at) setContest((prev) => (prev ? { ...prev, end_at: live.ends_at! } : prev));
      if (
        isBell(
          { endsAtMs: live.ends_at ? Date.parse(live.ends_at) : null, phase: live.phase },
          serverNow()
        )
      ) {
        // Through the ref, like the countdown: this effect outlives the
        // render that created it, and that render's handler has a stale
        // bell state and a stale draft.
        expiryHandlerRef.current();
      } else {
        // A locally rung bell is provisional. The server, on a clock just
        // re-synced from this response, says time remains, so it does.
        setBellRung(false);
        // Nor is a backup refused at the old end of a contest since extended.
        if (live.status === "active") draftSync.closed = false;
      }

      reopenSessionRef.current(live);
      if (live.status === "terminated") {
        terminal = true;
        setSessionEnded("terminated");
      } else if (live.status === "submitted") {
        terminal = true;
        setSessionEnded("submitted");
      }
      if (
        activeContestIdRef.current === contestId &&
        (live.ends_at === null || referenceDueRef.current) &&
        live.status === "active"
      ) {
        // Older API deployments omit the revision. Keep the entry preload until the API is upgraded.
        if (Number.isSafeInteger(live.reference_revision) && live.reference_revision! >= 0) {
          requestedReferenceRevision = live.reference_revision!;
          if (requestedReferenceRevision !== referenceRevisionRef.current) {
            if (referenceTimer === null && !referenceFetchInFlightRef.current) {
              referenceTimer = setTimeout(
                () => void refreshReference(),
                Math.floor(Math.random() * 10_001)
              );
            }
          } else if (referenceTimer !== null) {
            clearTimeout(referenceTimer);
            referenceTimer = null;
          }
        }
      } else if (referenceTimer !== null) {
        clearTimeout(referenceTimer);
        referenceTimer = null;
      }
    };

    /**
     * Liveness, and the only way the app learns anything changed.
     *
     * This was `fetch(...).catch(() => {})`, so the response was discarded.
     * A candidate whose session an invigilator had terminated kept typing
     * into a dead session and found out at submit time; the clock never
     * resynced; and a dropped network was invisible because nothing counted
     * the failures.
     *
     * After a miss it is sent again within seconds (`heartbeatRetryMs`) until
     * one succeeds. Those `quick` beats can only clear the outage, not deepen
     * it: "offline" still means the minute's beats went unanswered.
     */
    const beat = async (quick = false) => {
      if (cancelled || authExpired) return;
      // One at a time: this beat's own outcome decides whether to retry.
      if (quickTimer !== null) clearTimeout(quickTimer);
      quickTimer = null;
      const request = ++latestRequest;
      try {
        const live = await heartbeat(sessionId);
        if (cancelled || authExpired || request !== latestRequest) return;
        acceptedSuccess = request;

        lastReplyRef.current = { live, at: performance.now() };
        accept(live);
      } catch (caught) {
        if (cancelled || authExpired) return;
        if (caught instanceof ProctorApiError && caught.code === "SESSION_DEVICE_MISMATCH") {
          if (request <= acceptedSuccess) return;
          authExpired = true;
          void leaveMovedSession(sessionId);
          return;
        }
        if (caught instanceof ProctorApiError && caught.status === 401) {
          // A newer transport failure cannot invalidate an earlier auth rejection.
          // A newer accepted server reply can: it proved the session is still valid.
          if (request <= acceptedSuccess) return;
          unauthorized(caught);
          return;
        }
        if (request !== latestRequest) return;
        if (!quick) setHeartbeatState(onHeartbeatFailure);
        retrySoon(caught instanceof ProctorApiError ? caught : null);
      }
    };
    const retrySoon = (missed: ProctorApiError | null) => {
      quickTimer = setTimeout(() => void beat(true), heartbeatRetryMs(quickTries++, missed));
    };

    // `beat` is defined above; expose it now that it exists.
    let manualRetry: Promise<void> | null = null;
    const retry = () => {
      if (cancelled || authExpired || manualRetry) return;
      // Repeated clicks/online events share this attempt. The periodic heartbeat
      // and auth recheck retain their independent recovery/ordering guarantees.
      const pending = beat();
      manualRetry = pending;
      void pending.finally(() => {
        if (manualRetry === pending) manualRetry = null;
      });
    };
    retryBeatRef.current = retry;
    authRefusedRef.current = (caught) => {
      if (!cancelled && !authExpired) unauthorized(caught);
    };
    // A browser "offline" hint suppresses only the immediate request. The
    // quick retries still find a recovery whose online event never arrives.
    //
    // This effect starts again when the paper arrives and when the connection
    // returns. A reply only seconds old is applied again, which restores the
    // timers cleared below, instead of asking the server the same question.
    if (!browserOnline) lastReplyRef.current = null;
    const last = lastReplyRef.current;
    if (last?.live.uid === sessionId && performance.now() - last.at < 30_000) accept(last.live);
    else if (browserOnline) void beat();
    else retrySoon(null);
    const stopBeats = repeatInSlot(sessionId, 60_000, () => void beat());
    return () => {
      cancelled = true;
      if (referenceTimer !== null) clearTimeout(referenceTimer);
      if (announcementTimer !== null) clearTimeout(announcementTimer);
      if (statementTimer !== null) clearTimeout(statementTimer);
      if (retryBeatRef.current === retry) retryBeatRef.current = () => {};
      authRefusedRef.current = () => {};
      stopBeats();
      if (recheckTimer) clearTimeout(recheckTimer);
      if (quickTimer) clearTimeout(quickTimer);
    };
    // Recheck immediately on reconnect; ignore the previous connection's replies.
  }, [sessionId, contestId, contest?.id, router, browserOnline, heartbeatOver]);

  // Whose this session's drafts and retry keys are on this device, so a
  // shared machine's sign-out removes them for their owner only.
  useEffect(() => {
    if (sessionId && entryReady) markSessionOwner(sessionId);
  }, [sessionId, entryReady]);

  // Background backup of the device buffer to the server, only for problems
  // whose answer changed since the server last accepted one. It never blocks
  // and never shows an error. Closed drafts stop backup for the session. What
  // may be sent is decided in `draft-sync.ts`.
  useEffect(() => {
    if (!sessionId || questions.length === 0) return;
    let cancelled = false;
    // Drafts the server refused (too large, malformed), by fingerprint: sent
    // again only once they change, not on every tick.
    const refused: Record<string, string> = {};
    /** The server showed its copy. False: it is the only one, and stays there. */
    const met = (question: Question, draft: ServerDraft, here?: string | null) => {
      const copy = draftSync.met(
        localStorage,
        sessionId,
        question,
        mainFileName(question),
        draft,
        here
      );
      if (copy === "set_aside") offerKeptDraft(question.id);
      return copy !== "only_there";
    };
    // The list that the room opened without. Whatever it holds that this device
    // has never seen is offered beside the code in the editor.
    const readMissedList = async () => {
      const drafts = await listDrafts(sessionId).catch(() => null);
      if (cancelled || drafts === null) return false;
      for (const question of questions) {
        const draft = drafts.find((row) => row.problem_label === question.id);
        const buffered = readAnswerBuffer(localStorage, sessionId, question.id);
        if (draft)
          met(
            question,
            draft,
            buffered && bufferFingerprint(buffered, question.multi_file_enabled === true)
          );
      }
      draftSync.listRead = true;
      setEarlierCodeUnread(false);
      return true;
    };
    const backup = async (isOver = () => false) => {
      if (cancelled || draftBackupFlightRef.current) return;
      draftBackupFlightRef.current = true;
      try {
        if (!draftSync.listRead && !draftSync.closed && !(await readMissedList())) return;
        for (const question of questions) {
          if (cancelled || isOver() || draftSync.closed) return;
          // Skipped: a problem held after a restore (see `restoreProblem`),
          // untouched until the candidate chooses.
          if (heldDraftsRef.current.has(question.id)) continue;
          // There may be room for it now.
          const onlyThere = draftSync.onlyThere[question.id];
          if (onlyThere && !met(question, onlyThere)) continue;
          // A buffer write failed (see `markUnsavedOnDevice`): only the editor
          // has the latest code, so the server's copy matters most here.
          const inEditorOnly = unsavedOnDeviceRef.current.includes(question.id);
          const next = draftSync.next(
            localStorage,
            sessionId,
            question,
            inEditorOnly
              ? editorDraft(question.id)
              : readAnswerBuffer(localStorage, sessionId, question.id),
            refused[question.id]
          );
          if (!next) continue;
          try {
            const saved = await saveDraft(sessionId, question.id, {
              source: next.source,
              language: next.language,
              clientRevision: next.clientRevision,
              ...(next.sourceFiles
                ? {
                    sourceFiles: next.sourceFiles,
                    entrypoint: next.entrypoint,
                    compilationUnits: next.compilationUnits,
                  }
                : {}),
            });
            if (cancelled) return;
            // The server answers with what it holds, which is another device's
            // copy when ours was stale.
            met(question, saved, next.fingerprint);
            // Another device's copy won. The editor's code has no revision of
            // its own, so only typing sends it again, as with a buffer.
            if (inEditorOnly && draftSync.server[question.id] !== next.fingerprint)
              refused[question.id] = next.fingerprint;
          } catch (caught) {
            if (
              !cancelled &&
              caught instanceof ProctorApiError &&
              stopsDraftBackup(caught.status, caught.message)
            ) {
              draftSync.closed = true;
            }
            if (
              caught instanceof ProctorApiError &&
              skipsDraftBackup(caught.status, caught.message)
            ) {
              refused[question.id] = next.fingerprint;
              continue;
            }
            return;
          }
        }
      } finally {
        draftBackupFlightRef.current = false;
      }
    };
    const startPass = (isOver?: () => boolean) => {
      if (!draftBackupFlightRef.current)
        draftBackupPassRef.current = backup(isOver).catch(() => {});
      return draftBackupPassRef.current;
    };
    // After the pass already running, so that two saves never cross.
    lastDraftSaveRef.current = async (isOver) => {
      await draftBackupPassRef.current;
      if (!isOver()) await startPass(isOver);
    };
    const stopBackups = repeatInSlot(sessionId, DRAFT_BACKUP_MS, () => {
      // Finishing sends its own last save.
      if (!exitInFlightRef.current) void startPass();
    });
    // The server's drafts are still missing: asked for more often than that.
    let listTimer: ReturnType<typeof setTimeout> | undefined;
    const askForList = (tries = 1) => {
      if (draftSync.listRead || draftSync.closed || sittingOverRef.current) return;
      listTimer = setTimeout(
        () => {
          if (!exitInFlightRef.current) void startPass();
          askForList(tries + 1);
        },
        jittered(MISSED_LIST_MS * Math.min(tries, 6))
      );
    };
    askForList();
    return () => {
      cancelled = true;
      stopBackups();
      clearTimeout(listTimer);
    };
  }, [sessionId, questions]);

  // Flush the moment the connection comes back, rather than waiting out the
  // autosave backoff. A candidate who reconnects with thirty seconds left
  // should not lose them to a timer.
  const wasOnlineRef = useRef(true);
  const offlineSinceRef = useRef<number | null>(null);
  useEffect(() => {
    const recovered = online && !wasOnlineRef.current;
    wasOnlineRef.current = online;
    if (!online && offlineSinceRef.current === null) offlineSinceRef.current = serverNow();
    if (!recovered || !sessionId || bellRung) return;
    const seconds = Math.round((serverNow() - (offlineSinceRef.current ?? serverNow())) / 1000);
    offlineSinceRef.current = null;
    if (seconds >= 180)
      staffEvents.single(
        "connection_gap",
        "info",
        "The exam had no connection for some time. Events of that time came later.",
        { seconds, held: pendingViolationCount(sessionId) }
      );
    void handleSave();
    void flushViolationQueue(sessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [online, sessionId, bellRung]);

  // Screens, every ten seconds.
  //
  // The readiness probe counted them once, at the door. Plugging a monitor in
  // afterwards was invisible for the rest of the paper, and the exam being
  // pinned to one screen is no help at all when there is a second one next to
  // it. One incident with a start and an end, so a candidate sitting with a
  // second screen for two hours is one flag rather than seven hundred. The
  // desktop side leaves it to this look, which also knows what staff allowed.
  const allowancesRef = useRef<Allowances | null>(null);
  useEffect(() => {
    if (!entryReady || !window.__TAURI__ || bellRung) return;
    let cancelled = false;
    let askedAt = -Infinity;
    const allowances = createAllowances({
      store: localStorage,
      contestId,
      fetch: () =>
        fetchOrganizerOverrides(
          API_URL,
          contestId,
          storedDeviceId() ?? "",
          participantToken() ?? ""
        ),
      serverNow,
    });
    allowancesRef.current = allowances;
    setCameraWaived(allowances.has("camera"));
    const look = async () => {
      if (sittingOverRef.current) return;
      let count: unknown;
      try {
        count = await window.__TAURI__?.core.invoke("count_monitors");
      } catch {
        // A probe that fails is not the candidate's problem.
      }
      if (cancelled || sittingOverRef.current) return;
      if (typeof count !== "number" || count < 1) return staffEvents.bad("displays", "unknown");
      staffEvents.good("displays");
      // Staff may have allowed it since setup: ask before it is held against
      // anybody, and then once a minute.
      const asked = performance.now();
      if (count > 1 && !allowances.has("external_display") && asked - askedAt >= 60_000) {
        askedAt = asked;
        await allowances.refresh();
        if (cancelled || sittingOverRef.current) return;
      }
      if (count > 1 && !allowances.has("external_display")) {
        // A contest can want a note only: the candidate is told nothing then.
        const noteOnly = allowances.has(DISPLAY_NOTE_ONLY);
        setMonitorCount(noteOnly ? 1 : count);
        staffEvents.seen({
          kind: "extra_display",
          severity: noteOnly ? "info" : "critical",
          sentence: `${count} screens were connected during the exam.`,
          ended: "Only one screen was connected again.",
          evidence: { monitors: count, contest_id: contestId },
          everyMs: 10_000,
        });
      } else {
        setMonitorCount(1);
        staffEvents.clear("extra_display");
      }
    };
    void look();
    const id = setInterval(() => void look(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [bellRung, contestId, entryReady]);

  // Without a picture: staff may permit that during the exam.
  useEffect(() => {
    const allowances = allowancesRef.current;
    if (!cameraFailed || cameraWaived || bellRung || !allowances) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      await allowances.refresh();
      if (over) return;
      if (allowances.has("camera")) setCameraWaived(true);
      else timer = setTimeout(() => void ask(), 60_000);
    };
    timer = setTimeout(() => void ask(), jittered(30_000));
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [bellRung, cameraFailed, cameraWaived]);

  // How long each check really ran. The page sends the one event for the whole
  // app, because it knows when the paper opens and when the sitting ends. The
  // desktop side gives its own numbers; versions without that command leave the
  // page to its own.
  useEffect(() => {
    if (!sessionId || !paperOnScreen || bellRung) return;
    const bridge = window.__TAURI__;
    if (!bridge) return;
    openCoverage(sessionStorage, sessionId);
    const tick = async () => {
      const native = await askNativeCoverage(bridge.core);
      if (sittingOverRef.current) return;
      staffEvents.tick(native);
      keepCoverage(sessionStorage, sessionId);
    };
    void tick();
    const id = setInterval(() => void tick(), 30_000);
    return () => clearInterval(id);
  }, [bellRung, paperOnScreen, sessionId]);
  // The paper is closed: what is open ends here, not when the page is left, and
  // nothing begins any more. A bell that is taken back opens it again.
  useEffect(() => {
    if (sittingOverRef.current) return;
    if (!bellRung) {
      staffEvents.enter();
      closeSignals(null);
      return;
    }
    focusLeaveRef.current?.close();
    staffEvents.close();
    closeSignals(sessionId);
  }, [bellRung, sessionId]);

  // A steady flush, because reconnecting was the only thing that sent one.
  //
  // The queue persists to localStorage and batches, which is exactly right
  // for a candidate who drops off the network -- but the only caller was the
  // recovery path above, so a candidate whose connection never faltered
  // reached the end of the paper with every flag still sitting in their own
  // browser. Thirty seconds keeps the invigilation page close to live
  // without making a request per sample.
  useEffect(() => {
    if (!sessionId || bellRung) return;
    const id = setInterval(() => {
      void flushViolationQueue(sessionId);
    }, 30_000);
    return () => clearInterval(id);
  }, [sessionId, bellRung]);
  // `navigator.onLine` is a hint, not a fact: it is true on a captive portal
  // and true when the wifi is up but the exam server is unreachable. It is
  // combined with the heartbeat's own verdict below.
  useEffect(() => {
    const sync = () => setBrowserOnline(navigator.onLine);
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);

  // Arm the native event-stream uploader: the Rust side tails the local
  // violation/proctoring spool and ships batches to
  // POST /participant/sessions/:id/events with retry/backoff once it knows the session.
  // At the bell its watchers close what is open and record nothing more; the
  // upload goes on. Arming it again, when the bell is taken back, starts them.
  useEffect(() => {
    if (!sessionId || redirectInFlightRef.current || pendingRedirect) return;
    if (sittingOverRef.current) return;
    if (bellRung && nativeStreamArmed(sessionId)) {
      void endNativeWatchers(window.__TAURI__);
      return;
    }
    void window.__TAURI__?.core
      .invoke("configure_event_stream", {
        apiUrl: API_URL,
        sessionId,
        token: participantToken(),
        deviceId: storedDeviceId(),
      })
      // Until this succeeds a native record would never be uploaded, so
      // signals take the webview queue (see `recordProctorSignal`).
      .then(
        () => {
          setNativeStreamSession(sessionId);
          if (staffEvents.isOver()) void endNativeWatchers(window.__TAURI__);
        },
        (error) => {
          setNativeStreamSession(null);
          console.warn("[proctor] native event upload not armed; using the webview queue", error);
        }
      );
  }, [bellRung, sessionId]);

  // The computer slept mid-exam (lid closed, power key, menu). The desktop
  // side records it for staff and sends it once the network is back; it is no
  // request for help. The page only needs the right time again.
  useEffect(() => {
    if (!sessionId) return;
    type Payload = { slept_secs?: number };
    const unlisten = listen<{ kind: string; payload?: Payload }>("lockdown-event", (event) => {
      if (sittingOverRef.current || event?.kind !== "system_woke") return;
      // performance.now() can pause during Mac sleep. Refresh the server
      // anchor immediately through the existing single-flight heartbeat.
      retryBeatRef.current?.();
      // What the desktop side recorded stays there: the page tells it instead.
      if (!nativeStreamArmed(sessionId))
        staffEvents.single(
          "system_sleep",
          "warning",
          `The computer was asleep for ${event.payload?.slept_secs ?? 0}s during the exam.`,
          { seconds: event.payload?.slept_secs }
        );
    }).catch(() => () => {});
    return () => void unlisten.then((stop) => stop()).catch(() => {});
  }, [sessionId]);

  // A camera-less advisory entry must leave evidence rather than creating a
  // silent hole in the invigilation timeline: staff read once that the camera
  // gives no picture, and once that it does again. Camera acquisition remains
  // owned by the bounded acquisition effect above.
  useEffect(() => {
    // The exit teardown releases the camera, which would otherwise start this
    // loop on the finish receipt and flag the candidate for as long as it shows.
    if (cameraStream || !sessionId || sittingOverRef.current) return;
    const id = setInterval(() => {
      if (sittingOverRef.current) return;
      staffEvents.bad("camera", cameraFailureReason(cameraError), { contest_id: contestId });
    }, PRESENCE_SAMPLE_MS);
    return () => clearInterval(id);
  }, [cameraError, cameraStream, contestId, sessionId]);

  const faceHoldRef = useRef<DetectorHold<PresenceDetector> | null>(null);
  faceHoldRef.current ??= createDetectorHold(loadPresenceDetector, (d) => d.dispose?.());
  const phoneHoldRef = useRef<DetectorHold<ObjectDetector> | null>(null);
  phoneHoldRef.current ??= createDetectorHold(loadBackgroundObjectDetector, (d) => d.close?.());
  const dropDetectors = useCallback(() => {
    faceHoldRef.current?.drop();
    phoneHoldRef.current?.drop();
  }, []);

  // ── Periodic presence verification (every 5 s) ──────────────────────
  // Samples the live camera with BlazeFace and logs presence_ok /
  // face_missing / multiple_faces proctoring events (thumbnails only on
  // anomalies, see lib/presence-monitor.ts for the retention notes). Takes its
  // own hold on the camera's <video> so sampling is independent of the camera
  // panel being collapsed. Deliberately does NOT drive faceStatus (the
  // block/grace-period signal), and since the footer stopped reporting
  // presence it drives no candidate-facing UI at all: the sample is logged
  // for the invigilation timeline and nothing else.
  useEffect(() => {
    if (!cameraStream) {
      if (sittingOverRef.current) dropDetectors();
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let detectorFailed = false;
    let detector: PresenceDetector | null = null;
    let objectDetector: ObjectDetector | null = null;
    let objectDetectorFailed = false;
    // Whether each detector may serve the next stream: not one that loads, looks
    // or failed when this stream went. Such a one is freed, and loaded anew.
    let faceWell = true;
    let phoneWell = true;
    // The look that is running; it answers whether a person is in the picture.
    let objectLook: Promise<boolean | null> | null = null;
    let lookAgain: ReturnType<typeof setTimeout> | undefined;
    const rules = createCameraRules({ staff: staffEvents, now: () => eventClock().ms, contestId });
    const canvas = document.createElement("canvas");
    // Separate from the presence canvas on purpose: that one is 128x128 for
    // BlazeFace, and the object detector needs a great deal more than that
    // to see a phone at all.
    const objectCanvas = document.createElement("canvas");

    const video = takeCameraVideo();
    showCamera(video, cameraStream);

    // A small JPEG for an invigilator to look at, matching the one a
    // presence anomaly attaches. Returns null rather than throwing on a
    // frame the browser will not encode.
    const thumbnailOf = (
      source: HTMLVideoElement | HTMLCanvasElement,
      width: number,
      height: number
    ): string | null => {
      try {
        if (!width || !height) return null;
        const thumb = document.createElement("canvas");
        thumb.width = 160;
        thumb.height = Math.max(1, Math.round((160 * height) / width));
        thumb.getContext("2d")?.drawImage(source, 0, 0, thumb.width, thumb.height);
        return thumb.toDataURL("image/jpeg", 0.5);
      } catch {
        return null;
      }
    };

    const picturesCome = createPictureWatch();

    /** One look at a time: the next sample shares the one that still runs. */
    function lookForObjects(): Promise<boolean | null> {
      return (objectLook ??= findObjects().finally(() => (objectLook = null)));
    }

    /** Phone detection for one frame. Null: it cannot say who is there. */
    async function findObjects(): Promise<boolean | null> {
      if (cancelled || objectDetectorFailed) return null;
      const unavailable = (error: unknown, reason: string) => {
        // One attempt. A machine that cannot load this must not
        // retry every minute for two hours.
        objectDetectorFailed = true;
        setObjectHint(null);
        // Said out loud: a bundle that shipped without the wasm runtime
        // looked exactly like a room with no phones in it.
        if (sittingOverRef.current) return;
        staffEvents.bad("phone", reason, { error: objectMonitorFailure(error) }, true);
      };
      try {
        phoneWell = false;
        if (!objectDetector) {
          try {
            const loaded = await phoneHoldRef.current!.get();
            if (cancelled) return null;
            objectDetector = loaded;
          } catch (error) {
            if (!cancelled) unavailable(error, "start_failed");
            return null;
          }
        }
        // Switched off while the detector was loading.
        if (!cameraEnabledRef.current) {
          phoneWell = true;
          return null;
        }
        // Drawn fresh at the detector's own resolution rather than
        // reusing the 128px presence canvas, which is what kept
        // this from ever detecting anything.
        const startedAt = eventClock().ms;
        const drawn = drawForObjects(video, objectCanvas);
        const frame = drawn ? await sampleObjects(objectCanvas, objectDetector) : null;
        phoneWell = true;
        if (cancelled || sittingOverRef.current) return null;
        if (!frame) return null;
        staffEvents.good("phone");
        // Every frame, in dev only: the whole candidate list with
        // scores. This is the difference between "the detector is
        // dead" and "the phone scored 0.31", which look identical
        // from the outside and want opposite fixes.
        if (process.env.NODE_ENV !== "production") {
          console.debug(
            "[proctor] objects:",
            frame.candidates.length
              ? frame.candidates.map((c) => `${c.label} ${c.score.toFixed(2)}`).join(", ")
              : "(nothing above the detector threshold)"
          );
        }
        // The picture is the very frame that was looked at.
        const { flagged, again } = rules.phone(frame.found, () =>
          thumbnailOf(objectCanvas, objectCanvas.width, objectCanvas.height)
        );
        // Told to the candidate as well as logged. Cleared as
        // soon as a later sample is clean, the same way the
        // presence border is: the banner tracks the frame, so
        // moving the phone off the desk takes it away.
        setObjectHint(flagged && cameraEnabledRef.current ? (frame.found?.label ?? null) : null);
        clearTimeout(lookAgain);
        if (again && eventClock().ms - startedAt <= QUICK_LOOK_MS)
          lookAgain = setTimeout(() => void lookForObjects(), LOOK_AGAIN_MS);
        return frame.person;
      } catch (error) {
        // A detector that throws mid-exam is not the candidate's
        // problem either, but staff see when it is gone for good.
        if (cancelled || sittingOverRef.current) return null;
        if (error instanceof ObjectMonitorLost) unavailable(error, "stopped_answering");
        else staffEvents.bad("phone", "unknown", { error: objectMonitorFailure(error) });
        return null;
      }
    }

    /** Switched off meanwhile: nothing may look at the video any more. */
    const mayNotLook = () => cancelled || !cameraEnabledRef.current;

    async function lookForFaces(objects: Promise<boolean | null> | null) {
      faceWell = false;
      if (!detector && !detectorFailed) {
        try {
          const loaded = await faceHoldRef.current!.get();
          if (cancelled) return;
          detector = loaded;
        } catch {
          if (cancelled || sittingOverRef.current) return;
          detectorFailed = true;
          staffEvents.bad("face", "start_failed", {}, true);
        }
      }
      if (!detector) return;
      if (mayNotLook()) {
        faceWell = true;
        return;
      }
      let sample: Awaited<ReturnType<typeof samplePresence>>;
      try {
        sample = await samplePresence(video, detector, canvas);
      } catch {
        if (!cancelled && !sittingOverRef.current) staffEvents.bad("face", "timed_out");
        return;
      }
      faceWell = true;
      // Null: there was no picture. The camera check says so.
      if (!sample || mayNotLook()) return;
      // Somebody bent over their paper has no face for the camera but is
      // there. While the other detector loads there is no answer to wait for.
      const person =
        sample.status === "face_missing" && objects && objectDetector
          ? await personWithin(objects)
          : null;
      if (mayNotLook()) return;
      const hidden = faceHidden(sample, person);
      // Shown on the tile immediately, every sample. The border is
      // feedback for the candidate -- "the camera cannot see you" is
      // something they can act on in a second, and most of the time
      // acting on it is all that was needed.
      setPresenceStatus(hidden ? "presence_ok" : sample.status);
      // Advice, not a flag. Most face_missing samples are someone who
      // has drifted out of shot while thinking, so saying so removes
      // the false reading at source. Cleared as soon as they are back.
      setFramingHint(sample.status === "presence_ok" ? sample.framing : "ok");
      if (sittingOverRef.current) return;
      staffEvents.good("face");

      rules.face(sample, person, () => thumbnailOf(video, video.videoWidth, video.videoHeight));
    }

    async function tick() {
      if (cancelled) return;
      try {
        if (!cameraEnabledRef.current) {
          // The candidate may switch the camera off. Staff read once that no
          // look was possible, so that the timeline has no silent gap.
          if (!sittingOverRef.current) staffEvents.bad("camera", "switched_off", {}, true);
          // No frame, so no claim either way. Leaving a stale phone banner
          // up behind a disabled camera would be unanswerable.
          setObjectHint(null);
        } else {
          if (!sittingOverRef.current) {
            const live = isTrackDelivering(cameraStream?.getVideoTracks()[0]);
            const answers = live && isVideoRendering(video) && picturesCome(video);
            if (answers) staffEvents.good("camera");
            else staffEvents.bad("camera", "stopped_answering");
          }
          // Side by side: the face check keeps its rhythm on a slow computer,
          // and one of the two goes on where the other cannot run.
          await lookForFaces(video.readyState >= 2 ? lookForObjects() : null);
        }
      } catch {
        // Sampling must never disturb the exam surface.
      } finally {
        if (!cancelled) schedule();
      }
    }

    function schedule() {
      // Five seconds, fixed.
      //
      // It was 30-90s jittered, which is a sampling rate for "was anyone
      // here" and far too coarse for "is the right person here now": a
      // substitution, or a second face leaning in, fits comfortably between
      // two samples. BlazeFace runs at 128x128 in about 7ms, so this costs a
      // fraction of a percent of one core.
      //
      // Unjittered on purpose. The jitter existed to spread uploads, and
      // this loop no longer uploads on every sample -- only a *confirmed*
      // anomaly sends anything, which is rare and already spread by being
      // driven by the candidate's own behaviour.
      timer = setTimeout(() => void tick(), PRESENCE_SAMPLE_MS);
    }
    schedule();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      clearTimeout(lookAgain);
      returnCameraVideo(video);
      if (!faceWell) faceHoldRef.current?.drop();
      if (!phoneWell) phoneHoldRef.current?.drop();
      setObjectHint(null);
    };
  }, [cameraStream, contestId]);

  // After the effect above, so that its loop has stopped first.
  useEffect(() => dropDetectors, [dropDetectors]);

  /**
   * Take one identity frame and send it, swallowing every failure.
   *
   * The whole feature is evidence for a human, so a frame that does not
   * arrive costs an invigilator a cross-check -- it must never cost a
   * candidate their exam. Nothing here can throw into a caller, and nothing
   * here is shown to the candidate.
   */
  // The client's own capture counter. It is the identity of a frame on the
  // server, so a retry after a dropped connection replaces that frame
  // rather than adding a near-identical one to the strip.
  const photoSequenceRef = useRef(0);
  const sessionStartedAtRef = useRef<string | null>(null);
  const photoInFlightRef = useRef(false);
  const heldPhotosRef = useRef<HeldPhoto[]>([]);

  async function captureAndUploadIdentityPhoto(
    uid: string,
    kind: "entry" | "interval" | "exit",
    sequence: number
  ): Promise<boolean | null> {
    // A camera the candidate has switched off still delivers frames (see
    // switchCamera): real ones on Linux, black ones elsewhere. A black 640x480
    // JPEG clears MIN_PLAUSIBLE_BYTES comfortably, and one every two minutes
    // would fill the strip. The presence loop already refuses to sample in
    // this state.
    if (!cameraEnabledRef.current) return null;
    // setInterval has no idea whether the last upload finished. At two
    // minutes against a 20 s timeout they cannot overlap today, but the
    // guard is what keeps that true if either number moves. The exit photo has
    // no later moment, so it goes out beside another one.
    if (photoInFlightRef.current && kind !== "exit") return null;
    photoInFlightRef.current = true;
    try {
      const frame = captureFrame(cameraVideoRef.current, undefined, kind);
      const sent = frame ? await uploadIdentityPhoto(uid, kind, frame, sequence) : null;
      if (frame && sent === false && kind === "interval")
        holdPhoto(heldPhotosRef.current, { session: uid, number: sequence, image: frame });
      if (sittingOverRef.current) return sent;
      if (sent) staffEvents.good("photos");
      else staffEvents.bad("photos", frame ? "unknown" : "device_missing");
      return sent;
    } catch {
      // Deliberately silent. See above.
      return false;
    } finally {
      photoInFlightRef.current = false;
    }
  }

  const sendOneHeldPhoto = () =>
    sendHeldPhoto(heldPhotosRef.current, ({ session, number, image }) =>
      uploadIdentityPhoto(session, "interval", image, number)
    );

  // The entry frame: once per session, as soon as there is a live picture to
  // take it from. Keyed off the ref rather than a timer so it fires when the
  // camera is genuinely delivering -- a frame grabbed before the first
  // decode is a black rectangle, which `captureFrame` throws out anyway.
  const entryPhotoRef = useRef<EntryPhoto | null>(null);
  // A ref rather than a captured `sessionId`, matching `redirectSaveRef`:
  // `runExitTeardown` is lifted out of this component and run in isolation
  // by candidate-auth.test.mjs, so anything it closes over has to be
  // injectable. Defaults to a no-op, so a teardown that runs before a
  // session exists does nothing rather than throwing on the way out.
  const exitPhotoRef = useRef<() => Promise<void>>(async () => {});
  exitPhotoRef.current = async () => {
    if (!sessionId) return;
    // The next number after whatever the timer reached, so the exit frame
    // sorts last in the strip however long the paper ran.
    photoSequenceRef.current += 1;
    await captureAndUploadIdentityPhoto(sessionId, "exit", photoSequenceRef.current);
    // Unsent violation events and the photos that still wait leave with the exit
    // frame, the last evidence this session sends. Bounded: events that are left
    // stay queued under this session's key, and nothing here may ever hold the
    // candidate in the locked room.
    const heldPhotos = async () => {
      while (await sendOneHeldPhoto());
    };
    await withTimeout(
      Promise.all([flushViolationsBeforeExit(sessionId), heldPhotos()]),
      3000,
      "Event flush timed out"
    ).catch(() => {});
  };
  useEffect(() => {
    if (!sessionId || !cameraVideoReady || !cameraStream) return;
    let entry = entryPhotoRef.current;
    if (entry?.session !== sessionId) {
      const number = firstPhotoNumber(sessionStartedAtRef.current, serverNow());
      entry = { session: sessionId, number, tries: 0, sent: false };
      entryPhotoRef.current = entry;
      photoSequenceRef.current = number;
    }
    const { number } = entry;
    // Few tries, far apart: a flaky connection must not have the candidate
    // photographed every few seconds. The roster shows the gap if all missed.
    return sendEntryPhoto(entry, async () =>
      sittingOverRef.current ? false : captureAndUploadIdentityPhoto(sessionId, "entry", number)
    );
  }, [cameraStream, cameraVideoReady, sessionId]);

  // A frame every two minutes (`INTERVAL_MS`) for as long as the paper is open.
  //
  // Entry and exit alone cannot show that the same person sat the whole
  // time -- a stand-in only has to be absent for the two moments that get
  // photographed. The interval is what makes the strip evidence rather
  // than two snapshots.
  //
  // Only while the paper is actually open: a candidate who has finished,
  // or is sitting in the verification window before the start, is not
  // under examination and should not be photographed.
  useEffect(() => {
    if (!sessionId || !cameraVideoReady || !cameraStream) return;
    if (bellRung || !paperIsOpen({ endsAtMs: null, phase: contestPhase })) return;
    // Jittered, not on the tick: every machine in the hall starts within a
    // few minutes of the others, so an exact interval has a thousand
    // clients posting a photo at the same instant, over and over, for the
    // length of the paper. The offset is drawn once and held, so this
    // candidate's own cadence stays even.
    const offset = jitterOffset();
    let timer: ReturnType<typeof setTimeout>;
    let heldTimer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const tick = () => {
      photoSequenceRef.current += 1;
      void captureAndUploadIdentityPhoto(sessionId, "interval", photoSequenceRef.current).then(
        (sent) => {
          // One that waits, half an interval later: after an outage for everybody
          // the server gets twice as many as usual and not all at once.
          if (sent && !stopped)
            heldTimer = setTimeout(() => void sendOneHeldPhoto(), INTERVAL_MS / 2);
        }
      );
      timer = setTimeout(tick, INTERVAL_MS);
    };
    timer = setTimeout(tick, Math.max(1_000, INTERVAL_MS + offset));
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(heldTimer);
    };
  }, [bellRung, cameraStream, cameraVideoReady, contestPhase, sessionId]);

  useEffect(() => {
    if (!cameraStream) return;
    // No element on screen means nothing is showing the camera: say so.
    if (!cameraVideoEl) {
      setCameraVideoReady(false);
      return;
    }
    let cancelled = false;
    void attachVideoStream(cameraVideoEl, cameraStream).then((ready) => {
      if (!cancelled) setCameraVideoReady(ready);
    });
    return () => {
      cancelled = true;
    };
  }, [cameraCollapsed, cameraStream, cameraVideoEl]);

  useEffect(() => {
    if (!cameraStream) return;
    const picturesCome = createPictureWatch();

    const updateCameraStatus = () => {
      const video = cameraVideoRef.current;
      // The video track specifically, and delivering rather than merely live.
      //
      // `cameraStream.active` is true while *any* track survives, so a stream
      // reduced to its microphone still read as a working camera. And
      // `isVideoRendering` only asks whether a frame was ever decoded, a
      // muted track leaves the last one on screen indefinitely, so a camera
      // claimed by another application looked healthy while the picture had
      // been frozen for ten minutes. Both together said "fine" about a
      // candidate nobody could see.
      const track = cameraStream.getVideoTracks()[0];
      // A camera that hangs keeps even its track live: only new pictures tell.
      const cameraOk =
        isTrackDelivering(track) &&
        Boolean(video && isVideoRendering(video) && picturesCome(video));
      const next = { cameraOk, blockedCount: blockedApps.length };
      const prev = prevCameraStatusRef.current;
      if (prev?.cameraOk === next.cameraOk && prev.blockedCount === next.blockedCount) return;
      prevCameraStatusRef.current = next;

      setFaceStatus(cameraOk ? "ok" : "away");
      setProctoringOk(cameraOk && blockedApps.length === 0);
      if (cameraOk) {
        setFaceGraceActive(false);
        setFaceGraceCountdown(5);
        setSoftBlockActive(false);
      }
    };

    updateCameraStatus();
    const interval = setInterval(updateCameraStatus, 1000);
    return () => clearInterval(interval);
  }, [blockedApps.length, cameraStream, cameraVideoReady]);

  // Survives the scan effect re-running when the session id arrives.
  const blockedAppIncidentsRef = useRef<ReturnType<typeof createBlockedAppIncidents> | null>(null);
  blockedAppIncidentsRef.current ??= createBlockedAppIncidents(staffEvents);
  // Periodic process scan, every 5s, log + alert on violation
  useEffect(() => {
    if (!entryReady) return;
    const tauriCore = window.__TAURI__?.core;
    if (!tauriCore) return;
    const invoke = tauriCore.invoke.bind(tauriCore);

    const prettyName: Record<string, string> = {
      obs: "OBS Studio",
      obs64: "OBS Studio",
      discord: "Discord",
      teamviewer: "TeamViewer",
      anydesk: "AnyDesk",
      wireshark: "Wireshark",
      "cheat engine": "Cheat Engine",
      cheatengine: "Cheat Engine",
      zoom: "Zoom",
      teams: "Microsoft Teams",
      mstsc: "Remote Desktop",
    };

    /** A scan that failed is no clean look and no fault of the candidate. For a
     * moment all stays as it was. When it does not come back, staff are told, and
     * nobody is kept from the exam by a program that may be closed long ago. */
    const noAnswer = async (reason: string) => {
      // The desktop side may have met the same failure, and tells it then.
      staffEvents.tick(await askNativeCoverage(tauriCore));
      if (sittingOverRef.current) return;
      staffEvents.bad("programs", reason);
      if (!staffEvents.isFailing("programs")) return;
      allowancesRef.current?.stopped([]);
      setBlockedApps([]);
      setProctoringOk(true);
    };

    async function scan() {
      if (sittingOverRef.current || processScanInFlightRef.current) return;
      processScanInFlightRef.current = true;
      try {
        const result = await withTimeout(
          invoke<ProgramScan>("scan_processes"),
          2500,
          "Process scan timed out"
        );
        // Finish was pressed while the scan ran: the machine is theirs again.
        if (sittingOverRef.current) return;
        if (couldNotLook(result)) return await noAnswer("unknown");
        staffEvents.good("programs");
        const label = (name: string) => prettyName[name.toLowerCase()] ?? name;
        // No overlay for the programs staff let this candidate in with. For any
        // other the server is asked now and then whether staff permit it.
        const found = result.clean ? [] : result.found;
        const stopping = allowancesRef.current?.stopped(found) ?? found;
        const permitted = (name: string) => allowancesRef.current?.permits(name) ?? false;
        // For staff: see `blocked-app-incidents.ts`.
        void blockedAppIncidentsRef.current?.(
          sessionId,
          result,
          label,
          permitted,
          async (session, category, message) =>
            // Keepalive fetch (not beacon) so the auth header is sent.
            (
              await postJsonKeepalive(
                `${API_URL}/participant/sessions/${session}/incidents`,
                {
                  category,
                  message,
                  diagnostics: {
                    timestamp: new Date().toISOString(),
                    contest_id: contestId,
                    session_id: session,
                  },
                  contact: "",
                  contest_uid: contestId,
                },
                { headers: authHeaders() }
              )
            ).ok
        );
        setBlockedApps(stopping.map(label));
        setProctoringOk(stopping.length === 0);
      } catch (error) {
        if (!sittingOverRef.current)
          await noAnswer(String(error).includes("timed out") ? "timed_out" : "start_failed");
      } finally {
        processScanInFlightRef.current = false;
      }
    }

    void scan();
    const id = setInterval(() => void scan(), PROGRAM_SCAN_MS);
    return () => clearInterval(id);
  }, [contestId, sessionId, entryReady]);

  useEffect(() => {
    function blockShortcuts(e: KeyboardEvent) {
      const blocked =
        e.key === "F11" ||
        (e.key === "Escape" && !escapeReachesPage(e)) ||
        e.key === "PrintScreen" ||
        (e.altKey && (e.key === "Tab" || e.key === "F4" || e.key === "Escape")) ||
        (e.metaKey && isBlockedCmdShortcut(e)) ||
        (e.ctrlKey && e.key === "w") ||
        (e.ctrlKey && e.key === "W") ||
        (e.ctrlKey && e.shiftKey && e.key === "I") ||
        (e.ctrlKey && e.shiftKey && e.key === "J") ||
        (e.ctrlKey && e.key === "u") ||
        (e.ctrlKey && e.key === "U");
      if (blocked) {
        e.preventDefault();
        e.stopPropagation();
      }
    }
    window.addEventListener("keydown", blockShortcuts, { capture: true });
    // The native hook follows focus into and out of open dialogs (V-10).
    const stopDialogEscape = watchDialogEscape(document);
    return () => {
      window.removeEventListener("keydown", blockShortcuts, { capture: true });
      stopDialogEscape();
    };
  }, []);

  // The exam window was left (alt-tab, minimize, another window, another virtual
  // desktop). One leaving is one event: the desktop side tells it where it can,
  // and this page where nothing came from there.
  useEffect(() => {
    if (!entryReady) return;
    const leave = createFocusLeave({
      session: currentViolationSession,
      now: eventClock,
      record: ({ evidence, sentence, ...event }) =>
        recordProctorSignal(
          { ...event, detail: sentence, evidence: { ...evidence, contest_id: contestId } },
          signalDeps()
        ),
      storage: window.localStorage,
    });
    focusLeaveRef.current = leave;
    const onVisibilityChange = () => {
      // The candidate's own machine again: the device has been released.
      if (sittingOverRef.current || staffEvents.isOver()) return;
      if (document.hidden) leave.left("document_hidden");
      else if (document.hasFocus()) leave.back();
    };
    const onBlur = () => {
      if (!sittingOverRef.current && !staffEvents.isOver()) leave.left("window_blur");
    };
    const onFocus = () => leave.back();
    const unlisten = window.__TAURI__
      ? listen<NativeWord>("lockdown-event", (event) => {
          if (nativeStreamArmed(sessionId)) leave.native(event);
        })
      : null;

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      leave.close();
      void unlisten?.then((stop) => stop()).catch(() => {});
    };
  }, [contestId, entryReady, sessionId]);

  // Statement copy proctoring (F6), copying *out of the problem statement* is a
  // weak cheating signal (e.g. pasting it into an external tool), so log it as a
  // medium-severity event. We never block it (candidates legitimately copy sample
  // I/O), and never record the copied text, metadata only. Debounced like the
  // focus-loss effect so one gesture logs at most once.
  useEffect(() => {
    const reportStatementCopy = (verb: "copy" | "cut") => {
      if (sittingOverRef.current) return;
      const selection = window.getSelection();
      if (!selection || selection.isCollapsed) return;
      const anchor = selection.anchorNode;
      const anchorEl = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null);
      if (!anchorEl?.closest(".pb-body")) return;

      const now = performance.now();
      if (now - lastStatementCopyRef.current < 1000) return;
      lastStatementCopyRef.current = now;

      recordProctorSignal(
        {
          kind: "clipboard_copy",
          severity: "warning",
          detail: `Statement text was ${verb === "copy" ? "copied" : "cut"}.`,
          evidence: {
            source: "statement",
            length: String(selection).length,
            contest_id: contestId,
          },
        },
        signalDeps()
      );
    };

    const onCopy = () => reportStatementCopy("copy");
    const onCut = () => reportStatementCopy("cut");

    document.addEventListener("copy", onCopy);
    document.addEventListener("cut", onCut);
    return () => {
      document.removeEventListener("copy", onCopy);
      document.removeEventListener("cut", onCut);
    };
  }, []);

  const currentQuestion = questions[activeQ];
  const currentQId = currentQuestion?.id ?? "";
  const inTeamWorkspace = desktopTeamRoom && lobbyState.status !== "solo";
  const inJudgeWorkspace = judgeWorkspaceAllowed(lobbyState, contest?.benchmarked === true);
  const teamPartReadOnly = inTeamWorkspace && !teamPartAccess(lobbyState, currentQId).editable;
  const teamSubmitBlock = inTeamWorkspace ? teamSubmissionBlock(lobbyState, currentQId) : null;
  const teamPartLabels = useMemo(
    () =>
      inTeamWorkspace
        ? Object.fromEntries(
            questions.map((question) => [
              question.id,
              teamPartAccess(lobbyState, question.id).label,
            ])
          )
        : undefined,
    [inTeamWorkspace, questions, lobbyState]
  );
  const showRecoveryBanner =
    restoredFromDevice.includes(currentQId) && !dismissedRecoveryQuestions.includes(currentQId);

  useEffect(() => {
    if (!showRecoveryBanner) return;
    const timer = window.setTimeout(() => {
      setDismissedRecoveryQuestions((previous) =>
        previous.includes(currentQId) ? previous : [...previous, currentQId]
      );
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [currentQId, showRecoveryBanner]);

  const editorFiles = questionFiles[currentQId] ?? [];
  const activeFileId = questionActiveFile[currentQId] ?? editorFiles[0]?.id ?? "";
  const customCases = questionCustomCases[currentQId] ?? NO_CASES;

  function mutateCustomCases(next: (previous: CustomCase[]) => CustomCase[]) {
    setQuestionCustomCases((previous) => ({
      ...previous,
      [currentQId]: next(previous[currentQId] ?? []),
    }));
  }

  /**
   * Run one of the problem's own sample cases as a custom case.
   *
   * The judge never returns stdout for the problem's own tests: its
   * `CaseDetail` type structurally cannot carry it, so a hidden case's output
   * cannot exist anywhere in the system. That guarantee is worth keeping, and
   * it is also why a candidate who failed sample 2 could not see what their
   * code printed.
   *
   * A sample is already public: its input and expected output are in the
   * statement on screen. Sending it back through the custom path is therefore
   * not a disclosure, and that path does return stdout.
   */
  function runSampleAsCustomCase(input: string, expected: string | null) {
    const existing = questionCustomCases[currentQId] ?? [];
    // Same input twice is the same case, not a second one: re-running after an
    // edit is the normal way to use this.
    const kept = existing.filter((c) => c.input !== input);
    const next = [...kept, { id: `sample-${Date.now()}`, input, expected }].slice(
      -MAX_CUSTOM_CASES
    );
    setQuestionCustomCases((previous) => ({ ...previous, [currentQId]: next }));
    // Passed explicitly: the state update above has not landed yet.
    void triggerRun(true, next);
  }
  const activeFile = editorFiles.find((file) => file.id === activeFileId) ?? editorFiles[0] ?? null;
  const isEditorEmpty = currentQuestion?.multi_file_enabled
    ? editorFiles.every((file) => !file.content.trim())
    : !activeFile?.content;
  const currentCode = activeFile?.content ?? "";
  // Event handlers persist immediately; a committed render then becomes the
  // source for later saves, before the passive persistence effect runs.
  useLayoutEffect(() => {
    latestActiveDraftRef.current = {
      sessionId,
      questionId: currentQId,
      fileId: activeFileId,
      source: currentCode,
      language: toLanguageId(selectedLanguage),
      files: editorFiles,
      entrypoint: questionEntrypoints[currentQId],
    };
  }, [
    questionFiles,
    questionActiveFile,
    questionEntrypoints,
    selectedLanguage,
    currentQId,
    sessionId,
  ]);

  // For a corrected paper: what the editor holds, not what was last stored.
  screenDraftRef.current = (id) => {
    const latest = latestActiveDraftRef.current;
    const live = latest?.sessionId === sessionId && latest.questionId === id ? latest : null;
    const files = live?.files ?? questionFiles[id];
    if (!files) return null;
    return {
      workspace: {
        files,
        activeFileId: live?.fileId ?? questionActiveFile[id] ?? files[0]?.id ?? "",
        entrypoint: live?.entrypoint ?? questionEntrypoints[id],
        language: live?.language ?? savedAnswers[id]?.language ?? toLanguageId(selectedLanguage),
        recovered: false,
        superseded: false,
      },
      kept: keptDrafts[id] ?? null,
    };
  };

  // What the editor holds for a problem, in the form of a device buffer.
  function editorDraft(questionId: string): BufferedAnswer | null {
    const draft = screenDraftRef.current(questionId)?.workspace;
    if (!draft) return null;
    const multiFile = questions.find((q) => q.id === questionId)?.multi_file_enabled === true;
    return {
      language: draft.language,
      files: draft.files,
      activeFileId: draft.activeFileId,
      ...(multiFile && draft.entrypoint ? { entrypoint: draft.entrypoint } : {}),
      savedAtMs: 0,
      revision: draftSync.revisions[questionId] ?? 0,
    };
  }

  // The local buffer is the only persistence. Written on every change rather
  // than debounced: a localStorage write costs nothing, and the debounce only
  // ever existed to rate-limit the network call that no longer happens.
  useEffect(() => {
    if (sessionId && currentQId) writeLocalAnswerBuffer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    questionFiles,
    questionActiveFile,
    questionEntrypoints,
    selectedLanguage,
    currentQId,
    sessionId,
  ]);

  const currentDescriptionMd = currentQuestion?.description ?? "*No description provided.*";
  const problemSections = useMemo(
    () => splitProblemDescription(currentDescriptionMd),
    [currentDescriptionMd]
  );
  const availableProblemTabs = useMemo(
    () => getAvailableProblemTabs(problemSections),
    [problemSections]
  );
  const activeProblemTab = availableProblemTabs.includes(problemTab) ? problemTab : "statement";
  // Loaded as soon as the page is there, long before there is a paper. If that
  // failed, the next problem tries again.
  const [mathReady, setMathReady] = useState(isMathLoaded);
  useEffect(() => {
    if (mathReady) return;
    let left = false;
    void loadMath().then(() => {
      if (!left) setMathReady(isMathLoaded());
    });
    return () => {
      left = true;
    };
  }, [mathReady, activeQ]);
  const problemImages = lateImages[currentQId] ?? currentQuestion?.cxxprobe?.assets;
  const parsedProblemHtml = useMemo(
    () =>
      parseDescription(
        problemSections[activeProblemTab] || currentDescriptionMd,
        currentQuestion?.cxxprobe
          ? {
              statementPath: currentQuestion.cxxprobe.statement.path,
              assets: problemImages ?? [],
            }
          : undefined,
        { latexCode: currentQuestion?.judge_engine === "cp" }
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- drawn again with the formulas
    [
      activeProblemTab,
      currentDescriptionMd,
      currentQuestion,
      problemSections,
      mathReady,
      problemImages,
    ]
  );
  const problemBodyHtml = useMemo(
    () => enhanceSampleBlocks(parsedProblemHtml),
    [parsedProblemHtml]
  );
  const editorContest = useMemo(
    () =>
      currentQuestion?.judge_engine === "cxxprobe" && contest
        ? { ...contest, allowed_languages: ["C++23"] }
        : currentQuestion?.judge_engine === "cp" && contest
          ? { ...contest, allowed_languages: cpLanguageLabels(currentQuestion.cp?.languages) }
          : contest,
    [contest, currentQuestion?.judge_engine, currentQuestion?.cp]
  );
  const cpLanguageOptions = useMemo(
    () =>
      currentQuestion?.judge_engine === "cp"
        ? (currentQuestion.cp?.languages ?? []).map(cpLanguageOption)
        : undefined,
    [currentQuestion?.judge_engine, currentQuestion?.cp]
  );
  // Why Run and Submit are unavailable, if they are. This used to hold
  // "C++23 judging is not available in this release" for every cxxprobe
  // problem, the third copy of that block, and the one that actually kept
  // the buttons disabled after the two inline guards were removed.
  //
  // The editor locks for reasons that are about the sitting -- the bell, a
  // session an invigilator ended, a submission already made -- and not because
  // a heartbeat was slow (`heartbeat-policy`). An outage shows a banner over the
  // editor, and `networkOverlayActive` says when it covers the room.
  const networkDisconnected = connectionLevel(heartbeatState) === "offline" || !browserOnline;
  // macOS: a single missed beat, a Wi-Fi roam or a wake shows the banner only;
  // the modal (which makes the editor inert) waits for a sustained outage.
  const connectionInterrupted =
    typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform)
      ? networkDisconnected
      : !browserOnline || heartbeatState.consecutiveFailures > 0;
  const [disconnectGraceExpired, setDisconnectGraceExpired] = useState(false);
  useEffect(
    () => startDisconnectGrace(connectionInterrupted, setDisconnectGraceExpired),
    [connectionInterrupted]
  );
  const editorLocked =
    bellRung || Boolean(sessionEnded) || timeUpState !== "idle" || sessionReopen !== "idle";

  const judgingUnavailableReason = sessionEnded
    ? sessionEnded === "terminated"
      ? "An invigilator ended this session."
      : "This session has already been submitted."
    : sessionReopen !== "idle"
      ? reopenNotice(sessionReopen, unsavedOnDevice.length === 0)
      : bellRung
        ? bellNotice()
        : !paperIsOpen({ endsAtMs: null, phase: contestPhase })
          ? "The contest has not started yet."
          : editorLocked
            ? finishLockNotice(timeUpState)
            : null;

  // One trustworthy, invisible-saving model (Google-Docs style): the candidate
  // never sees an alarming "unsaved" warning. Any pending or in-flight write reads
  // "Saving…"; once persisted it reads "All changes saved"; only a real failure is
  // surfaced (and the debounced autosave keeps retrying in the background).
  // Nothing is ever in flight: the write is a synchronous localStorage put.
  // It can still fail (quota, blocked storage), and then it must not say saved.
  const activeUnsavedOnDevice = unsavedOnDevice.includes(currentQId);
  const saveIndicator = useMemo(
    () =>
      deriveSaveIndicator({
        saveError: activeUnsavedOnDevice ? "Not saved on this device" : null,
        saving: false,
        hasUnsavedChanges: false,
      }),
    [activeUnsavedOnDevice]
  );
  // Submit button state = SUBMIT only (never autosave), see submit-button.ts.
  const codeInEditor = () =>
    sendableDraft(
      toLanguageId(selectedLanguage),
      currentCode,
      currentQuestion?.multi_file_enabled
        ? workspaceFromFiles(editorFiles, questionEntrypoints[currentQId] ?? "")
        : null
    );
  const submitButton = deriveSubmitButton({
    isSubmitting,
    submissionError,
    outcome: shownOutcome(submissionFailure?.outcome, codeInEditor),
    hasSession: Boolean(sessionId),
    editorEmpty: isEditorEmpty,
    // No `submissionsListQId === currentQId` guard any more: the list is
    // derived from the active problem, so it cannot describe another one.
    judgingPending: submissionsList.some((s) =>
      isUiBlockingPending(s.status, s.created_at, serverNow())
    ),
    // Derived on every render from the retry record a press on this problem
    // would replay (not from the last pressed key, which may be another
    // problem's): announced for that key, and different from the editor's.
    armedReplay:
      armedReplay === currentQId &&
      replayArmed(
        staleReplayConfirmedRef.current?.key,
        keptRetryRecord(
          retryStore,
          sessionId,
          currentQId,
          acknowledgedSubmitKeysRef.current,
          submitKeyRef.current
        ),
        codeInEditor()
      ),
  });
  const runStatusLabelMap: Record<RunVerdict, string> = {
    QUEUED: "Queued",
    RUNNING: "Running…",
    // Never "Accepted": a Run is not a submission (see `runPassedTitle`).
    AC: "Run finished",
    WA: "Wrong answer",
    TLE: "Too slow (time limit)",
    MLE: "Out of memory",
    RE: "Runtime error",
    CE: "Didn’t compile",
    OLE: "Too much output",
    ILE: "Idleness limit exceeded",
    SE: "Judging failed",
    IE: "Judge error. Please retry.",
  };
  // The same derivation, per kind of run, so each tab reads its own results
  // instead of both reading whichever ran last.
  const testsFor = (slice: RunSlice): any[] | null =>
    slice.attemptId && slice.result && !isPendingSubmissionStatus(slice.result.status)
      ? (testResults[slice.attemptId] ?? null)
      : null;
  // A Run that passed is grey, not green: green reads as finished work.
  const runTone = (status: RunVerdict) => (status === "AC" ? "RUN_FINISHED" : status);
  const runStatusFor = (slice: RunSlice) =>
    slice.error
      ? {
          // The run never reached a verdict; the message below says why (empty
          // code, cooldown, offline), so the label must not claim it was the network.
          label: slice.errorLabel ?? "Run didn’t start",
          color: "var(--color-text-red)",
          bg: "var(--color-error-muted)",
          border: "color-mix(in srgb, var(--color-error) 28%, transparent)",
          icon: "error" as const,
        }
      : slice.timedOut
        ? {
            // Verdict not back yet, the submission is still queued on the judge.
            label: "Still running…",
            color: "var(--color-text-yellow)",
            bg: "color-mix(in srgb, var(--color-text-yellow) 10%, transparent)",
            border: "color-mix(in srgb, var(--color-text-yellow) 28%, transparent)",
            icon: "pending" as const,
          }
        : slice.result
          ? {
              label: runStatusLabelMap[slice.result.status] ?? slice.result.status,
              color: VERDICT_COLORS[runTone(slice.result.status)] ?? "var(--color-text-secondary)",
              bg:
                VERDICT_BG[runTone(slice.result.status)] ??
                "color-mix(in srgb, var(--color-text-secondary) 12%, transparent)",
              border:
                VERDICT_BORDER[runTone(slice.result.status)] ??
                "color-mix(in srgb, var(--color-text-secondary) 30%, transparent)",
              icon:
                slice.result.status === "QUEUED" || slice.result.status === "RUNNING"
                  ? ("loading" as const)
                  : ("dot" as const),
            }
          : null;
  // One view per kind of run. The terminal picks by tab, so the two panes
  // never read each other's results.
  function runSourceChanged(mode: "all" | "custom") {
    const snapshot = runSources[runQuestionKey]?.[mode];
    return Boolean(
      snapshot &&
      (snapshot.questionId !== currentQId ||
        (snapshot.workspaceFingerprint
          ? snapshot.workspaceFingerprint !==
            workspaceFingerprint(
              toLanguageId(selectedLanguage),
              workspaceFromFiles(editorFiles, questionEntrypoints[currentQId] ?? "")
            )
          : snapshot.fileId !== activeFileId ||
            snapshot.filename !== (activeFile?.name ?? "main.cpp") ||
            snapshot.source !== currentCode) ||
        snapshot.language !== toLanguageId(selectedLanguage))
    );
  }
  const sampleSourceChanged = runSourceChanged("all");
  const customSourceChanged = runSourceChanged("custom");
  const runViews = useMemo(
    () => ({
      all: {
        ...runSlices.all,
        tests: testsFor(runSlices.all),
        status: runStatusFor(runSlices.all),
        sourceChanged: sampleSourceChanged,
      },
      custom: {
        ...runSlices.custom,
        tests: testsFor(runSlices.custom),
        status: runStatusFor(runSlices.custom),
        sourceChanged: customSourceChanged,
        sentCases: runSources[runQuestionKey]?.custom?.cases,
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- both helpers read only these
    [runSlices, testResults, sampleSourceChanged, customSourceChanged, runSources, runQuestionKey]
  );
  const runStatus = runViews[runMode].status;
  const runProgressPhase = runError
    ? 2
    : !runResult
      ? isRunning
        ? 0
        : -1
      : runResult.status === "QUEUED"
        ? 0
        : runResult.status === "RUNNING"
          ? 1
          : 2;
  const runMetrics =
    runResult && runResult.status !== "QUEUED" && runResult.status !== "RUNNING"
      ? [
          runResult.runtime_ms != null ? `${runResult.runtime_ms}ms` : null,
          memoryLabel(runResult.memory_kb),
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  const activeQuestionRunning = isRunning && runningQuestionKey === runQuestionKey;
  const shouldShowRunProgress = Boolean(
    activeQuestionRunning || runResult || runError || runTimedOut
  );
  // Per-sample results for the most recent "Run on Judge". Pulled from the same
  // `testResults` cache the Attempts expansion uses, keyed by the run's attempt
  // id. Only populated once the run reaches a terminal (non-CE) verdict.
  const runSampleTests: any[] | null = testsFor(runSlices[runMode]);
  // The lock on Submit ends by the clock, and nothing else draws the room then.
  // Again when that was too early: a reply may have put the clock back meanwhile.
  const [lockDraws, drawAgain] = useState(0);
  useEffect(() => {
    const left = judgingLockLeftMs(submissionsList, serverNow());
    if (!left) return;
    const timer = setTimeout(() => drawAgain((n) => n + 1), left + 50);
    return () => clearTimeout(timer);
  }, [submissionsList, lockDraws]);
  const latestAttempt = submissionsList[0] ?? null;
  const activeDraftStatus = draftStatus(!activeUnsavedOnDevice);
  const submissionSource = latestAttempt ? submittedSources[latestAttempt.id] : undefined;
  const compilerText = runResult ? runResult.compile_output : latestAttempt?.compile_output;
  const compilerDiagnostic = useMemo(
    () => (compilerText ? firstCompilerError(compilerText) : null),
    [compilerText]
  );
  const diagnosticContext = {
    questionId: currentQId,
    fileId: activeFileId,
    filename: activeFile?.name ?? "main.cpp",
    source: currentCode,
    language: toLanguageId(selectedLanguage),
  };
  // Historical submissions omit source/file identity; only a matching run can navigate safely.
  const canJumpToCompilerError = Boolean(
    !isRunning &&
    runResult?.status === "CE" &&
    !runViews[runMode].sourceChanged &&
    compilerDiagnostic &&
    canNavigateDiagnostic(compilerDiagnostic, runSourceSnapshot, diagnosticContext)
  );
  const jumpToCompilerError = () => {
    if (
      !canJumpToCompilerError ||
      !compilerDiagnostic ||
      !canNavigateDiagnostic(compilerDiagnostic, runSourceSnapshot, diagnosticContext)
    )
      return;
    setDiagnosticNavigation((previous) => ({
      ...diagnosticContext,
      line: compilerDiagnostic.line,
      column: compilerDiagnostic.column,
      sequence: (previous?.sequence ?? 0) + 1,
    }));
  };

  const latestAttemptTests = latestAttempt ? testResults[latestAttempt.id] : null;
  const latestAttemptPending = latestAttempt
    ? latestAttempt.status === "QUEUED" || latestAttempt.status === "RUNNING"
    : false;
  const latestAttemptPassed = latestAttemptTests
    ? latestAttemptTests.filter((tr: any) => tr.verdict === "AC").length
    : 0;
  const latestAttemptFirstFailed = firstFailedTest(latestAttemptTests);
  const submissionsByQuestion = useMemo(() => {
    const grouped: Record<string, any[]> = {};
    for (const sub of allSubmissionsList) {
      const qId = String(sub.problem_id ?? "");
      if (!qId) continue;
      (grouped[qId] ??= []).push(sub);
    }
    Object.values(grouped).forEach((items) =>
      items.sort((a, b) => Number(b.attempt_no ?? 0) - Number(a.attempt_no ?? 0))
    );
    return grouped;
  }, [allSubmissionsList]);
  const questionStatusMap = useMemo(() => {
    const map: Record<
      string,
      { label: string; shortLabel: string; color: string; bg: string; border: string }
    > = {};
    for (const q of questions) {
      const attempts = submissionsByQuestion[q.id] ?? [];
      const hasAccepted = attempts.some((sub) => (sub.final_verdict ?? sub.status) === "AC");
      const hasPending = attempts.some(
        (sub) => sub.status === "QUEUED" || sub.status === "RUNNING"
      );
      const hasAttempt = attempts.length > 0;
      // First of all: this code exists only in the open editor. Everything else is
      // on this device already, written at each key.
      if (unsavedOnDevice.includes(q.id)) {
        map[q.id] = {
          label: "Not saved",
          shortLabel: "Not saved",
          color: "var(--verdict-tle)",
          bg: "color-mix(in srgb, var(--verdict-tle) 10%, transparent)",
          border: "color-mix(in srgb, var(--verdict-tle) 24%, transparent)",
        };
      } else if (hasAccepted) {
        map[q.id] = {
          label: "Accepted submission",
          shortLabel: "AC",
          color: "var(--verdict-ac)",
          bg: "color-mix(in srgb, var(--verdict-ac) 10%, transparent)",
          border: "color-mix(in srgb, var(--verdict-ac) 28%, transparent)",
        };
      } else if (hasPending) {
        map[q.id] = {
          label: "Attempted",
          shortLabel: "Run",
          color: "var(--color-accent-base)",
          bg: "rgb(var(--accent-rgb) / 0.1)",
          border: "rgb(var(--accent-rgb) / 0.28)",
        };
      } else if (hasAttempt) {
        map[q.id] = {
          label: "Needs review",
          shortLabel: "Review",
          color: "var(--verdict-tle)",
          bg: "color-mix(in srgb, var(--verdict-tle) 10%, transparent)",
          border: "color-mix(in srgb, var(--verdict-tle) 28%, transparent)",
        };
      } else if (savedAnswers[q.id] || (q.id === currentQId && hasUnsavedChanges)) {
        map[q.id] = {
          label: "Saved",
          shortLabel: "Saved",
          // A muted green, distinct from the bright AC token so "saved" never
          // reads as "accepted" in the nav.
          color: "color-mix(in srgb, var(--verdict-ac) 55%, var(--text-dim))",
          bg: "color-mix(in srgb, var(--verdict-ac) 8%, transparent)",
          border: "color-mix(in srgb, var(--verdict-ac) 22%, transparent)",
        };
      } else {
        map[q.id] = {
          label: "Not started",
          shortLabel: "Open",
          color: "var(--text-dim)",
          bg: "color-mix(in srgb, var(--color-text-primary) 4%, transparent)",
          border: "color-mix(in srgb, var(--color-text-primary) 12%, transparent)",
        };
      }
    }
    return map;
  }, [
    currentQId,
    hasUnsavedChanges,
    questions,
    savedAnswers,
    submissionsByQuestion,
    unsavedOnDevice,
  ]);
  // ICPC and IOI: the rules on screen, and an IOI candidate's best scores. The
  // board counts the best single submission, not the latest one.
  const classic = classicMode(contest?.scoring, questions);
  const penaltyMinutes = contest?.scoring?.penaltyMinutes ?? null;
  const rules = useMemo(
    () =>
      classic.mode
        ? [...contestRules(classic.mode, classic.confirmed, penaltyMinutes), NOT_AUTO_SUBMITTED]
        : undefined,
    [classic.mode, classic.confirmed, penaltyMinutes]
  );
  const historyKnown =
    submissionHistoryStatus === "available" || submissionHistoryStatus === "stale";
  // A kept key means that a submission was sent and nobody confirmed it.
  const attemptsKnown =
    historyKnown &&
    submissionFailure?.outcome !== "again" &&
    !keptRetryRecord(
      retryStore,
      sessionId,
      currentQId,
      acknowledgedSubmitKeysRef.current,
      submitKeyRef.current
    );
  const showScores = classic.mode === "ioi" && historyKnown;
  const bestScores = useMemo(
    () =>
      Object.fromEntries(
        showScores ? questions.map((q) => [q.id, bestScore(submissionsByQuestion[q.id] ?? [])]) : []
      ),
    [showScores, questions, submissionsByQuestion]
  );
  const railStatus = useMemo(() => {
    if (!showScores) return questionStatusMap;
    return Object.fromEntries(
      questions.map((q) => {
        const status = questionStatusMap[q.id];
        const best = bestScores[q.id];
        if (!best) return [q.id, status];
        const points = outOf(best.score, q.points);
        // Partial points are a result, not a fault to review.
        return [
          q.id,
          status.shortLabel === "Review" && best.score > 0
            ? { ...status, label: `Best score ${points}`, shortLabel: "Partial", points }
            : { ...status, label: `${status.label}, best score ${points}`, points },
        ];
      })
    );
  }, [showScores, questionStatusMap, bestScores, questions]);
  const totalScore = showScores
    ? outOf(
        questions.reduce((sum, q) => sum + (bestScores[q.id]?.score ?? 0), 0),
        questions.reduce((sum, q) => sum + (q.points ?? 0), 0)
      )
    : null;
  const notSubmitted = historyKnown
    ? questions
        .map((q, i) => (submissionsByQuestion[q.id]?.length ? "" : problemLetter(q, i)))
        .filter(Boolean)
        .join(", ")
    : null;
  const attemptedQuestionCount = questions.filter(
    (q) => (submissionsByQuestion[q.id] ?? []).length > 0
  ).length;
  const acceptedQuestionCount = questions.filter((q) =>
    (submissionsByQuestion[q.id] ?? []).some((sub) => (sub.final_verdict ?? sub.status) === "AC")
  ).length;
  const remainingQuestionCount = Math.max(questions.length - attemptedQuestionCount, 0);
  useEffect(() => {
    if (!availableProblemTabs.includes(problemTab)) setProblemTab("statement");
  }, [activeQ, availableProblemTabs, problemTab]);

  // A camera that hangs still has its stream and its last picture.
  const cameraHealthy = Boolean(cameraStream && cameraVideoReady && !cameraError) && !cameraFailed;
  const cameraStatusLabel = !cameraEnabled
    ? "Camera off"
    : cameraHealthy
      ? "Camera active"
      : cameraError || cameraFailed
        ? "Camera issue"
        : "Camera starting";
  // Driven by the five-second BlazeFace sample, not only by the older
  // faceStatus path -- that one needs its own detector to report "away" and
  // then a five-second grace on top, which is why an empty chair sat there
  // with nothing on screen.
  //
  // Warned on the first bad sample, logged only after three. The warning is
  // free and the candidate can act on it in a second; the record is a claim
  // about their sitting and deserves fifteen seconds of evidence.
  //
  // Nothing about the camera to somebody whom staff permitted without one: they
  // read once that it is permitted.
  const withoutCamera = cameraWaived && !cameraHealthy;
  const cameraWatched = cameraEnabled && !withoutCamera;
  const presenceWarning = cameraWatched && presenceStatus !== "presence_ok";
  // Framing shares the same banner. It lived inside the camera tile, where
  // it overlapped the buttons and truncated mid-word -- a thumbnail in the
  // corner is not somewhere a sentence can be read. One place for anything
  // the camera needs to say.
  // Ranked above framing and below presence. "Nobody is in the chair" is
  // more urgent; "sit a little more centrally" is less consequential than
  // being told something on the desk is about to be flagged.
  // Above everything else the banner says. A second screen is not a framing
  // nudge: nothing else on this list lets someone read a different document
  // for the whole paper, and it is the one a candidate can fix in seconds by
  // unplugging it.
  const displayWarning = monitorCount > 1;
  const objectWarning = cameraWatched && !presenceWarning && !displayWarning && objectHint !== null;
  const framingWarning =
    cameraWatched && !presenceWarning && !displayWarning && !objectWarning && framingHint !== "ok";
  const cameraWaiverNews = withoutCamera && !displayWarning && !cameraWaiverTold;
  const shouldShowFaceBlock =
    displayWarning ||
    presenceWarning ||
    objectWarning ||
    framingWarning ||
    cameraWaiverNews ||
    (cameraFailed && !withoutCamera);
  // Says what to do, in the fewest words that still say it. Nothing about
  // pausing or resuming: nothing is paused any more.
  const FRAMING_TITLE: Record<string, string> = {
    off_centre: "Move back into the centre of the frame",
    too_close: "Move back a little",
    too_far: "Move a bit closer",
  };
  // "Phone detected" rather than the raw COCO label: the class is
  // `cell phone`, which reads as machine output in the middle of an exam.
  const OBJECT_TITLE: Record<string, string> = {
    "cell phone": "Phone detected - this will be flagged",
  };
  const faceBlockTitle = displayWarning
    ? `${monitorCount} screens detected - disconnect the extra one`
    : cameraWaiverNews
      ? "You were permitted to take this exam without a camera"
      : !cameraHealthy
        ? "Camera not responding"
        : presenceStatus === "multiple_faces"
          ? "More than one person in frame"
          : presenceWarning
            ? "Come back into frame"
            : objectWarning
              ? (OBJECT_TITLE[objectHint ?? ""] ?? "Something on your desk will be flagged")
              : (FRAMING_TITLE[framingHint] ?? "Adjust your position");
  const faceBlockMessage = displayWarning
    ? "Only one screen is allowed during the exam. This has been flagged."
    : cameraWaiverNews
      ? "You do not have to do anything."
      : !cameraHealthy
        ? cameraError || "Waiting for a live camera frame."
        : presenceStatus === "multiple_faces"
          ? "Make sure nobody else is visible behind you."
          : presenceWarning
            ? "Face the camera so it can see you."
            : objectWarning
              ? "Move it out of view of the camera. An invigilator will review the frame."
              : "The camera can see you, but not clearly enough to check.";
  // The camera warning is not critical and never was. It paused the
  // workspace behind a modal for a candidate who had looked down at their
  // keyboard, and the only button on it was Exit contest -- so a two-second
  // inconvenience offered abandoning the paper as its remedy. It is a toast
  // now: it says what to do and goes away when they do it.
  // The oldest announcement this candidate has not acknowledged, if any.
  // Oldest first so a burst reads in the order it was issued.
  const pendingAnnouncement = sessionId ? nextToShow(announcements, localStorage, sessionId) : null;

  const acknowledgeCurrent = useCallback(() => {
    if (!pendingAnnouncement || !sessionId) return;
    setAckBusy(true);
    // Recorded locally first. The server is the authority, but a candidate
    // who acknowledged must not be shown the same postponement again while
    // the request is still in flight or if it fails outright.
    rememberAck(localStorage, sessionId, pendingAnnouncement.uid);
    const uid = pendingAnnouncement.uid;
    void acknowledgeAnnouncement(contestId, uid).finally(() => {
      setAckBusy(false);
      setAnnouncements((prev) =>
        prev.map((row) => (row.uid === uid ? { ...row, acknowledged: true } : row))
      );
    });
  }, [pendingAnnouncement, sessionId, contestId]);

  // Ranks with the lock violation: both are mandatory, and an announcement
  // that a lower-priority dialog could cover is an announcement missed.
  const announcementActive = pendingAnnouncement !== null;
  const criticalOverlayActive = (lockGraceActive && lockGraceCountdown === 0) || announcementActive;
  // Writing needs no connection while this device keeps the code. Only when it
  // cannot, the editor has the one copy there is, and the candidate has to stop
  // and call for help.
  const networkOverlayActive =
    unsavedOnDevice.length > 0 &&
    connectionInterrupted &&
    disconnectGraceExpired &&
    !criticalOverlayActive &&
    !bellRung &&
    !sessionEnded &&
    timeUpState === "idle";
  const networkDialogRef = useFocusTrap<HTMLDialogElement>(networkOverlayActive && !leaveConfirm);

  const lockViolationDialogRef = useFocusTrap<HTMLDivElement>(
    lockGraceActive && lockGraceCountdown === 0 && timeUpState === "idle" && !leaveConfirm
  );
  // No focus trap: the candidate is still typing, and this must not take
  // the keyboard away to tell them to look up.
  // Paused under a critical overlay (an announcement): a dismissible trap
  // there would let Escape through the native rule (review of #541).
  const mediaWarningDialogRef = useFocusTrap<HTMLDivElement>(
    showMediaToggleWarning &&
      !leaveConfirm &&
      !networkOverlayActive &&
      !criticalOverlayActive &&
      timeUpState === "idle",
    cancelMediaToggle
  );
  // The neutral entry screen (D-01) shows only a pending announcement and the
  // camera warning of the room's overlays, so only those may hide Help there:
  // it is the way to an organizer while it waits.
  const neutralEntry = showTeamLobby && teamRoundUnresolved(lobbyState);
  const supportChatActive =
    showSupportChat &&
    timeUpState === "idle" &&
    (neutralEntry
      ? !announcementActive && !showMediaToggleWarning
      : !criticalOverlayActive &&
        !networkOverlayActive &&
        !showMediaToggleWarning &&
        !showSupportModal);
  const closeSupportChat = useCallback(() => setShowSupportChat(false), []);
  /** Something lies over the room: its panels take no keys and no clicks. */
  const roomCovered =
    leaveConfirm ||
    criticalOverlayActive ||
    networkOverlayActive ||
    showSupportModal ||
    showSupportChat ||
    showMediaToggleWarning ||
    timeUpState !== "idle";
  /** The same while the finish review is open; the review itself takes `roomCovered`. */
  const panelsSuspended = roomCovered || submitConfirm;
  const supportChatDialogRef = useFocusTrap<HTMLDivElement>(supportChatActive, closeSupportChat);
  const supportDialogRef = useFocusTrap<HTMLDivElement>(
    showSupportModal &&
      !leaveConfirm &&
      !criticalOverlayActive &&
      !networkOverlayActive &&
      timeUpState === "idle",
    closeSupport
  );
  const finishReceiptDialogRef = useFocusTrap<HTMLDivElement>(
    timeUpState !== "idle" && !leaveConfirm
  );
  // No dismissal callback: Escape must not close an announcement. The only
  // way out is the acknowledgement, which is the record staff rely on.
  const announcementDialogRef = useFocusTrap<HTMLDivElement>(
    announcementActive && timeUpState === "idle"
  );
  useEffect(() => {
    if (
      criticalOverlayActive ||
      networkOverlayActive ||
      submitConfirm ||
      showSupportModal ||
      showSupportChat ||
      showMediaToggleWarning ||
      timeUpState !== "idle"
    )
      setThemeMenuOpen(false);
  }, [
    criticalOverlayActive,
    networkOverlayActive,
    submitConfirm,
    showSupportModal,
    showSupportChat,
    showMediaToggleWarning,
    timeUpState,
  ]);

  // For the panels that a key must not draw. Above the first early return.
  const pickCamera = useStableCallback(handlePickCamera);
  const toggleMedia = useStableCallback(handleToggleMedia);
  const changeCases = useStableCallback(mutateCustomCases);
  const runCustom = useStableCallback(() => void triggerRun(true));
  const runSample = useStableCallback(runSampleAsCustomCase);
  const checkRunAgain = useStableCallback(recheckRun);
  const jump = useStableCallback(jumpToCompilerError);
  const finishNow = useStableCallback(handleSubmitConfirmed);
  const focusEditor = useStableCallback(toggleEditorFocus);
  const resetLayout = useStableCallback(resetWorkspaceLayout);
  const navigate = useStableCallback(navigateWorkspace);
  const workspaceControls = useMemo(
    () => (
      <>
        {inJudgeWorkspace && (
          <JudgeWorkspacePanel contestUid={contestId} suspended={panelsSuspended} />
        )}
        {inTeamWorkspace && teamWorkspaceReady && (
          <TeamWorkspacePanel
            contestUid={contestId}
            state={lobbyState}
            onApprove={(revision) => lobbyController.current?.approve(revision)}
            onWithdraw={(revision) => lobbyController.current?.withdraw(revision)}
            suspended={panelsSuspended}
          />
        )}
        <WorkspaceControls
          suspended={panelsSuspended}
          focused={editorFocused}
          onFocus={focusEditor}
          onReset={resetLayout}
          onNavigate={navigate}
        />
      </>
    ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the callbacks never change
    [
      contestId,
      inJudgeWorkspace,
      inTeamWorkspace,
      teamWorkspaceReady,
      lobbyState,
      panelsSuspended,
      editorFocused,
    ]
  );
  const finishQuestions = useMemo(
    () =>
      finishReviewQuestions(questions, inTeamWorkspace ? lobbyState : null).map((q) => ({
        id: q.id,
        title: q.title,
        submissionCount: (submissionsByQuestion[q.id] ?? []).length,
        pendingCount: (submissionsByQuestion[q.id] ?? []).filter((sub) =>
          isPendingSubmissionStatus(sub.status)
        ).length,
        hasAccepted: (submissionsByQuestion[q.id] ?? []).some(
          (sub) => (sub.final_verdict ?? sub.status) === "AC"
        ),
        bestScore: bestScores[q.id]
          ? outOf(bestScores[q.id]!.score, questions.find((x) => x.id === q.id)?.points)
          : undefined,
      })),
    [questions, inTeamWorkspace, lobbyState, submissionsByQuestion, bestScores]
  );

  const canEnterTeamPart =
    entryReady &&
    !editorLocked &&
    !criticalOverlayActive &&
    !networkOverlayActive &&
    !leaveConfirm &&
    !submitConfirm &&
    !showSupportChat &&
    !showSupportModal &&
    !showMediaToggleWarning &&
    !pendingRedirect;

  if (pendingRedirect) {
    return loadError ? (
      <ContestLoadErrorScreen
        loadError={loadError}
        router={router}
        onRetry={() => void redirectAfterRelease(pendingRedirect)}
        exitTo={pendingRedirect.startsWith("/session/") ? "/home" : pendingRedirect}
      />
    ) : (
      <BootScreen label="Releasing device controls..." />
    );
  }

  // SECURITY: while the lockdown probe is pending, or while bouncing an
  // unlocked direct-entry back to onboarding, render a neutral securing screen.
  // Never flash the contest UI before lockdown is confirmed engaged.
  if (!entryReady && timeUpState === "idle") {
    const waiting = paperWait && paperWaitCopy(paperWait.progress);
    return (
      <BootScreen
        label={waiting?.label ?? "Securing session…"}
        detail={waiting?.detail}
        onExit={() => void redirectAfterRelease("/home")}
      />
    );
  }

  const renderTeamLobby =
    showTeamLobby ||
    (desktopTeamRoom &&
      lobbyState.status !== "solo" &&
      lobbyState.status !== "wrong-contest" &&
      loading);

  const cameraTile = (
    <CameraTile
      voiceTargetRef={setCameraVoiceTarget}
      inLobby={renderTeamLobby}
      teamVoice={desktopTeamRoom && lobbyState.status !== "solo"}
      presenceStatus={presenceStatus}
      onPickCamera={pickCamera}
      cameraVideoRef={bindCameraVideo}
      cameraStream={cameraStream}
      cameraError={cameraError}
      sidebarCollapsed={sidebarCollapsed}
      cameraStatusLabel={cameraStatusLabel}
      cameraCollapsed={cameraCollapsed}
      cameraHealthy={cameraHealthy}
      cameraEnabled={cameraEnabled}
      micEnabled={micEnabled}
      micUnavailable={micUnavailable}
      handleToggleMedia={toggleMedia}
    />
  );

  // The incident report needs the room; the neutral entry screen offers only Help.
  const helpRequest = (withIncidentReport: boolean) => (
    <HelpRequestModal
      open={supportChatActive}
      contestId={contestId}
      onClose={closeSupportChat}
      kind="OTHER"
      summary="I need help during my assessment."
      secondaryAction={
        withIncidentReport && (
          <Button
            type="button"
            label="Report a device incident with diagnostics"
            variant="secondary"
            style={{
              marginInlineEnd: "auto",
              maxWidth: "100%",
              flexShrink: 0,
              height: "auto",
              whiteSpace: "normal",
              border: "var(--border-width) solid var(--color-border-emphasized)",
            }}
            onClick={() => {
              setShowSupportChat(false);
              setShowSupportModal(true);
            }}
          />
        )
      }
      renderDialog={(content) => (
        <ContestOverlay labelId="support-chat-title" dialogRef={supportChatDialogRef} wide>
          <Heading level={2} id="support-chat-title">
            Talk to your organizer
          </Heading>
          {neutralEntry && connectionInterrupted && (
            <Banner
              status="warning"
              title="We cannot reach the exam server from this computer. Tell your invigilator in person."
            />
          )}
          {content}
        </ContestOverlay>
      )}
    />
  );

  const mediaToggleWarning = showMediaToggleWarning && (
    <ContestOverlay labelId="media-toggle-warning-title" dialogRef={mediaWarningDialogRef}>
      <VStack gap={3}>
        <Heading level={2} id="media-toggle-warning-title">
          This action will be logged.
        </Heading>
        <Text color="secondary">
          Turning off your camera or microphone may affect proctoring validation.
        </Text>
      </VStack>
      <HStack gap={3} justify="end" wrap="wrap">
        <Button label="Cancel" variant="secondary" onClick={cancelMediaToggle} />
        <Button label="Continue" variant="primary" onClick={confirmMediaToggle} />
      </HStack>
    </ContestOverlay>
  );
  // Above the rest: whatever else is on screen, a postponement is the thing
  // the candidate most needs to read. Suppressed only once the paper is over,
  // when the finish receipt owns the screen.
  const announcementOverlay = pendingAnnouncement && timeUpState === "idle" && (
    <AnnouncementOverlay
      announcement={pendingAnnouncement}
      onAcknowledge={acknowledgeCurrent}
      busy={ackBusy}
      dialogRef={announcementDialogRef}
    />
  );
  // One Help instance, one camera-off warning and one announcement, keyed,
  // beside whichever screen is up: typed text survives the hand-over from the
  // neutral screen to the room, and so do the dialogs with their focus traps.
  const withHelp = (screen: ReactNode, withIncidentReport: boolean) => (
    <>
      <Fragment key="screen">{screen}</Fragment>
      <Fragment key="help">{helpRequest(withIncidentReport)}</Fragment>
      <Fragment key="media">{mediaToggleWarning}</Fragment>
      <Fragment key="announcement">{announcementOverlay}</Fragment>
    </>
  );

  // Until the server proves a team round, a solo contest must not see a team
  // lobby (D-01). The wait has no end while the probe fails, so it keeps the
  // camera on screen and the same Help as the room.
  if (neutralEntry)
    return withHelp(
      <>
        <BootScreen
          {...teamRoundWaitCopy(lobbyState)}
          onExit={() => void redirectAfterRelease("/home")}
          onHelp={() => setShowSupportChat(true)}
        >
          {/* In flow below the actions, so it never covers them on a small window. */}
          <div style={{ width: "calc(var(--spacing-10) * 5.5)", maxWidth: "100%" }}>
            {cameraTile}
          </div>
        </BootScreen>
      </>,
      false
    );

  if (loading && !renderTeamLobby) {
    const phase = paperWait ? paperWaitCopy(paperWait.progress) : entryWaitPhase(bootWaitedMs);
    return withHelp(
      <BootScreen
        label={phase.label}
        detail={phase.detail}
        onExit={() => void redirectAfterRelease("/home")}
      />,
      false
    );
  }

  if (loadError && !showTeamLobby) {
    return (
      <ContestLoadErrorScreen
        loadError={loadError}
        router={router}
        exitTo={loadError === TEAM_WRONG_CONTEST_MESSAGE ? "/login" : undefined}
        onRetry={
          loadRetryable
            ? () => {
                autoLoadRetriesRef.current = 0;
                setLoading(true);
                setLoadAttempt((n) => n + 1);
              }
            : undefined
        }
      />
    );
  }

  const room = (
    <AppShell
      height="fill"
      contentPadding={0}
      data-contest-page
      style={{
        height: "100dvh",
        background: "var(--color-background-body)",
        color: "var(--color-text-primary)",
      }}
    >
      <VStack
        gap={0}
        style={{ height: "100%", minHeight: 0, overflow: "hidden", paddingTop: topSafeInset }}
      >
        <KioskBanner />
        {inTeamWorkspace && teamWorkspaceReady && (
          <TeamActivityNotices board={lobbyState.board} suspended={panelsSuspended} />
        )}

        {lockGraceActive && lockGraceCountdown > 0 && (
          <LockGraceToast lockGraceCountdown={lockGraceCountdown} />
        )}
        {lockGraceActive && lockGraceCountdown === 0 && (
          <BlockedAppsOverlay
            lockViolationDialogRef={lockViolationDialogRef}
            blockedApps={blockedApps}
            onExit={requestLeave}
          />
        )}
        {!renderTeamLobby && (
          <TopBar
            online={!networkDisconnected}
            markedQuestionIds={markedQuestionIds}
            workspaceControls={workspaceControls}
            contest={contest}
            rules={rules}
            clock={clock}
            handleContestExpiry={onContestExpiry}
            setShowSupportModal={setShowSupportChat}
            submitConfirm={submitConfirm}
            setSubmitConfirm={setSubmitConfirm}
            submitError={submitError}
            setSubmitError={setSubmitError}
            handleSubmitConfirmed={finishNow}
            submissionPending={isSubmitting}
            timeUpState={timeUpState}
            finishHistoryStatus={submissionHistoryStatus}
            finishQuestions={finishQuestions}
            finishDraftStatus={
              unsavedOnDevice.length
                ? `Not saved on this device: ${questions
                    .filter((q) => unsavedOnDevice.includes(q.id))
                    .map((q) => q.title)
                    .join(", ")}. That code exists only in the open editor.`
                : "Drafts: Saved on this device."
            }
            finishDraftNeedsAttention={unsavedOnDevice.length > 0}
            finishReviewSuspended={roomCovered}
            onReviewQuestion={onSwitchQuestion}
          />
        )}
        {entryReady &&
          typeof window !== "undefined" &&
          supportsTeamDesktopWebView(
            Boolean(window.__TAURI__),
            navigator.platform,
            navigator.userAgent
          ) && (
            <TeamVoiceControls
              compact={true}
              cameraTarget={cameraVoiceTarget}
              toolbarTarget={voiceFooterTarget}
              lobbyTarget={lobbyVoiceTarget}
              membersTarget={renderTeamLobby ? lobbyMembersTarget : null}
              onMembersReady={setVoiceMembersReady}
              renderMembers={(snapshot, onVolume) => (
                <TeamLobbyMembers state={lobbyState} snapshot={snapshot} onVolume={onVolume} />
              )}
              contestUid={contestId}
              projection={lobbyState}
              enabled={
                entryReady &&
                Boolean(sessionId) &&
                !isDryRun &&
                !bellRung &&
                !sessionEnded &&
                contestPhase !== "ended"
              }
              suspended={panelsSuspended}
            />
          )}
        <VStack
          gap={0}
          className="contest-camera-region"
          data-team-lobby={renderTeamLobby ? "true" : undefined}
          style={{ flex: 1, minHeight: 0, minWidth: 0, position: "relative", overflow: "hidden" }}
        >
          {renderTeamLobby ? (
            <VStack gap={4} as="main" className="team-lobby-main" style={{ minWidth: 0 }}>
              {editorLocked && <Text role="status">{judgingUnavailableReason}</Text>}
              <VStack
                gap={0}
                inert={
                  criticalOverlayActive ||
                  networkOverlayActive ||
                  leaveConfirm ||
                  showSupportChat ||
                  undefined
                }
              >
                <TeamLobby
                  key={contestId}
                  contestUid={contestId}
                  state={lobbyState}
                  voiceTargetRef={setLobbyVoiceTarget}
                  actions={
                    <HStack gap={2} wrap="wrap" aria-label="Lobby actions">
                      <ThemeToggle />
                      <Button
                        label="Help"
                        variant="secondary"
                        onClick={() => setShowSupportChat(true)}
                      />
                      <Button label="Exit contest" variant="secondary" onClick={requestLeave} />
                    </HStack>
                  }
                  onClaim={(label) => {
                    void lobbyController.current?.claim(label);
                  }}
                  onRelease={() => {
                    void lobbyController.current?.release();
                  }}
                  onReady={() => {
                    if (canEnterTeamPart) lobbyController.current?.ready();
                  }}
                  canEnter={canEnterTeamPart}
                  onEnter={() => {
                    if (canEnterTeamPart) setEnteredTeamPart(true);
                  }}
                />
              </VStack>
            </VStack>
          ) : (
            <>
              <HStack
                gap={0}
                className="contest-body"
                data-editor-focus={editorFocused ? "true" : "false"}
                align="stretch"
                style={{
                  flex: 1,
                  minHeight: 0,
                  minWidth: 0,
                  overflow: "hidden",
                  position: "relative",
                }}
              >
                <QuestionRail
                  teamPartLabels={teamPartLabels}
                  markedQuestionIds={markedQuestionIds}
                  questions={questions}
                  activeQ={activeQ}
                  switchQuestion={onSwitchQuestion}
                  sidebarCollapsed={sidebarCollapsed}
                  setSidebarCollapsed={setSidebarCollapsed}
                  questionStatusMap={railStatus}
                  totalScore={totalScore}
                  acceptedQuestionCount={acceptedQuestionCount}
                  cameraPreviewAvailable={Boolean(cameraStream ?? cameraError)}
                  cameraPreviewVisible={!cameraCollapsed && Boolean(cameraStream ?? cameraError)}
                  onToggleCameraPreview={toggleCameraPreview}
                  referenceOpen={referenceOpen}
                  onToggleReference={toggleReference}
                  assistantOpen={assistantOpen}
                  onToggleAssistant={toggleAssistant}
                />
                {assistantMounted && (
                  <AssistantPanel
                    contestUid={contestId}
                    onClose={closeAssistant}
                    width={assistantWidth}
                    hidden={!assistantOpen}
                  />
                )}
                {assistantOpen && (
                  <>
                    <WorkspaceResizeHandle
                      className="contest-splitter"
                      direction="horizontal"
                      value={assistantWidth}
                      min={18}
                      max={ASSISTANT_MAX_WIDTH}
                      onChange={setAssistantWidth}
                      containerSelector=".contest-body"
                      label="Resize docs assistant panel"
                    />
                  </>
                )}
                <ProblemPane
                  imagesPending={imagesPending.includes(currentQId)}
                  markedQuestionIds={markedQuestionIds}
                  toggleQuestionMark={toggleQuestionMark}
                  problemPaneWidth={problemPaneWidth}
                  availableProblemTabs={availableProblemTabs}
                  activeProblemTab={activeProblemTab}
                  setProblemTab={setProblemTab}
                  questions={questions}
                  activeQ={activeQ}
                  problemBodyHtml={problemBodyHtml}
                  handleProblemBodyClick={handleProblemBodyClick}
                  classicMode={classic.mode}
                  rulesConfirmed={classic.confirmed}
                  penaltyMinutes={penaltyMinutes}
                />
                <WorkspaceResizeHandle
                  className="contest-splitter"
                  direction="horizontal"
                  value={problemPaneWidth}
                  min={28}
                  max={52}
                  onChange={updateProblemWidth}
                  containerSelector=".contest-body"
                  label="Resize problem and editor panes"
                />
                <VStack
                  gap={0}
                  className="contest-editor-output"
                  style={{
                    flex: 1,
                    minHeight: 0,
                    minWidth: 0,
                    background: "var(--color-background-body)",
                  }}
                >
                  <LazyMotion features={domAnimation} strict>
                    <AnimatePresence initial={false}>
                      {showRecoveryBanner && (
                        <RecoveryBannerRegion
                          key={`recovery-${currentQId}`}
                          gap={0}
                          initial={false}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{
                            height: { duration: reduceMotion ? 0 : 0.2, ease: [0.22, 1, 0.36, 1] },
                            opacity: { duration: reduceMotion ? 0 : 0.12 },
                          }}
                          style={{ overflow: "hidden", flexShrink: 0 }}
                        >
                          <Banner
                            status="info"
                            container="section"
                            title="Draft restored from this device"
                            description={`Review the recovered code. ${activeDraftStatus.confirmed ? "It is saved on this device." : "Your latest changes are not yet saved on this device."}`}
                            isDismissable
                            onDismiss={() =>
                              setDismissedRecoveryQuestions((prev) => [...prev, currentQId])
                            }
                          />
                        </RecoveryBannerRegion>
                      )}
                    </AnimatePresence>
                  </LazyMotion>
                  {keptDrafts[currentQId] && (
                    <KeptDraftNotice
                      onRestore={() => restoreKeptDraft(currentQId)}
                      onDismiss={() => dismissKeptDraft(currentQId)}
                      hidden={hiddenKeptNotices[currentQId] === keptDrafts[currentQId]}
                      onHide={() =>
                        setHiddenKeptNotices((hidden) => ({
                          ...hidden,
                          [currentQId]: keptDrafts[currentQId],
                        }))
                      }
                      onShow={() =>
                        setHiddenKeptNotices((hidden) => ({ ...hidden, [currentQId]: undefined }))
                      }
                      onlyInMemory={heldDraftsRef.current.has(currentQId)}
                      restoreFailed={keptDrafts[currentQId]?.restoreFailed === true}
                      listFull={keptDrafts[currentQId]?.listFull === true}
                      more={keptDrafts[currentQId]?.more ?? 0}
                      droppedOldest={keptDrafts[currentQId]?.droppedOldest === true}
                      locked={editorLocked}
                    />
                  )}
                  {earlierCodeUnread && (
                    <Banner
                      status="warning"
                      container="section"
                      title="Earlier code has not been checked yet"
                      description="The exam server did not say whether you wrote code on another computer. We keep asking, and will offer it here. You can write meanwhile: nothing of it is overwritten."
                      role="status"
                    />
                  )}
                  {!networkOverlayActive && (!browserOnline || connection !== "online") && (
                    <Banner
                      status="warning"
                      container="section"
                      title="Reconnecting to the exam server"
                      description={connectionDraftAssurance(unsavedOnDevice.length === 0)}
                      role="status"
                      endContent={
                        <Button
                          label="Check again"
                          variant="secondary"
                          size="sm"
                          onClick={() => retryBeatRef.current()}
                        />
                      }
                    />
                  )}
                  {activeUnsavedOnDevice && (
                    <Banner
                      status="error"
                      container="section"
                      title="Your code is not saved"
                      description={`This device refused to store your draft (storage full or blocked). Your code is still in the editor: do not reload or close this window. Saving is retried on every change.${Object.keys(keptDrafts).length ? " Discarding kept copies of your code frees space on this device." : ""}`}
                    />
                  )}
                  {classic.mode && !editorLocked && (
                    <SubmitReminder
                      clock={clock}
                      announceAtStart={classic.confirmed}
                      notSubmitted={notSubmitted}
                    />
                  )}
                  <EditorPanel
                    diagnosticNavigation={diagnosticNavigation}
                    editorFiles={editorFiles}
                    activeFileId={activeFileId}
                    setQuestionActiveFile={setQuestionActiveFile}
                    currentQId={currentQId}
                    selectedLanguage={selectedLanguage}
                    handleLanguageChange={handleLanguageChange}
                    contest={editorContest}
                    languageOptions={cpLanguageOptions}
                    themeMenuOpen={themeMenuOpen}
                    setThemeMenuOpen={setThemeMenuOpen}
                    editorTheme={editorTheme}
                    handleEditorThemeChange={handleEditorThemeChange}
                    isRunning={isRunning}
                    sessionId={sessionId}
                    triggerRun={triggerRun}
                    judgingUnavailableReason={judgingUnavailableReason}
                    readOnly={editorLocked || teamPartReadOnly}
                    allowReadOnlyRun={teamPartReadOnly && !editorLocked}
                    teamSubmissionBlock={teamSubmitBlock}
                    teamRevisionWarning={inTeamWorkspace && !teamPartReadOnly}
                    submitButton={submitButton}
                    isSubmitting={isSubmitting}
                    isEditorEmpty={isEditorEmpty}
                    handleSubmitSolution={handleSubmitSolution}
                    submissionError={submissionError}
                    submissionErrorStatus={submitMessageStatus(submissionFailure?.outcome)}
                    activeQ={activeQ}
                    activeFile={activeFile}
                    currentCode={currentCode}
                    handleCodeChange={handleCodeChange}
                    handleResetCode={handleResetCode}
                    multiFile={currentQuestion?.multi_file_enabled === true}
                    entrypoint={questionEntrypoints[currentQId]}
                    referenceDocs={
                      currentQuestion?.multi_file_enabled
                        ? currentQuestion.reference_docs
                        : undefined
                    }
                    onAddFile={addSourceFile}
                    onRemoveFile={removeSourceFile}
                    onSetEntrypoint={setSourceEntrypoint}
                  />
                  {!terminalCollapsed && (
                    <WorkspaceResizeHandle
                      direction="vertical"
                      reversed
                      value={outputHeightPercent}
                      min={18}
                      max={55}
                      onChange={updateOutputHeight}
                      onCollapse={() => setTerminalCollapsed(true)}
                      containerSelector=".contest-editor-output"
                      label="Resize output panel"
                    />
                  )}
                  <TerminalPanel
                    resultSelection={resultSelections[currentQId]}
                    submissionPending={
                      isSubmitting &&
                      submitKeyRef.current?.sessionId === sessionId &&
                      submitKeyRef.current?.problemLabel === currentQId
                    }
                    runBusy={isRunning}
                    runMode={runMode}
                    customCases={customCases}
                    onCustomCasesChange={changeCases}
                    onRunCustom={runCustom}
                    onRunSampleAsCustom={runSample}
                    readOnly={editorLocked}
                    judgingUnavailableReason={judgingUnavailableReason}
                    compilerDiagnostic={compilerDiagnostic}
                    onJumpToCompilerError={canJumpToCompilerError ? jump : undefined}
                    outputHeightPercent={outputHeightPercent}
                    terminalCollapsed={terminalCollapsed}
                    setTerminalCollapsed={setTerminalCollapsed}
                    shouldShowRunProgress={shouldShowRunProgress}
                    runResult={runResult}
                    runViews={runViews}
                    isRunning={activeQuestionRunning}
                    runTimedOut={runTimedOut}
                    onCheckRunAgain={checkRunAgain}
                    runResultAttemptId={runResultAttemptId}
                    runSampleTests={runSampleTests}
                    /* The worked examples the statement already shows. The judge
                 sends no input or expected output for a sample and does not
                 need to -- the candidate is reading both a few inches up. */
                    sampleExamples={questions[activeQ]?.samples}
                    cpInteractive={Boolean(questions[activeQ]?.cp?.interactive)}
                    sampleTests={questions[activeQ]?.cp?.sample_tests}
                    bestScore={bestScores[activeQLabel]}
                    worth={questions[activeQ]?.points}
                    sampleTestCount={questions[activeQ]?.cp?.sample_count ?? 0}
                    cpScoring={
                      questions[activeQ]?.judge_engine === "cp"
                        ? questions[activeQ]?.cp?.scoring === "ioi"
                          ? "ioi"
                          : "icpc"
                        : null
                    }
                    runError={runError}
                    isEditorEmpty={isEditorEmpty}
                    submissionsList={submissionsList}
                    problemLabel={activeQLabel}
                    loadingSubmissions={loadingSubmissions}
                    expandedAttemptId={expandedAttemptId}
                    toggleExpandAttempt={toggleExpandAttempt}
                    testResults={testResults}
                    testResultFilter={testResultFilter}
                    setTestResultFilter={setTestResultFilter}
                    latestAttempt={latestAttempt}
                    attemptsKnown={attemptsKnown}
                    latestAttemptTests={latestAttemptTests}
                    latestAttemptPending={latestAttemptPending}
                    latestAttemptPassed={latestAttemptPassed}
                    latestAttemptFirstFailed={latestAttemptFirstFailed}
                    runStatus={runStatus}
                    runMetrics={runMetrics}
                    runProgressSteps={RUN_PROGRESS_STEPS}
                    runProgressPhase={runProgressPhase}
                    terminalUnread={terminalUnread}
                  />
                </VStack>
                {referenceMounted && (
                  <VStack
                    gap={0}
                    style={{
                      position: "absolute",
                      inset: 0,
                      zIndex: 6,
                      background: "var(--color-background-body)",
                      minHeight: 0,
                      minWidth: 0,
                      // display:none and not unmounting: the DOM, and with it
                      // the scroll position of the page being read, is what
                      // makes coming back free.
                      display: referenceOpen ? undefined : "none",
                    }}
                    aria-hidden={!referenceOpen}
                  >
                    <ReferencePanel onClose={closeReference} hidden={!referenceOpen} />
                  </VStack>
                )}
              </HStack>
            </>
          )}
          {cameraTile}
          {renderTeamLobby && (
            <VStack gap={0} style={{ minWidth: 0, gridArea: "members" }}>
              {!voiceMembersReady && <TeamLobbyMembers state={lobbyState} />}
              <VStack ref={setLobbyMembersTarget} gap={0} />
            </VStack>
          )}
        </VStack>
        {!renderTeamLobby && (
          <FooterTrustStrip
            proctoringOk={proctoringOk}
            footerStatusDot={footerStatusDot}
            cameraStatus={footerCameraStatus(cameraEnabled, cameraHealthy, cameraError)}
            online={browserOnline && connection === "online"}
            saveIndicator={saveIndicator}
            draftStatusLabel={activeDraftStatus.label}
            draftConfirmed={activeDraftStatus.confirmed}
            activeQ={activeQ}
            questions={questions}
            attemptedQuestionCount={attemptedQuestionCount}
            acceptedQuestionCount={acceptedQuestionCount}
            remainingQuestionCount={remainingQuestionCount}
            voiceTargetRef={setVoiceFooterTarget}
          />
        )}
      </VStack>

      <Dialog
        className="contest-network-dialog"
        ref={networkDialogRef}
        tabIndex={-1}
        isOpen={networkOverlayActive && !leaveConfirm}
        onOpenChange={() => {}}
        purpose="required"
        padding={6}
        width="calc(var(--spacing-10) * 12)"
        maxHeight="calc(100dvh - var(--spacing-8))"
        aria-labelledby="network-disconnection-title"
        aria-describedby="network-disconnection-assurance"
      >
        <VStack gap={4}>
          <Heading level={2} id="network-disconnection-title">
            Reconnecting to the exam server
          </Heading>

          <Text id="network-disconnection-assurance" role="status">
            {connectionDraftAssurance(false)}
          </Text>
          <HStack gap={3} align="center">
            <Spinner />
            <Text color="secondary">We will check your session when the connection returns.</Text>
          </HStack>
          <Text color="secondary">
            The contest timer continues to run while disconnected or away.
          </Text>
          <Text color="secondary">
            Exit Contest to connect using your computer’s network settings, then reopen AMS Access
            and resume. Returning depends on the contest’s current entry rules.
          </Text>
          <HStack gap={3} justify="end" wrap="wrap">
            <Button
              label="Check Again"
              variant="secondary"
              onClick={() => retryBeatRef.current()}
            />
            <Button label="Exit Contest" variant="secondary" onClick={requestLeave} />
          </HStack>
        </VStack>
      </Dialog>

      {leaveConfirm && (
        <AccessDialog
          open
          onClose={() => setLeaveConfirm(false)}
          title="Leave this workspace?"
          width="calc(var(--spacing-10) * 12)"
          labelId="leave-contest-title"
        >
          <VStack gap={4}>
            <Text>
              Leaving restores device controls. It does not submit your solutions or confirm that
              your attempt has finished. The contest timer does not pause.
            </Text>
            <Text color="secondary">
              {!leaveDraftSaved
                ? "The latest draft save could not be confirmed. Leaving may lose unsaved edits."
                : "Your drafts are saved on this device. Drafts are not submitted solutions."}{" "}
              Returning depends on the contest’s current entry rules.
            </Text>
            {(isSubmitting || (timeUpState === "submitting" && !finishAnswered)) && (
              <Text color="secondary">
                A server request is still pending. Leaving cannot confirm or cancel its outcome.
              </Text>
            )}
            <HStack gap={3} wrap="wrap" justify="end">
              <Button
                label="Stay here"
                variant="secondary"
                onClick={() => setLeaveConfirm(false)}
              />
              <Button
                label="Leave workspace"
                variant="primary"
                onClick={() => void redirectAfterRelease("/home", true)}
              />
            </HStack>
          </VStack>
        </AccessDialog>
      )}

      {shouldShowFaceBlock && (
        /* The same toast the kiosk banner uses when the window comes back:
           same position, same width, same Banner. A candidate who has seen
           "You left the exam window" recognises this instantly as the app
           telling them something, not asking them for a decision.

           It warns and nothing else -- no buttons, no focus trap, nothing
           dimmed, the editor still typeable underneath. It was a modal whose
           only control was Exit contest, which offered abandoning the paper
           as the remedy for looking down at a keyboard. */
        <VStack
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            top: "calc(var(--spacing-10) * 2)",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 1000,
            width: "min(calc(100% - var(--spacing-8)), calc(var(--spacing-10) * 12))",
            pointerEvents: "none",
            // An opaque surface under the Banner.
            //
            // Banner fills warning and error with a translucent colour, which
            // is fine inline on a page background and looks washed out
            // floating over an editor -- the code shows straight through the
            // red. Info happens to be solid, which is why only that one
            // looked right. This gives all three something to sit on.
            borderRadius: "var(--radius-container)",
            overflow: "hidden",
            background: "var(--color-background-card)",
            boxShadow: "var(--shadow-high)",
          }}
        >
          <Banner
            status={
              displayWarning
                ? "error"
                : framingWarning || cameraWaiverNews
                  ? "info"
                  : objectWarning || presenceStatus === "multiple_faces"
                    ? "warning"
                    : "error"
            }
            title={faceBlockTitle}
            description={faceBlockMessage}
          />
        </VStack>
      )}

      {/* The announcement and the camera-off warning are in their own slots
          beside the room (`withHelp`). */}

      {timeUpState !== "idle" && (
        <ContestOverlay
          labelId="contest-ended-title"
          critical
          alert
          dialogRef={finishReceiptDialogRef}
        >
          <Text type="supporting" color="secondary">
            Finish receipt
          </Text>
          {timeUpState === "submitting" && finishAnswered && (
            <VStack gap={4}>
              <Heading level={2} id="contest-ended-title">
                Your session is over
              </Heading>
              <HStack gap={3} align="center">
                <Spinner />
                <Text color="secondary">
                  The server has answered. AMS Access is giving your computer back to you.
                </Text>
              </HStack>
            </VStack>
          )}
          {timeUpState === "submitting" && !finishAnswered && (
            <VStack gap={4}>
              <Heading level={2} id="contest-ended-title">
                Finishing your session…
              </Heading>
              <HStack gap={3} align="center">
                <Spinner />
                <Text color="secondary">
                  Waiting for the server to acknowledge your finish request.
                </Text>
              </HStack>
              <Text color="secondary">
                You can restore device controls without waiting. Completion is not yet confirmed;
                session recovery will be kept if you leave.
              </Text>
              <Button label="Restore device controls" variant="secondary" onClick={requestLeave} />
            </VStack>
          )}
          {timeUpState === "submitted" && (
            <VStack gap={4}>
              <Heading level={2} id="contest-ended-title">
                Session finish confirmed
              </Heading>
              <Text color="secondary">
                The server acknowledged that this session is finished. Check results status for your
                scored submissions.
              </Text>
              {finalDraftNote && <Text color="secondary">{finalDraftNote}</Text>}
              {submitWarning && (
                <Banner
                  status="warning"
                  title="Latest draft save not confirmed"
                  description={submitWarning}
                />
              )}
              {!submitWarning && <ContestSponsor contestId={contestId} placement="completion" />}
            </VStack>
          )}
          {timeUpState === "closed" && (
            <VStack gap={4}>
              <Heading level={2} id="contest-ended-title">
                Your session closed with the contest
              </Heading>
              <Text color="secondary">
                The server closed your session when the contest ended, so there was nothing left to
                finish. Everything you submitted before the end is recorded and safe. Check results
                status for your scored submissions.
              </Text>
              {finalDraftNote && <Text color="secondary">{finalDraftNote}</Text>}
              {submitWarning && (
                <Banner
                  status="warning"
                  title="Latest draft save not confirmed"
                  description={submitWarning}
                />
              )}
            </VStack>
          )}
          {timeUpState === "terminated" && (
            <VStack gap={4}>
              <Heading level={2} id="contest-ended-title">
                An invigilator ended this session
              </Heading>
              <Text color="secondary">
                The server reports that an invigilator ended your session, so this finish changed
                nothing. Work you submitted before then is recorded. Ask an invigilator if you have
                questions.
              </Text>
              {finalDraftNote && <Text color="secondary">{finalDraftNote}</Text>}
              {submitWarning && (
                <Banner
                  status="warning"
                  title="Latest draft save not confirmed"
                  description={submitWarning}
                />
              )}
            </VStack>
          )}
          {timeUpState === "running" && (
            <VStack gap={4}>
              <Heading level={2} id="contest-ended-title">
                Your session was closed by the server
              </Heading>
              <Text color="secondary">
                The server closed your session when the contest ended, and the contest has since
                been extended. Everything you submitted before then counts. To keep working, go back
                to Home and enter the contest again: setup turns proctoring back on.
              </Text>
            </VStack>
          )}
          {timeUpState === "error" && (
            <VStack gap={4}>
              <Heading level={2} id="contest-ended-title">
                Could not confirm session finish
              </Heading>
              <Banner
                status="warning"
                title="Server acknowledgement missing"
                description="The connection failed or the server did not acknowledge the finish request. You can retry now. Session recovery is kept if you return home; this screen will not keep retrying after you leave."
              />
              <Text color="secondary">
                {finalDraftSaved
                  ? "Your final draft is saved on this device, but the server has not confirmed the session finish."
                  : "The latest draft could not be saved on this device. Keep this app open."}{" "}
                Ask an invigilator to check your session and submissions.
              </Text>
            </VStack>
          )}
          {timeUpState !== "submitting" && restoreStatus?.pending && (
            <VStack gap={2}>
              <Banner
                status="warning"
                title="Some device settings are still changed"
                description="Restoration is incomplete or could not be verified. Retry restoration, or return home to review recovery guidance in Settings."
              />
              <Button
                label="Retry restoration"
                variant="secondary"
                onClick={() =>
                  void runExitTeardown(timeUpState === "error" || timeUpState === "running")
                }
              />
              {restoreStatus.items.length > 0 && (
                <List>
                  {restoreStatus.items.map((item) => (
                    <ListItem
                      key={item.label + item.fix_command}
                      label={item.label}
                      description={item.fix_command}
                    />
                  ))}
                </List>
              )}
            </VStack>
          )}
          {timeUpState !== "submitting" && (
            <HStack gap={3} wrap="wrap">
              {timeUpState === "error" && (
                <Button label="Retry finish" variant="primary" onClick={handleSubmitConfirmed} />
              )}
              <Button
                label="Back to home"
                variant="secondary"
                onClick={() =>
                  router.push(restoreStatus?.pending ? "/home?restore=pending" : "/home")
                }
              />
              <Button
                label="Check results status"
                variant="secondary"
                onClick={() => router.push(`/results?contestId=${encodeURIComponent(contestId)}`)}
              />
            </HStack>
          )}
        </ContestOverlay>
      )}

      {showSupportModal && (
        <ContestOverlay labelId="support-modal-title" dialogRef={supportDialogRef} wide>
          <VStack gap={2}>
            <Heading level={2} id="support-modal-title">
              Report an incident
            </Heading>
            <Text color="secondary">
              Choose the issue you’re experiencing. Device diagnostics are included with your
              report.
            </Text>
          </VStack>
          {reportSentSuccess ? (
            <VStack gap={4}>
              <Banner
                status="success"
                title="Report sent"
                description="Your incident report has been sent. You can return to your contest."
              />
              <Button label="Back to contest" variant="primary" onClick={closeSupport} />
            </VStack>
          ) : (
            <>
              {supportReportError && (
                <Banner
                  status="error"
                  title="Report not confirmed"
                  description={supportReportError}
                  role="alert"
                />
              )}
              <RadioList
                label="Issue"
                value={supportCategory}
                onChange={setSupportCategory}
                htmlName="supportCategory"
                isDisabled={isSendingReport}
              >
                {SUPPORT_CATEGORIES.map((opt) => (
                  <RadioListItem key={opt.value} value={opt.value} label={opt.label} />
                ))}
              </RadioList>
              <TextArea
                label="What happened?"
                isOptional={supportCategory !== "other"}
                isRequired={supportCategory === "other"}
                description="Include the problem and what you were doing when the issue occurred."
                placeholder="Describe what happened…"
                value={customIssueDetail}
                onChange={setCustomIssueDetail}
                isDisabled={isSendingReport}
                hasSpellCheck={false}
                rows={3}
              />
              <HStack gap={3} wrap="wrap">
                <Button
                  label={isSendingReport ? "Sending…" : "Submit report"}
                  variant="primary"
                  onClick={handleSendSupportReport}
                  isDisabled={
                    isSendingReport || (supportCategory === "other" && !customIssueDetail.trim())
                  }
                />
                <Button
                  label="Cancel"
                  variant="secondary"
                  onClick={closeSupport}
                  isDisabled={isSendingReport}
                />
              </HStack>
            </>
          )}
          <Button label="Leave contest" variant="secondary" onClick={requestLeave} />
          {sentReports.some((report) => report.sessionId === sessionId) && (
            <VStack
              as="section"
              gap={3}
              aria-label="Recent reports"
              style={{
                borderTop: "var(--border-width) solid var(--color-border)",
                paddingTop: "var(--spacing-4)",
              }}
            >
              <Text weight="medium">Recent reports</Text>
              <Text type="supporting" color="secondary">
                Last 10 reports confirmed during this visit. This list clears when you reload or
                leave the contest. Organizer replies are not shown here.
              </Text>
              {sentReports
                .filter((report) => report.sessionId === sessionId)
                .map((report, index) => (
                  <HStack key={`${report.sentAt}-${index}`} gap={3} justify="between" wrap="wrap">
                    <Text>
                      {SUPPORT_CATEGORIES.find((category) => category.value === report.category)
                        ?.label ?? "Other issue"}
                    </Text>
                    <Text type="supporting" color="secondary">
                      Sent{" "}
                      {new Date(report.sentAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </Text>
                  </HStack>
                ))}
            </VStack>
          )}
          <VStack
            as="details"
            gap={3}
            style={{
              borderTop: "var(--border-width) solid var(--color-border)",
              paddingTop: "var(--spacing-4)",
            }}
          >
            <summary
              tabIndex={0}
              style={{ cursor: "pointer", fontWeight: "var(--font-weight-medium)" }}
            >
              Attached diagnostics
            </summary>
            <pre
              style={{
                whiteSpace: "pre-wrap",
                overflowWrap: "anywhere",
                maxHeight: "calc(var(--spacing-10) * 5)",
                overflowY: "auto",
                padding: "var(--spacing-4)",
                background: "var(--color-background-body)",
                borderRadius: "var(--radius-element)",
              }}
            >
              {JSON.stringify(supportTelemetry, null, 2)}
            </pre>
          </VStack>
        </ContestOverlay>
      )}
      <style>{CONTEST_STYLES}</style>
    </AppShell>
  );
  return withHelp(room, true);
}
