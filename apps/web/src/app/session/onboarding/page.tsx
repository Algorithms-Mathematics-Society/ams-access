"use client";

import { supportsNativeTeamPlatform } from "@/lib/team-platform";

import { entryProgressLabel } from "./entry-progress";
import { CloseAppButton } from "@/components/CloseAppButton";

import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { BatteryStatus } from "../contest/components/BatteryStatus";
import { useRouter } from "next/navigation";
import { AppShell } from "@astryxdesign/core/AppShell";
import { Button } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { Card } from "@astryxdesign/core/Card";
import { Divider } from "@astryxdesign/core/Divider";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { useMediaQuery } from "@astryxdesign/core/hooks";
import { Link } from "@astryxdesign/core/Link";
import { SetupContestContext } from "./components/SetupContestContext";
import { Spinner } from "./components/ui";

import {
  collectDeviceState,
  fetchOrganizerOverrides,
  startSecureSession,
  hasNativeBridge,
  listen,
  browserDeviceState,
  type OrganizerOverride,
} from "@ams/api-client";
import { authHeaders, participantToken } from "@/lib/candidate-auth";
import { finishedContestKey } from "@/constants/storage-keys";
import { readVoiceTeam } from "@/lib/team-voice-api";
import {
  ENTRY_TIMEOUT_MS,
  getContest,
  authGeneration,
  currentParticipantUid,
  subscribeAuthChanges,
  latestResumeRequest,
  requestResume,
  serverNow,
  startSession,
  uploadIdentityPhoto,
  type ContestIndex,
  type ProctorSession,
  type ResumeRequest,
} from "@/lib/proctor-api";
import { captureFrame, firstPhotoNumber } from "@/lib/identity-photo";
import { cameraSession, isTrackDelivering } from "@/lib/camera-session";
import {
  blockedMessage,
  decideEntry,
  ENDED_MESSAGE,
  shouldRunChecks,
  TOO_EARLY_MESSAGE,
  WINDOW_UNREAD_MESSAGE,
} from "./entry-gate";
import { isGatingRelaxed, warnGatingRelaxed } from "@/lib/gating";
import { exitToHome } from "@/lib/exit-to-home";
import { dateTimeFormatter } from "@/lib/date-time-format";
import { releaseDeviceControls } from "@/lib/release-device-controls";
import { hasPendingFullscreenWork } from "./components/stages/fullscreen-lifecycle";
import { decideNetworkLockdown } from "./network-gate";
import { contestPolicy, effectiveReadinessPolicy } from "./effective-policy";
import {
  readinessBlockKinds,
  readinessBlockMessage,
  readinessErrorText,
} from "./components/labels";
import { Stage1_Fullscreen } from "./components/stages/Stage1_Fullscreen";
import { Stage2_MonitorDetection } from "./components/stages/Stage2_MonitorDetection";
import { Stage3_KeyboardLockdown } from "./components/stages/Stage3_KeyboardLockdown";
import { Stage4_EnvironmentValidation } from "./components/stages/Stage4_EnvironmentValidation";
import { DISPLAY_NOTE_ONLY, rememberAllowances } from "@/lib/contest-allowances";
import { jitteredDelayMs } from "@/lib/retry-jitter";
import { Stage5_RestrictedApps } from "./components/stages/Stage5_RestrictedApps";
import { Stage7_CameraInit } from "./components/stages/Stage7_CameraInit";
import { Stage8_FaceCalibration } from "./components/stages/Stage8_FaceCalibration";
import { Stage9_PresenceVerification } from "./components/stages/Stage9_PresenceVerification";
import { Stage10_AudioVerification } from "./components/stages/Stage10_AudioVerification";
import { Stage11_NetworkValidation } from "./components/stages/Stage11_NetworkValidation";
import { Stage12_IntegrityConfirmation } from "./components/stages/Stage12_IntegrityConfirmation";
import {
  createEntryAttemptController,
  EntryCancelledError,
  EntryTimeoutError,
  entryMediaFacts,
  refreshEntryValue,
} from "./entry-attempt";
import {
  RESUME_SETUP_KEY,
  readResumeSetup,
  canReuseFaceScan,
  type ResumeSetup,
} from "./resume-setup";
import {
  setupAttemptId,
  clearSetupAttempt,
  createSetupAuthorization,
  authorizeSetupEntry,
  assertSetupAuthorization,
  type SetupAccess,
} from "./setup-authorization";
import { markSetupHandoff, clearSetupHandoff } from "./setup-handoff";
import { createLeftoverLock, scanWasRefused } from "./leftover-lock";
import { noteStart } from "../contest/start-slot";
import { watchClockAfterSleep } from "@/lib/server-clock-wake";
import {
  setupGateFooter,
  setupGateTitle,
  setupRefusal,
  TOO_EARLY_SPENT,
  tooEarlyRetryDelay,
} from "./setup-gate";
import { approvalMessage } from "@/app/home/components/approval-feedback";
import { createStageAdvanceController } from "./components/stage-advance";
import {
  buildFaceReviewEvent,
  createFaceReviewRequest,
  type FaceReviewContext,
} from "./face-review";
import { ProgressBar } from "./components/ProgressBar";
import { entryBlock, waitsForStart } from "./components/progress-state";
import { ThemeToggle } from "@/components/ThemeToggle";
import { AccessLogo } from "@/components/AccessLogo";

import {
  API_URL,
  FINAL_STAGE,
  REVIEW_STAGE,
  STAGES,
  delay,
  getNetworkLockdownAllowlistHost,
  getNetworkProbeHost,
  getOrCreateDeviceId,
  rememberActiveSession,
  getVerificationOpenMs,
  invoke,
  invokeStrict,
  normalizeVerificationWindowMinutes,
  tauriWindow,
  verificationWindowLabel,
  withTimeout,
  type ContestWindowMeta,
  type MonitorInfo,
  type Stage,
  type StageStatus,
} from "./support";

// Astryx Kbd uses modifier glyphs; this shortcut intentionally spells out its keys.
function SetupExitShortcut() {
  return (
    <HStack
      as="span"
      className="setup-exit-shortcut"
      gap={1}
      align="center"
      role="img"
      aria-label="Control + Shift + Q"
      style={{ flexShrink: 0 }}
    >
      {["Ctrl", "Shift", "Q"].map((key) => (
        <kbd
          key={key}
          aria-hidden="true"
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            minWidth: "var(--spacing-5)",
            minHeight: "var(--spacing-5)",
            paddingInline: "var(--spacing-1)",
            borderRadius: "var(--radius-element)",
            border: "var(--border-width) solid var(--color-border)",
            background: "var(--color-background-muted)",
            color: "var(--color-text-secondary)",
            fontFamily: "var(--font-family-body)",
            fontSize: "var(--font-size-xs)",
            fontWeight: "var(--font-weight-medium)",
            lineHeight: 1,
          }}
        >
          {key}
        </kbd>
      ))}
    </HStack>
  );
}

// Tauri global typing for the direct window.__TAURI__ uses in this file.
declare const window: Window & {
  __TAURI__?: {
    core: { invoke: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T> };
    window: {
      availableMonitors: () => Promise<MonitorInfo[]>;
      getCurrentWindow: () => {
        setFullscreen: (v: boolean) => Promise<void>;
        isFullscreen: () => Promise<boolean>;
        setAlwaysOnTop: (v: boolean) => Promise<void>;
        setDecorations: (v: boolean) => Promise<void>;
        setResizable: (v: boolean) => Promise<void>;
      };
    };
  };
};

// ─── Main orchestrator ────────────────────────────────────────────────────────

// Only the end of a practice run shows it.
const DryRunSummary = lazy(() =>
  import("./components/DryRunSummary").then((module) => ({ default: module.DryRunSummary }))
);
// Only a blocked entry shows it.
const EntryRestore = lazy(() =>
  import("./components/EntryRestore").then((module) => ({ default: module.EntryRestore }))
);

const giveBackLeftoverLock = createLeftoverLock({
  isEngaged: async () => (await invoke<boolean>("is_lockdown_engaged")) === true,
  release: releaseDeviceControls,
});

export default function OnboardingPage() {
  const router = useRouter();
  // No update may start while setup is open. Setup never waits for this.
  useEffect(() => {
    let left = false;
    const entered = import("@/lib/setup-open")
      .then((m) => (left ? null : m.enterSetup(window.__TAURI__)))
      .catch(() => null);
    return () => {
      left = true;
      void entered.then((leave) => leave?.());
    };
  }, []);
  const contestId =
    typeof window !== "undefined"
      ? (new URLSearchParams(window.location.search).get("contestId") ?? "")
      : "";
  // Pre-flight dry-run ("practice run"): runs the full readiness gauntlet but
  // never creates a session or enters a contest, and tears down all lockdown at
  // the end. Lets candidates rehearse exam-day setup days early.
  const dryRun =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("mode") === "dry-run"
      : false;
  const [dryRunComplete, setDryRunComplete] = useState(false);
  const [dryRunNetwork, setDryRunNetwork] = useState<"skipped" | "ok" | "failed">("skipped");
  const [currentStage, setCurrentStage] = useState(0);
  const [results, setResults] = useState<Record<number, StageStatus>>({});
  const [warningDetails, setWarningDetails] = useState<Record<number, string>>({});
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const [cameraUnavailable, setCameraUnavailable] = useState(false);
  const cameraAttemptedRef = useRef(false);
  const [contextRetry, setContextRetry] = useState(0);
  const [contextError, setContextError] = useState<string | null>(null);
  const [entryRetryAvailable, setEntryRetryAvailable] = useState(false);
  const entryAttemptsRef = useRef(createEntryAttemptController());
  const setupLeavingRef = useRef(false);
  const [setupLeaving, setSetupLeaving] = useState(false);
  useEffect(() => {
    entryAttemptsRef.current.activate();
    return () => {
      entryAttemptsRef.current.cancel();
      // A prepared session owns native controls while waiting, but has not
      // handed them to the room. Unexpected navigation must release them too.
      if (preparedEntryRef.current && !preparedEntryRef.current.entered) {
        preparedEntryRef.current = null;
        try {
          cameraSession.release();
        } finally {
          void releaseDeviceControls().catch(() => {});
        }
      }
    };
  }, []);
  const warningRecordsRef = useRef(
    new Map<number, { detail: string; record: ReturnType<typeof createFaceReviewRequest> }>()
  );
  const [transitioning, setTransitioning] = useState(false);
  const [entryProgress, setEntryProgress] = useState("Checking contest eligibility");
  const [policyBlock, setPolicyBlock] = useState<string | null>(null);
  // [message, kinds]: the blocking check kinds travel with their message.
  const [blockReport, setBlockReport] = useState<[string, string[]]>();
  const [faceReviewSaveFailed, setFaceReviewSaveFailed] = useState(false);
  // The server's own view of the window, including `phase`. The entry gate is
  // derived from this rather than from local clock arithmetic.
  const [contestIndex, setContestIndex] = useState<ContestIndex | null>(null);
  // Derived from every fresh index, not just the first: a start postponed after
  // the page loaded left the countdown at zero, and entry re-ran ~70 times a second.
  const startAt = contestIndex?.starts_at;
  const endAt = contestIndex?.ends_at ?? null;
  const windowMinutes = contestIndex?.verification_window_minutes ?? null;
  const contestWindow = useMemo<ContestWindowMeta | null>(
    () => (startAt ? { startAt, endAt, verificationWindowMinutes: windowMinutes } : null),
    [startAt, endAt, windowMinutes]
  );
  const [waitMs, setWaitMs] = useState<number>(0);
  const [readyForStart, setReadyForStart] = useState(false);
  const preparedEntryRef = useRef<{ contestId: string; entered: boolean } | null>(null);
  const preparedSessionIdRef = useRef<string | null>(null);
  const resumeSetupRef = useRef<ResumeSetup | null>(null);
  const resumeStartedAtRef = useRef<string | null>(null);
  const passedFaceRef = useRef<{ cameraId: string; passedAt: number } | null>(null);
  const [reusedFaceScan, setReusedFaceScan] = useState(false);

  type SetupGate =
    | SetupAccess<ProctorSession, ResumeRequest>
    | { kind: "checking" }
    | { kind: "unavailable"; message: string; reason?: "too_early" };
  const [setupGate, setSetupGate] = useState<SetupGate>({ kind: "checking" });
  const setupGateRef = useRef<SetupGate>(setupGate);
  setupGateRef.current = setupGate;
  const setupAttemptRef = useRef<string | null>(null);
  const authorizationRef = useRef(
    createSetupAuthorization<SetupAccess<ProctorSession, ResumeRequest>>()
  );
  const authorizationEpochRef = useRef(0);
  const approvalRequestPendingRef = useRef(false);
  const [approvalRequestBusy, setApprovalRequestBusy] = useState(false);
  const authorizedContextRef = useRef<{ contestId: string; auth: number } | null>(null);
  const setupAccessReady =
    dryRun ||
    (setupGate.kind === "ready" &&
      authorizedContextRef.current?.contestId === contestId &&
      authorizedContextRef.current.auth === authGeneration());

  const authorizeSetup = useCallback(
    async (isCancelled: () => boolean = () => false) => {
      if (setupLeavingRef.current) return;
      if (dryRun) return;
      const epoch = authorizationEpochRef.current;
      const auth = authGeneration();
      setSetupGate({ kind: "checking" });
      // A lock that this page has not put on is left over from the one before it. Its
      // own entry needs an open gate, and whoever calls this meanwhile has a closed one;
      // the second condition keeps that from being the only protection.
      if (!preparedEntryRef.current && !entryAttemptsRef.current.underWay()) {
        const givenBack = await giveBackLeftoverLock();
        if (
          isCancelled() ||
          setupLeavingRef.current ||
          epoch !== authorizationEpochRef.current ||
          auth !== authGeneration()
        )
          return;
        if (!givenBack) {
          router.push("/home?restore=pending");
          return;
        }
      }
      try {
        const access = await authorizationRef.current.run(async () => {
          if (!contestId) throw new Error("Choose a contest from Home before starting setup.");
          const attemptId = setupAttemptId(sessionStorage, contestId, () => crypto.randomUUID());
          setupAttemptRef.current = attemptId;
          return authorizeSetupEntry(
            { contestId, attemptId },
            {
              start: () =>
                startSession({
                  contestUid: contestId,
                  entryAttemptId: attemptId,
                  deviceFingerprint: getOrCreateDeviceId(),
                  osName: navigator.platform,
                }),
              latest: latestResumeRequest,
            }
          );
        }, `${contestId}:${auth}`);
        if (
          isCancelled() ||
          setupLeavingRef.current ||
          epoch !== authorizationEpochRef.current ||
          auth !== authGeneration()
        )
          return;
        if (access.kind === "ready") {
          rememberActiveSession({
            id: access.session.uid,
            contest_id: contestId,
            status: access.session.status,
            updated_at: new Date().toISOString(),
          });
          const participant = currentParticipantUid();
          if (participant) {
            try {
              localStorage.removeItem(finishedContestKey(participant, contestId));
            } catch {
              // The receipt is only used by Home and does not authorize setup.
            }
          }
        } else {
          // The server never consumes a grant for the attempt an ended session
          // already holds, so the entry after approval must present a new one.
          try {
            clearSetupAttempt(sessionStorage);
          } catch {
            // Retired in memory even when the stored copy cannot be removed.
          }
          // Recovery metadata is presentation only. The next POST still authorizes setup.
          try {
            localStorage.setItem(
              "ams_active_session",
              JSON.stringify({
                id: access.sessionId,
                contest_id: contestId,
                resume_request_id: access.request?.uid,
                resume_request_status: access.request?.status,
                resume_request_requested_at: access.request?.created_at,
                resume_request_review_note: access.request?.review_note,
              })
            );
          } catch {
            // A full device: the request for approval must still be possible.
          }
        }
        authorizedContextRef.current = { contestId, auth };
        setSetupGate(access);
      } catch (error) {
        if (
          !isCancelled() &&
          !setupLeavingRef.current &&
          epoch === authorizationEpochRef.current &&
          auth === authGeneration()
        )
          setSetupGate({ kind: "unavailable", ...setupRefusal(error, readinessErrorText(error)) });
      }
    },
    [contestId, dryRun, router]
  );

  useEffect(() => {
    let cancelled = false;
    void authorizeSetup(() => cancelled);
    return () => {
      cancelled = true;
      authorizationEpochRef.current++;
    };
  }, [authorizeSetup]);

  useEffect(
    () =>
      subscribeAuthChanges(() => {
        authorizationEpochRef.current++;
        authorizationRef.current.invalidate();
        authorizedContextRef.current = null;
        setupGateRef.current = {
          kind: "unavailable",
          message: "Your sign-in changed. Return Home before starting setup again.",
        };
        setSetupGate(setupGateRef.current);
        entryAttemptsRef.current.cancel();
        resumeSetupRef.current = null;
        try {
          cameraSession.release();
        } catch {
          // Restore device controls independently of camera cleanup.
        }
        void releaseDeviceControls().catch(() => {});
      }),
    []
  );

  async function requestSetupApproval() {
    const gate = setupGateRef.current;
    if (gate.kind !== "approval" || approvalRequestPendingRef.current || setupLeavingRef.current)
      return;
    approvalRequestPendingRef.current = true;
    const epoch = authorizationEpochRef.current;
    const auth = authGeneration();
    setApprovalRequestBusy(true);
    try {
      const request = await requestResume(gate.sessionId, {
        deviceFingerprint: getOrCreateDeviceId(),
        reason: "The participant is requesting approval before re-entry setup.",
      });
      if (
        setupLeavingRef.current ||
        setupGateRef.current !== gate ||
        epoch !== authorizationEpochRef.current ||
        auth !== authGeneration()
      )
        return;
      setSetupGate({ ...gate, request });
      // An accepted request must remain accepted even if optional recovery storage fails.
      try {
        localStorage.setItem(
          "ams_active_session",
          JSON.stringify({
            id: gate.sessionId,
            contest_id: contestId,
            resume_request_id: request.uid,
            resume_request_status: request.status,
            resume_request_requested_at: request.created_at,
            resume_request_review_note: request.review_note,
          })
        );
      } catch {
        /* Home will re-read the authoritative status. */
      }
    } catch {
      if (
        !setupLeavingRef.current &&
        setupGateRef.current === gate &&
        epoch === authorizationEpochRef.current &&
        auth === authGeneration()
      )
        setSetupGate({
          kind: "unavailable",
          message:
            "Delivery could not be confirmed. Check approval status before sending another request.",
        });
    } finally {
      approvalRequestPendingRef.current = false;
      setApprovalRequestBusy(false);
    }
  }

  async function refreshSetupApproval() {
    const gate = setupGateRef.current;
    if (gate.kind !== "approval" || approvalRequestPendingRef.current || setupLeavingRef.current)
      return;
    approvalRequestPendingRef.current = true;
    const epoch = authorizationEpochRef.current;
    const auth = authGeneration();
    setApprovalRequestBusy(true);
    try {
      const request = await latestResumeRequest(gate.sessionId);
      if (
        setupLeavingRef.current ||
        setupGateRef.current !== gate ||
        epoch !== authorizationEpochRef.current ||
        auth !== authGeneration()
      )
        return;
      setSetupGate({ ...gate, request });
    } catch {
      if (
        !setupLeavingRef.current &&
        epoch === authorizationEpochRef.current &&
        auth === authGeneration()
      )
        setSetupGate({
          kind: "unavailable",
          message:
            "Could not check approval. Device setup remains stopped. Retry entry authorization or return Home for help.",
        });
    } finally {
      approvalRequestPendingRef.current = false;
      setApprovalRequestBusy(false);
    }
  }

  useEffect(() => {
    if (
      dryRun ||
      !contestId ||
      !setupAccessReady ||
      setupGate.kind !== "ready" ||
      !hasNativeBridge()
    )
      return;
    try {
      const saved = readResumeSetup(localStorage.getItem(RESUME_SETUP_KEY), {
        sessionId: setupGate.session.uid,
        contestId,
        deviceId: getOrCreateDeviceId(),
      });
      if (!saved) return;
      resumeSetupRef.current = saved;
      resumeStartedAtRef.current = setupGate.session.started_at;
      setCurrentStage((stage) => (stage === 0 ? 1 : stage));
    } catch {
      // Optional recovery falls back to complete setup after authorization.
    }
  }, [contestId, dryRun, setupGate, setupAccessReady]);
  const [isTestAccount, setIsTestAccount] = useState(false);
  // Authoritative device platform ("windows" | "macos" | "linux"), resolved
  // once via the Tauri `get_platform` command. Drives the Windows-only entry
  // enforcement (external display / remote-desktop / camera), every new block
  // is gated on this being "windows", so macOS/Linux behavior is unchanged.
  const [platform, setPlatform] = useState<string | null>(null);
  // Organizer overrides for this device, fetched early so the Windows display
  // hard-block (Stage 3) can be relaxed for a pre-approved candidate. They are
  // also re-fetched and applied to the policy in finalizeSecureStart. Null
  // until the server has answered.
  const [overrides, setOverrides] = useState<OrganizerOverride[] | null>(null);
  const cameraStreamRef = useRef<MediaStream | null>(null);
  // Keep review pending until it is acknowledged by the session-bound native spool.
  const faceReviewRef = useRef(createFaceReviewRequest());
  const faceReviewContextRef = useRef<FaceReviewContext | undefined>(undefined);
  // Render a stable shell during hydration; query-dependent copy is client-only.
  // This does not change the contest query, gates, checks or native effects.
  const [presentationReady, setPresentationReady] = useState(false);
  useEffect(() => setPresentationReady(true), []);
  const wideLayout = useMediaQuery("(min-width: 960px)");

  // Keep ref in sync with state so the unmount cleanup below sees the latest stream.
  useEffect(() => {
    cameraStreamRef.current = cameraStream;
  }, [cameraStream]);

  // Resolve the authoritative device platform once. Outside the Tauri shell
  // (dev / browser preview) this stays null, so no Windows-only block engages.
  useEffect(() => {
    if (!setupAccessReady) return;
    let cancelled = false;
    withTimeout(invokeStrict<{ os: string }>("get_platform"), 5000, "Platform check timed out")
      .then((p) => {
        if (cancelled) return;
        if (typeof p?.os === "string") setPlatform(p.os);
        else if (hasNativeBridge())
          setContextError("Could not identify this device platform. Retry the policy check.");
      })
      .catch(() => {
        if (!cancelled)
          setContextError("Could not identify this device platform. Retry the policy check.");
      });
    return () => {
      cancelled = true;
    };
  }, [contextRetry, setupAccessReady]);

  // Fetch organizer overrides early so the Windows display hard-block can be
  // relaxed for a pre-approved candidate before they reach Stage 3. Asked until
  // there is an answer; enforcement stays at baseline meanwhile.
  useEffect(() => {
    if (!contestId || !setupAccessReady) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async (tries: number) => {
      const list = await fetchOrganizerOverrides(
        API_URL,
        contestId,
        getOrCreateDeviceId(),
        participantToken() ?? ""
      );
      if (cancelled) return;
      // A check that waited for staff may have had an answer since.
      if (list) return setOverrides((known) => known ?? list);
      timer = setTimeout(
        () => void ask(tries + 1),
        jitteredDelayMs(tries, {
          baseMs: 4_000,
          // A route that refuses everybody must not be asked by all of them at once.
          capMs: 120_000,
          floorMs: 2_000,
          random: Math.random,
        })
      );
    };
    void ask(0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [contestId, setupAccessReady]);

  useEffect(() => {
    if (setupAccessReady && isTestAccount && currentStage === 0 && !dryRunComplete) {
      setCurrentStage(FINAL_STAGE);
      setReadyForStart(true);
      setPolicyBlock(null);
    }
  }, [currentStage, dryRunComplete, isTestAccount, setupAccessReady]);

  const permitted = (...checks: OrganizerOverride["check_kind"][]) =>
    overrides?.some((o) => checks.includes(o.check_kind) && o.expires_at_ms > serverNow()) ?? false;
  const externalDisplayOverride = permitted("external_display");
  const cameraOverride = permitted("camera");
  const programsOverride = permitted("restricted_apps", "remote_server");
  const effectivePolicy = useMemo(
    () =>
      effectiveReadinessPolicy({
        dryRun,
        nativeAvailable: hasNativeBridge(),
        platform,
        hasContest: Boolean(contestIndex),
        lockdown: contestIndex?.lockdown ?? null,
        overrides: overrides ?? [],
        nowMs: serverNow(),
      }),
    [dryRun, platform, contestIndex, overrides]
  );
  const handleCameraReady = useCallback((stream: MediaStream | null) => {
    cameraAttemptedRef.current = true;
    cameraStreamRef.current = stream;
    setCameraStream(stream);
    setCameraUnavailable(stream === null);
  }, []);

  useEffect(() => {
    // Stage 7 owns initial preview verification. Later stages must follow a
    // recovered/reselected shared track instead of retaining an ended handle.
    if (currentStage < 8) return;
    return cameraSession.subscribe((status) => {
      if (!cameraAttemptedRef.current) return;
      if (status !== "live") {
        handleCameraReady(null);
        return;
      }
      const stream = cameraSession.current();
      const track = stream?.getVideoTracks()[0];
      if (track && track !== cameraStreamRef.current?.getVideoTracks()[0]) {
        handleCameraReady(stream);
      }
    });
  }, [currentStage, handleCameraReady]);

  useEffect(() => {
    // A fast-path that skips every onboarding gate, for working on the stages
    // themselves without sitting through them. It is keyed on a
    // candidate-controllable localStorage value, so it MUST also require the
    // build-time relax flag, otherwise setting the key in devtools would
    // bypass proctoring in a shipping build. Flag off ⇒ no fast path.
    //
    // Keyed on its own dev flag rather than on a "tester@" email: sign-in is
    // by printed slip now and no email is stored at all, so the old check
    // could never fire and was dead code that read as live.
    if (!isGatingRelaxed()) {
      setIsTestAccount(false);
      return;
    }
    const enabled = localStorage.getItem("ams_dev_skip_onboarding") === "1";
    if (enabled) warnGatingRelaxed("onboarding fast-path active (ams_dev_skip_onboarding)");
    setIsTestAccount(enabled);
  }, []);

  useEffect(() => {
    if (!isTestAccount || !setupAccessReady) return;
    setCurrentStage(FINAL_STAGE);
    setReadyForStart(true);
    setPolicyBlock(null);
    setTransitioning(false);
  }, [isTestAccount, setupAccessReady]);

  // The camera is deliberately NOT released here. This effect used to stop
  // every track on unmount, and the unmount that matters is the one caused by
  // `router.push` into the contest, so the flow closed the camera device and
  // the contest room immediately reopened it. Two opens across a navigation
  // the candidate never asked for, on the hardware least willing to be
  // reopened quickly. `cameraSession` owns the stream now and outlives this
  // page; the release points are the emergency exit, a completed dry run, and
  // the end of the exam.

  useEffect(() => {
    if (!contestId) return;
    let cancelled = false;
    // `/participant/contests/{uid}`, authenticated, and it returns the
    // server's own `phase` and `server_time` alongside the window. The old
    // call went to `/contests/{id}`, a staff route, unauthenticated: it 403s
    // for a participant, so `contestWindow` stayed null and every client-side
    // time gate silently disabled itself.
    withTimeout(
      getContest(contestId, { includeReference: false }),
      10000,
      "Contest policy request timed out"
    )
      .then((index) => {
        if (cancelled) return;
        setContestIndex(index);
      })
      .catch(() => {
        if (!cancelled)
          setContextError("Could not load the contest policy. Retry the policy check.");
      });
    return () => {
      cancelled = true;
    };
  }, [contestId, contextRetry]);

  useEffect(() => {
    if (!contestWindow) return;
    const tick = () => {
      const startMs = new Date(contestWindow.startAt).getTime();
      const now = serverNow();
      setWaitMs(Math.max(0, startMs - now));
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [contestWindow]);

  // The pre-start wait is silent, and serverNow() falls behind across a sleep,
  // so the workspace would open late by the length of the sleep. Re-anchor as
  // the contest room does on wake.
  useEffect(() => {
    if (!readyForStart || !contestId) return;
    return watchClockAfterSleep(
      () => getContest(contestId, { includeReference: false }),
      (handler) => listen("lockdown-event", handler)
    );
  }, [readyForStart, contestId]);

  /**
   * Whether the server will let this candidate in, right now.
   *
   * Was 100 lines juggling `eligibility_status` and `session_window_state`
   * from `GET /contests/{id}/session-window`, a staff route, called
   * unauthenticated, which 403s for a participant. On 403 it returned
   * `state: "UNKNOWN"`, which fell through to a local fallback that returned
   * `{ ok: true }` whenever the window was also unknown. So the gate the
   * entire entry flow depended on silently evaporated.
   *
   * `/participant/contests/{uid}` returns the server's own `phase`, which is
   * the answer, so the whole thing is one call and one decision.
   */
  async function evaluateEntryGateFromServer(isCurrent: () => boolean) {
    if (!contestId) return { ok: false, reason: "Missing contest id.", state: "UNKNOWN" };
    if (isTestAccount) return { ok: true, reason: null as string | null, state: "LIVE" };
    try {
      const index = await getContest(contestId, { includeReference: false });
      if (isCurrent()) setContestIndex(index);
      const decision = decideEntry(index, serverNow());
      return {
        ok: shouldRunChecks(decision),
        reason: blockedMessage(decision),
        state: decision.kind.toUpperCase(),
        index,
      };
    } catch {
      // Fail closed. Not knowing whether the contest is open is not a reason
      // to open it.
      return { ok: false, reason: WINDOW_UNREAD_MESSAGE, state: "UNKNOWN" };
    }
  }

  function formatCountdown(ms: number) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }

  const finalizeSecureStart = useCallback(async () => {
    if (
      setupLeavingRef.current ||
      (!dryRun && (!setupAccessReady || setupGateRef.current.kind !== "ready"))
    )
      return;
    // Session creation, readiness delivery and native protection setup already
    // completed while waiting. T=0 does not repeat those writes or scans.
    const prepared = preparedEntryRef.current;
    if (prepared?.contestId === contestId) {
      if (prepared.entered) return;
      if (contestWindow && !isTestAccount) {
        if (new Date(contestWindow.startAt).getTime() > serverNow()) return;
        if (contestWindow.endAt && new Date(contestWindow.endAt).getTime() <= serverNow()) {
          setPolicyBlock(ENDED_MESSAGE);
          setReadyForStart(false);
          return;
        }
      }
      try {
        markSetupHandoff(sessionStorage, {
          contestId,
          sessionId: preparedSessionIdRef.current!,
          entryAttemptId: setupAttemptRef.current!,
        });
      } catch {
        setPolicyBlock(
          "Could not save completed setup on this device. Retry contest entry, or Exit setup to restore device settings."
        );
        setEntryRetryAvailable(true);
        setReadyForStart(false);
        return;
      }
      prepared.entered = true;
      setReadyForStart(false);
      setPolicyBlock(null);
      router.push(`/session/contest?contestId=${contestId}`);
      return;
    }
    const attempts = entryAttemptsRef.current;
    const attempt = attempts.begin();
    if (attempt === null) return;
    const wait = <T,>(key: string, start: () => Promise<T>, ms = 15000) => {
      if (attempts.current(attempt)) setEntryProgress(entryProgressLabel(key));
      return attempts.run(attempt, key, start, ms, `${key} timed out. Retry contest entry.`);
    };
    let windowMeta = contestWindow;
    setPolicyBlock(null);
    setFaceReviewSaveFailed(false);
    setEntryRetryAvailable(false);
    setTransitioning(true);
    try {
      // ── Dry-run rehearsal ────────────────────────────────────────────────────
      // Exercise the network lockdown (so install/permission friction surfaces),
      // then release ALL lockdown. Never create a session or enter a contest.
      if (dryRun) {
        const tauriBridge = window.__TAURI__;
        if (tauriBridge) {
          try {
            await attempts.recoverResource(attempt, "practice network lockdown");
            const ok = await attempts.runResource(
              attempt,
              "practice network lockdown",
              () =>
                tauriBridge.core.invoke<boolean>("enable_network_lockdown", {
                  allowedDomains: [getNetworkLockdownAllowlistHost()],
                }),
              15000,
              () => tauriBridge.core.invoke<void>("disable_network_lockdown")
            );
            setDryRunNetwork(ok ? "ok" : "failed");
          } catch (error) {
            if (error instanceof EntryCancelledError || !attempts.current(attempt)) throw error;
            setDryRunNetwork("failed");
          }
          // Always release, a rehearsal must never leave the machine locked down.
          await tauriBridge.core.invoke("disable_network_lockdown").catch(() => {});
        }

        const win = await tauriWindow();
        if (win) {
          await win.setFullscreen(false).catch(() => {});
          await win.setSimpleFullscreen(false).catch(() => {});
          await win.setAlwaysOnTop(false).catch(() => {});
          await win.setDecorations(true).catch(() => {});
        }
        await window.__TAURI__?.core.invoke("unlock_desktop").catch(() => {});
        await window.__TAURI__?.core.invoke("disable_keyboard_intercept").catch(() => {});
        // A dry run ends here rather than entering a contest, so the camera has
        // nothing left to serve.
        cameraSession.release();
        cameraStreamRef.current = null;
        setCameraStream(null);

        setReadyForStart(false);
        setTransitioning(false);
        setDryRunComplete(true);
        return;
      }

      // One authenticated call. `evaluateEntryGateFromServer` also refreshes
      // `contestIndex`, so the window and the decision cannot disagree, the
      // previous code fetched them separately and then reconciled two answers
      // with a `state === "UNKNOWN"` fallback that opened the gate whenever
      // both were unknown.
      const gate = await wait(
        "contest eligibility check",
        () => evaluateEntryGateFromServer(() => attempts.current(attempt)),
        // Longer than the request it wraps. A deadline that fires first throws
        // away an answer that is on its way and refuses the retry meanwhile.
        ENTRY_TIMEOUT_MS + 5000
      );
      const freshIndex = "index" in gate ? gate.index : contestIndex;
      if (freshIndex)
        windowMeta = {
          startAt: freshIndex.starts_at,
          endAt: freshIndex.ends_at,
          verificationWindowMinutes: freshIndex.verification_window_minutes,
        };

      if (!gate.ok && !isTestAccount) {
        setCurrentStage(REVIEW_STAGE);
        setTransitioning(false);
        setReadyForStart(false);
        setPolicyBlock(gate.reason);
        setEntryRetryAvailable(true);
        return;
      }

      // A timed-out start may still acquire native controls. Its rollback must
      // settle before another setup probe or entry can share the desktop.
      await attempts.recoverResource(attempt, "secure session start");
      await attempts.recoverResource(attempt, "native device scan");
      // The page before this one may have ended while the lock was still coming on.
      if (
        !(await attempts.run(
          attempt,
          "leftover protection release",
          giveBackLeftoverLock,
          60000,
          "The computer is still being given back. Wait a moment, then retry."
        ))
      )
        throw new Error(
          "Protections of an earlier entry are still on. Select Restore system settings, then retry contest entry."
        );
      let devices: MediaDeviceInfo[] | null = null;
      try {
        if (navigator.mediaDevices?.enumerateDevices) {
          devices = await wait(
            "media device listing",
            () => navigator.mediaDevices.enumerateDevices(),
            4000
          );
        }
      } catch (error) {
        if (error instanceof EntryCancelledError || error instanceof EntryTimeoutError) throw error;
        // Permission/API failure means unprobed, not an empty successful list.
        devices = null;
      }
      const nativeAvailable = hasNativeBridge();
      const mediaFacts = entryMediaFacts({
        cameraDelivering:
          cameraStreamRef.current?.getVideoTracks().some(isTrackDelivering) ?? false,
        cameraAttempted: cameraAttemptedRef.current,
        devices,
      });
      setEntryProgress("Verifying current device capabilities");
      let scanRefused = false;
      const deviceState = !nativeAvailable
        ? browserDeviceState({ ...mediaFacts, platform: platform ?? null })
        : await attempts.runResource(
            attempt,
            "native device scan",
            () =>
              collectDeviceState({
                networkHost: isGatingRelaxed() ? undefined : getNetworkProbeHost(),
                apiUrl: API_URL,
                ...mediaFacts,
                activateKeyboard: true,
              }).catch((error) => {
                scanRefused = scanWasRefused(error);
                throw error;
              }),
            // 20 s scan, 34 s keyboard check and 9 s network check at most.
            65000,
            async () => {
              if (!scanRefused) await invokeStrict("disable_keyboard_intercept");
            }
          );
      if (isGatingRelaxed()) {
        // TEST-ONLY (build-time flag): present a healthy network + installed helper
        // so the readiness gate treats network as fine. Default builds use the real
        // probe results collected above (and the core-rs network/clock-skew gate).
        warnGatingRelaxed("launch device-state network forced healthy");
        deviceState.network = {
          reachable: true,
          latency_ms: 1,
          jitter_ms: 0,
          quality: "excellent",
        };
        deviceState.network_helper_ready = true;
      }

      // The candidate's identity for this contest is the OTP login_email
      // (the generated_username) stored at sign-in. Never fall back to a shared
      // placeholder: that collapses every candidate onto one session. If it is
      // missing, the sign-in did not complete, abort the launch and send them back.
      // Lowercased to match the server, which stores and compares candidate_email
      // case-insensitively, keeps the client value byte-identical to the stored row.
      if (!preparedSessionIdRef.current) {
        const body = await wait(
          "session creation",
          () =>
            // `startSession` sends the client version and throws the server's
            // own sentence ("not registered for this contest"), where the
            // generic fetch said "HTTP 403". It also does not retry: a create
            // that times out may have landed, and the next entry attempt resumes it.
            startSession({
              contestUid: contestId,
              entryAttemptId: setupAttemptRef.current!,
              deviceFingerprint: getOrCreateDeviceId(),
              osName: navigator.platform,
            }),
          // Outlasts the request, as the eligibility check does.
          ENTRY_TIMEOUT_MS + 5000
        );
        assertSetupAuthorization(
          body,
          contestId,
          setupAttemptRef.current!,
          setupGateRef.current.kind === "ready" ? setupGateRef.current.session.uid : undefined
        );
        if (body?.uid) {
          rememberActiveSession({
            id: body.uid,
            contest_id: contestId,
            updated_at: new Date().toISOString(),
          });
          // SEC-3/SEC-4: arm the proctoring event uploader as soon as the
          // session exists, so onboarding-phase events, including a failed
          // network lockdown below, stream to the server promptly instead of
          // waiting for the contest screen to mount.
          // Review requests use the bounded, acknowledged path below. Do not
          // wait on an earlier unbounded configuration call before reaching it.
          preparedSessionIdRef.current = body.uid;
        } else {
          throw new Error("Session creation did not return a session. Please try again.");
        }
      }

      if (nativeAvailable && !faceReviewRef.current.isRequested()) {
        // Bind the native spool before any lockdown failure can be recorded.
        // Setup remains advisory, but waiting for its bounded result prevents
        // a fast failure below from becoming an unbound, upload-ineligible event.
        await attempts.runAdvisory(
          attempt,
          "event recorder setup",
          () =>
            invokeStrict("configure_event_stream", {
              apiUrl: API_URL,
              sessionId: preparedSessionIdRef.current,
              token: participantToken(),
              deviceId: getOrCreateDeviceId(),
            }),
          5000,
          "event recorder setup timed out"
        );
      }

      if (faceReviewRef.current.isRequested() && nativeAvailable) {
        // Do not use the forgiving invoke wrapper here: a lost write must stay
        // pending and be visible at the existing final-review retry surface.
        const bridge = window.__TAURI__;
        const token = participantToken();
        if (!bridge || !token) {
          setFaceReviewSaveFailed(true);
          throw new Error("Your review request is not saved yet. Sign in again and retry setup.");
        }
        try {
          await wait(
            "review recording",
            () =>
              faceReviewRef.current.persist(preparedSessionIdRef.current!, async () => {
                await bridge.core.invoke("configure_event_stream", {
                  apiUrl: API_URL,
                  sessionId: preparedSessionIdRef.current,
                  token,
                  deviceId: getOrCreateDeviceId(),
                });
                await bridge.core.invoke(
                  "log_proctoring_event",
                  buildFaceReviewEvent(false, faceReviewContextRef.current)
                );
              }),
            5000
          );
          setFaceReviewSaveFailed(false);
        } catch (error) {
          if (error instanceof EntryCancelledError) throw error;
          setFaceReviewSaveFailed(true);
          throw new Error(
            "Your invigilator review request has not been saved yet. Please retry before entering the contest."
          );
        }
      }

      if (nativeAvailable && warningRecordsRef.current.size) {
        for (const [stage, warning] of warningRecordsRef.current) {
          await wait(
            `stage ${stage} warning recording`,
            () =>
              warning.record.persist(preparedSessionIdRef.current!, async () => {
                await window.__TAURI__!.core.invoke("configure_event_stream", {
                  apiUrl: API_URL,
                  sessionId: preparedSessionIdRef.current,
                  token: participantToken(),
                  deviceId: getOrCreateDeviceId(),
                });
                await window.__TAURI__!.core.invoke("log_proctoring_event", {
                  kind: "onboarding_policy_warning",
                  detail: warning.detail,
                  payload: {
                    stage,
                    check_kind: stage === 2 ? "external_display" : "camera",
                    outcome: "warning",
                    verified: false,
                  },
                });
              }),
            5000
          );
        }
      }

      // Platform-aware strict policy. Prefer the platform reported by
      // collect_device_state (authoritative at start time); fall back to the
      // get_platform value resolved at mount. On Windows this makes camera /
      // external_display / remote_server required+block so the Rust-side
      // merge_requirements keeps the Windows enforcement; off-Windows they stay
      // advisory and behavior is unchanged.
      //
      // Resolved before the network gate below, which needs the same value.
      // `get_platform` reports only the coarse `os` ("windows"), and the gate's
      // whole decision turns on the native label, windows_no_firewall vs
      // windows_no_admin, which only collect_device_state carries.
      const devicePlatform = deviceState.platform ?? platform ?? undefined;

      // SEC-3: egress lockdown is the core anti-cheat control, so a build that
      // was meant to raise a firewall and did not get one enters anyway, with a
      // durable server-visible violation so the proctor can see the session ran
      // with open internet and weigh it against the rest of the signal.
      //
      // Nobody is stopped here. A privilege the candidate can decline cannot
      // carry a gate: it would fail open for anyone who says no and fall shut on
      // an ordinary unelevated machine that did nothing wrong. What survives is
      // whether a firewall was expected, which decides whether the open egress
      // is worth reporting. decideNetworkLockdown owns that; see network-gate.ts.
      // Outside the desktop shell (dev / browser preview) there is nothing to
      // lock, so this is skipped.
      const tauriBridge = window.__TAURI__;
      setEntryProgress("Checking network protection");
      if (tauriBridge) {
        let engaged = false;
        let lockdownError: string | null = null;
        try {
          // Bound the call: a hung/half-installed helper must not freeze the
          // final stage. The advisory deadline records a timeout while the native operation retains
          // ownership until it actually settles.
          const lockdown = await attempts.runAdvisory(
            attempt,
            "network lockdown",
            () =>
              tauriBridge.core.invoke<boolean>("enable_network_lockdown", {
                allowedDomains: [getNetworkLockdownAllowlistHost()],
              }),
            8000,
            "network lockdown timed out after 8s (helper unresponsive?)",
            async () => {
              // Failed, and the candidate still goes in: macOS and Linux go on trying.
              await tauriBridge.core.invoke("disable_network_lockdown", {
                keepTrying: attempts.current(attempt),
              });
            },
            (devicePlatform ?? "").toLowerCase() !== "linux"
          );
          if (lockdown.status === "completed") engaged = lockdown.value;
          else
            lockdownError =
              lockdown.error instanceof Error ? lockdown.error.message : String(lockdown.error);
          // No answer in time, so the record will say that the network is open.
          // These two go on by themselves and record when the protection holds;
          // Windows would remove it.
          if (
            lockdown.status === "timed_out" &&
            ["macos", "linux"].includes((devicePlatform ?? "").toLowerCase())
          )
            void tauriBridge.core
              .invoke("disable_network_lockdown", { keepTrying: true })
              .catch(() => {});
        } catch (err) {
          if (err instanceof EntryCancelledError) throw err;
          lockdownError = err instanceof Error ? err.message : String(err);
        }

        const gate = decideNetworkLockdown({
          platform: devicePlatform ?? null,
          engaged,
          error: lockdownError,
          relaxed: isGatingRelaxed(),
        });

        // Recorded before the block check, not after: the blocked case is the
        // one an invigilator actually needs to read. One record (C-05).
        await attempts.runAdvisory(
          attempt,
          "network event recording",
          () =>
            invoke("log_proctoring_event", {
              kind: gate.eventKind,
              detail: gate.detail,
              payload: {
                allowed_domains: [getNetworkLockdownAllowlistHost()],
                platform: devicePlatform ?? null,
                ...(gate.violation && { severity: "warning" }),
              },
            }),
          5000,
          "network event recording timed out"
        );

        // No block. Egress lockdown needs privilege the shell does not hold and
        // the candidate can decline, so gating on it would fail open for anyone
        // unwilling and fall shut on an ordinary machine. The violation above is
        // the control; this is just the local trace of it.
        // The server-side violation above is the control. This is only the local
        // trace, and it must not claim TEST MODE: on a shipping build this path
        // is reached by an ordinary candidate who declined an admin prompt.
        if (gate.violation && isGatingRelaxed()) {
          warnGatingRelaxed(
            `network lockdown NOT engaged at launch (${gate.detail}); entering contest with OPEN internet`
          );
        }
      }

      const deviceId = getOrCreateDeviceId();
      // Re-fetch overrides at the gate so a freshly issued waiver is honored.
      // No answer retains the overrides already loaded for this device, so a
      // transient final refresh cannot discard an organizer waiver.
      const liveOverrides = await refreshEntryValue(overrides, () =>
        attempts.runAdvisory(
          attempt,
          "organizer overrides",
          () => fetchOrganizerOverrides(API_URL, contestId, deviceId, participantToken() ?? ""),
          12000,
          "organizer overrides timed out"
        )
      );
      if (liveOverrides !== overrides) setOverrides(liveOverrides);
      // The contest's own lockdown choices (whether an extra display or a
      // remote-access tool blocks entry) go on first, so an organizer's
      // waiver below still wins over them.
      setEntryProgress("Applying contest protection requirements");
      const lockdownConfig = freshIndex?.lockdown ?? null;
      const policy = contestPolicy(
        devicePlatform,
        lockdownConfig,
        liveOverrides ?? [],
        serverNow()
      );
      // The exam page must not hold against anybody what staff permitted here.
      const liveGrants =
        liveOverrides?.filter((grant) => grant.expires_at_ms > serverNow()) ?? null;
      rememberAllowances(
        localStorage,
        contestId,
        (liveGrants ?? [])
          .map((grant): string => grant.check_kind)
          .concat(lockdownConfig?.display_policy === "log_only" ? [DISPLAY_NOTE_ONLY] : []),
        liveGrants
      );

      // Locks the desktop, arms the keyboard intercept and applies egress
      // rules, all native, none of which exist in a browser. Skipped there
      // rather than throwing: the session is already an unproctored dev one,
      // which the readiness modal states outright before letting anyone in.
      if (nativeAvailable)
        await attempts.runResource(
          attempt,
          "secure session start",
          () =>
            startSecureSession({
              contestId,
              deviceId,
              policy,
              deviceState,
              lockdownConfig,
              // Entry-gate attestation: the evaluated readiness report is
              // delivered to the backend so the server has a durable record of
              // what this device claimed, including when the gate blocked, which
              // is the report an invigilator actually needs. Best-effort: the
              // client, not the server, decides whether to proceed.
              apiUrl: API_URL,
              token: participantToken(),
            }),
          45000,
          async () => {
            await invokeStrict("unlock_desktop");
          }
        );

      // This is the complete native lifecycle marker. start_secure_session
      // already applies advisory/override keyboard policy; false here means
      // the lifecycle itself did not engage, not an unsupported keyboard probe.
      if (tauriBridge) {
        const lockEngaged = await wait(
          "desktop protection verification",
          () => tauriBridge.core.invoke<boolean>("is_lockdown_engaged"),
          5000
        );
        if (!lockEngaged) {
          await attempts.runAdvisory(
            attempt,
            "lockdown failure event",
            () =>
              invoke("log_proctoring_event", {
                kind: "lockdown_failed",
                detail: "Desktop protections did not engage after secure session start.",
              }),
            5000,
            "lockdown failure event recording timed out"
          );
          throw new Error(
            "Desktop protections did not engage. Retry setup; if this continues, restore system settings and ask your invigilator for help."
          );
        }
      }

      if (passedFaceRef.current && preparedSessionIdRef.current) {
        try {
          localStorage.setItem(
            RESUME_SETUP_KEY,
            JSON.stringify({
              ...passedFaceRef.current,
              sessionId: preparedSessionIdRef.current,
              contestId,
              deviceId: getOrCreateDeviceId(),
            } satisfies ResumeSetup)
          );
        } catch {
          // Recovery is optional; storage failure must not prevent entry.
        }
      }
      // Keep ownership while waiting; Exit setup performs normal restoration.
      // The room still reads the authenticated server window before exposing
      // questions, so a postponement/revocation cannot expose an early paper.
      preparedEntryRef.current = { contestId, entered: false };
      attempts.commit(attempt);
      // Only a fully secured Windows/macOS/Linux desktop team entry may reach the precontest room.
      // A failed team lookup retains the existing setup wait, never grants entry.
      let teamRoom = false;
      let solo = false;
      // Not AbortSignal.timeout: macOS 12 WebKit can predate it. A late abort is harmless.
      if (supportsNativeTeamPlatform(nativeAvailable, devicePlatform) && !dryRun) {
        const membership = await attempts.runAdvisory(
          attempt,
          "team lobby availability",
          () => {
            const deadline = new AbortController();
            setTimeout(() => deadline.abort(), 8_000);
            return readVoiceTeam(API_URL, contestId, authHeaders(), deadline.signal);
          },
          9000,
          "team lobby availability timed out"
        );
        // `unchanged` is a 304, and this client only sends an ETag once it
        // has already read a team, so it means "you have one" just as much as
        // `team` does. Counting it as no team parked people on the countdown:
        // teams are published hours ahead, so the lobby is perfectly still in
        // the one window this runs in, and on 5 December 272 of 288 pre-start
        // reads were 304s and 93 of 96 candidates never reached selection.
        teamRoom =
          membership.status === "completed" &&
          (membership.value.kind === "team" ||
            membership.value.kind === "unpublished" ||
            membership.value.kind === "unchanged");
        solo = membership.status === "completed" && membership.value.kind === "solo";
      }
      noteStart(contestId, windowMeta?.startAt, solo);
      if (
        windowMeta &&
        !isTestAccount &&
        new Date(windowMeta.startAt).getTime() > serverNow() &&
        !teamRoom
      ) {
        setCurrentStage(FINAL_STAGE);
        setReadyForStart(true);
        setPolicyBlock(null);
        return;
      }
      setEntryProgress("Opening the contest workspace");
      setReadyForStart(false);
      markSetupHandoff(sessionStorage, {
        contestId,
        sessionId: preparedSessionIdRef.current!,
        entryAttemptId: setupAttemptRef.current!,
      });
      preparedEntryRef.current.entered = true;
      router.push(`/session/contest?contestId=${contestId}`);
    } catch (error) {
      if (error instanceof EntryCancelledError || !attempts.current(attempt)) return;
      setEntryRetryAvailable(true);
      const rawMsg = readinessErrorText(error);
      if (windowMeta && !isTestAccount) {
        const remaining = new Date(windowMeta.startAt).getTime() - serverNow();
        if (remaining > 0 && rawMsg.toLowerCase().includes("not accepting sessions")) {
          setCurrentStage(FINAL_STAGE);
          setTransitioning(false);
          setReadyForStart(true);
          setPolicyBlock(null);
          return;
        }
      }
      // start_secure_session throws the JSON-encoded readiness report when the
      // decision is Blocked. Translate it into a candidate-facing message so the
      // Windows-only external_display / remote_server blocks surface their
      // detail strings instead of a raw JSON blob.
      const msg = readinessBlockMessage(rawMsg) ?? rawMsg;
      setBlockReport([msg, readinessBlockKinds(rawMsg)]);
      setCurrentStage(REVIEW_STAGE);
      setTransitioning(false);
      setReadyForStart(false);
      setPolicyBlock(msg);
    } finally {
      if (attempts.current(attempt)) setTransitioning(false);
      attempts.finish(attempt);
    }
  }, [
    contestId,
    router,
    contestWindow,
    readyForStart,
    dryRun,
    platform,
    overrides,
    isTestAccount,
    contestIndex,
    setupAccessReady,
  ]);

  useEffect(() => {
    if (!contestWindow) return;
    if (currentStage !== FINAL_STAGE) return;
    // The clock, not `waitMs`: that is a tick behind a freshly postponed start.
    if (readyForStart && new Date(contestWindow.startAt).getTime() <= serverNow()) {
      void finalizeSecureStart();
    }
  }, [contestWindow, currentStage, waitMs, contestId, readyForStart, finalizeSecureStart]);

  // Keep completion callbacks stable throughout a visit. Presentation changes
  // must not restart child checks, and old checks must not advance a later visit.
  const finalizeSecureStartRef = useRef(finalizeSecureStart);
  useLayoutEffect(() => {
    finalizeSecureStartRef.current = finalizeSecureStart;
  }, [finalizeSecureStart]);
  const stageRun = useMemo(() => ({ stage: currentStage }), [currentStage]);
  const advanceControllerRef = useRef<ReturnType<typeof createStageAdvanceController> | null>(null);
  if (!advanceControllerRef.current) {
    advanceControllerRef.current = createStageAdvanceController({
      finalStage: FINAL_STAGE,
      onBegin: (stage, status) => {
        setTransitioning(true);
        setResults((r) => ({ ...r, [stage]: status }));
        if (stage === 7) {
          const cameraId = cameraStreamRef.current?.getVideoTracks()[0]?.getSettings().deviceId;
          passedFaceRef.current =
            status === "pass" && cameraId ? { cameraId, passedAt: Date.now() } : null;
        }
        if (status !== "warn")
          setWarningDetails((previous) => {
            const next = { ...previous };
            delete next[stage];
            return next;
          });
      },
      onAdvance: (nextStage) => {
        const saved = resumeSetupRef.current;
        const cameraId = cameraStreamRef.current?.getVideoTracks()[0]?.getSettings().deviceId ?? "";
        if (
          nextStage === 7 &&
          saved &&
          canReuseFaceScan(saved, cameraId) &&
          cameraStreamRef.current?.getVideoTracks().some(isTrackDelivering)
        ) {
          passedFaceRef.current = { cameraId, passedAt: saved.passedAt };
          setResults((r) => ({ ...r, 7: "pass" }));
          setReusedFaceScan(true);
          nextStage = 8;
        }
        setCurrentStage(nextStage);
        setTransitioning(false);
      },
      onFinalize: () => {
        void finalizeSecureStartRef.current();
      },
    });
  }
  const advanceController = advanceControllerRef.current;
  useLayoutEffect(() => {
    if (setupLeavingRef.current) return;
    advanceController.activate(stageRun);
    // A policy jump or retry may supersede the pending animation timer.
    // Its cleanup cancels advancement, so reset that presentation state here.
    setTransitioning(false);
    return () => advanceController.deactivate(stageRun);
  }, [advanceController, stageRun]);

  const advance = useCallback(
    (status: StageStatus = "pass") => {
      advanceController.advance(stageRun, status);
    },
    [advanceController, stageRun]
  );
  const advancePass = useCallback(() => advance("pass"), [advance]);
  const advanceWarn = useCallback(
    (detail?: string) => {
      if (!advanceController.advance(stageRun, "warn")) return;
      if (detail && (stageRun.stage === 2 || stageRun.stage === 6)) {
        const record = createFaceReviewRequest();
        record.request();
        warningRecordsRef.current.set(stageRun.stage, { detail, record });
      }
      // Every warning replaces the last one's detail, so an earlier harmless
      // explanation cannot stand in for a later real failure.
      setWarningDetails(({ [stageRun.stage]: _, ...rest }) =>
        detail ? { ...rest, [stageRun.stage]: detail } : rest
      );
    },
    [advanceController, stageRun]
  );
  // Advance and record the request under the same stage-visit guard. Pre-session
  // native events are unbound and not uploaded, so enqueue only after binding.
  const handleFaceFallback = useCallback(
    (context?: FaceReviewContext) => {
      if (!advanceController.advance(stageRun, "warn")) return;
      faceReviewContextRef.current = context;
      faceReviewRef.current.request();
      setWarningDetails((previous) => ({
        ...previous,
        [stageRun.stage]: dryRun
          ? "Face capture was not verified. A real contest would request an invigilator review."
          : "Face capture was not verified. Invigilator review requested; it will be queued when your session starts.",
      }));
    },
    [advanceController, stageRun, dryRun]
  );

  const saveResumeReferencePhoto = useCallback(async (video: HTMLVideoElement | null) => {
    const saved = resumeSetupRef.current;
    const track = cameraStreamRef.current?.getVideoTracks()[0];
    if (
      !saved ||
      !track ||
      !track.enabled ||
      !isTrackDelivering(track) ||
      !video ||
      video.readyState < 2 ||
      video.videoWidth === 0 ||
      video.videoHeight === 0 ||
      !canReuseFaceScan(saved, track.getSettings().deviceId ?? "")
    )
      return false;
    const frame = captureFrame(video);
    if (!frame) return false;
    const result = await withTimeout(
      invokeStrict<{ face_verified: boolean }>("save_face_image", {
        imageData: `data:image/jpeg;base64,${frame}`,
        index: 0,
        dryRun: false,
      }),
      5000,
      "Reference photo save timed out"
    );
    if (!result?.face_verified) return false;
    // A number of its own: the server keeps the photos from before the restart.
    const number = firstPhotoNumber(resumeStartedAtRef.current, serverNow());
    return uploadIdentityPhoto(saved.sessionId, "entry", frame, number);
  }, []);

  const retryFullFaceScan = useCallback(() => {
    resumeSetupRef.current = null;
    passedFaceRef.current = null;
    setReusedFaceScan(false);
    try {
      localStorage.removeItem(RESUME_SETUP_KEY);
    } catch {
      // The in-memory checkpoint is already invalidated for this setup.
    }
    setResults((previous) => {
      const next = { ...previous };
      delete next[7];
      delete next[8];
      return next;
    });
    setCurrentStage(7);
  }, []);

  const leaveSetup = useCallback(async (nav: { push: (href: string) => void }) => {
    entryAttemptsRef.current.cancel();
    cameraSession.release();
    cameraStreamRef.current = null;
    setCameraStream(null);

    await exitToHome(nav);
  }, []);

  const exitInProgressRef = useRef(false);
  const [exitingSetup, setExitingSetup] = useState(false);
  const [exitError, setExitError] = useState<string | null>(null);
  // Release setup before restarting to apply a changed macOS permission.
  const quitAndReopen = useCallback(async () => {
    if (exitInProgressRef.current) return;
    exitInProgressRef.current = true;
    setupLeavingRef.current = true;
    setSetupLeaving(true);
    advanceController.deactivate(stageRun);
    setExitingSetup(true);
    setExitError(null);
    try {
      let destination = "/home?restore=pending";
      await leaveSetup({ push: (href) => (destination = href) });
      if (destination !== "/home") {
        router.push(destination);
        return;
      }
      await invokeStrict("relaunch_app");
      router.push(destination);
    } catch {
      setExitError(
        "AMS Access could not safely reopen. Use Exit setup or Close app, then open AMS Access again."
      );
    } finally {
      exitInProgressRef.current = false;
      setExitingSetup(false);
    }
  }, [leaveSetup, router, advanceController, stageRun]);
  const emergencyExit = useCallback(async () => {
    if (exitInProgressRef.current) return;
    exitInProgressRef.current = true;
    setupLeavingRef.current = true;
    let attemptCleared = true;
    try {
      clearSetupHandoff(sessionStorage);
      clearSetupAttempt(sessionStorage);
    } catch {
      attemptCleared = false;
    }
    setSetupLeaving(true);
    advanceController.deactivate(stageRun);
    setExitingSetup(true);
    setExitError(null);
    const acquisitionWasPending =
      entryAttemptsRef.current.hasPendingWork() || hasPendingFullscreenWork();
    entryAttemptsRef.current.cancel();
    try {
      let mediaReleased = true;
      try {
        cameraSession.release();
      } catch {
        mediaReleased = false;
      }
      cameraStreamRef.current = null;
      setCameraStream(null);
      const result = await releaseDeviceControls();
      if (
        !attemptCleared ||
        acquisitionWasPending ||
        !mediaReleased ||
        entryAttemptsRef.current.hasPendingWork() ||
        hasPendingFullscreenWork()
      ) {
        setExitError(
          !attemptCleared
            ? "Setup has stopped and device restoration was attempted, but the entry attempt could not be cleared. Retry Exit setup before rejoining."
            : "Setup has stopped, but an earlier device operation is still running or its restoration is unverified. Retry Exit setup to check again, or use Close app for normal shutdown."
        );
        return;
      }
      router.push(
        result.outcome === "confirmed" || result.outcome === "browser"
          ? "/home"
          : "/home?restore=pending"
      );
    } catch {
      setExitError(
        "Device restoration could not be verified. Retry Exit setup or use the app's normal Quit control."
      );
    } finally {
      exitInProgressRef.current = false;
      setExitingSetup(false);
    }
  }, [router, advanceController, stageRun]);

  useEffect(() => {
    function handleEmergencyKey(e: KeyboardEvent) {
      if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === "q") {
        e.preventDefault();
        void emergencyExit();
      }
    }

    window.addEventListener("keydown", handleEmergencyKey, true);
    return () => window.removeEventListener("keydown", handleEmergencyKey, true);
  }, [emergencyExit]);

  // One decision, from the server's own `phase`. This replaced
  // `isTooEarly`/`isAfterStart`/`isEnded`, three local clock comparisons
  // against a window fetched from a route that 403s, and `isAfterStart` in
  // particular was true for the whole contest, hiding every stage from anyone
  // who arrived after the start, **including every approved resume**.
  const entry = contestIndex ? decideEntry(contestIndex, serverNow()) : ({ kind: "open" } as const);
  const isTooEarly = isTestAccount ? false : entry.kind === "too_early";
  const isEnded = isTestAccount ? false : entry.kind === "ended";
  const verifyOpensInMs = entry.kind === "too_early" ? entry.opensInMs : 0;
  // The phase is the server's, so while too early it has to be asked again:
  // otherwise the countdown sits at 00:00:00 and the promised automatic entry
  // never comes. Re-asked when check-in should open (with jitter, so a hall
  // does not ask in the same second) and every 30 s besides.
  const opensInRef = useRef(verifyOpensInMs);
  opensInRef.current = verifyOpensInMs;
  const [tooEarlyPoll, setTooEarlyPoll] = useState(0);
  useEffect(() => {
    if (!isTooEarly || !contestId) return;
    let cancelled = false;
    const opensIn = opensInRef.current;
    const delayMs = (opensIn > 0 ? Math.min(opensIn, 30_000) : 5_000) + Math.random() * 5_000;
    const id = setTimeout(() => {
      getContest(contestId, { includeReference: false })
        .then((index) => {
          if (!cancelled) setContestIndex(index);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setTooEarlyPoll((n) => n + 1);
        });
    }, delayMs);
    return () => {
      cancelled = true;
      clearTimeout(id);
    };
  }, [isTooEarly, contestId, tooEarlyPoll]);
  // A gate refused as too early keeps the stages' promise of automatic entry:
  // once the poll above sees check-in open (or got no contest answer), ask the
  // server again after 5, 15, 30 s (setup-gate.ts), then leave it to Retry.
  const tooEarlyGate = setupGate.kind === "unavailable" && setupGate.reason === "too_early";
  const tooEarlyTriesRef = useRef(0);
  // A countdown, or a new contest answer, starts a fresh budget.
  useEffect(() => {
    tooEarlyTriesRef.current = 0;
  }, [isTooEarly, contestIndex]);
  useEffect(() => {
    const delay = tooEarlyGate && !isTooEarly ? tooEarlyRetryDelay(tooEarlyTriesRef.current) : null;
    if (delay === null) return;
    const id = setTimeout(() => {
      tooEarlyTriesRef.current++;
      void authorizeSetup();
    }, delay);
    return () => clearTimeout(id);
  }, [tooEarlyGate, isTooEarly, authorizeSetup]);
  const canRunChecks = setupAccessReady && (isTestAccount || shouldRunChecks(entry));
  // An entry refused as too early leaves its block up; once the poll above sees
  // check-in open, retry it, or the promised automatic entry needs a click.
  useEffect(() => {
    if (canRunChecks && !transitioning && policyBlock === TOO_EARLY_MESSAGE) {
      void finalizeSecureStart();
    }
  }, [canRunChecks, transitioning, policyBlock, finalizeSecureStart]);
  const entryBlockedMessage = isTestAccount ? null : blockedMessage(entry);
  const reviewOnScreen = canRunChecks && currentStage === REVIEW_STAGE && !dryRunComplete;
  const block = entryBlock({ policyBlock, entryBlockedMessage, reviewOnScreen });
  const waiting = waitsForStart({
    ready: currentStage === FINAL_STAGE && readyForStart,
    practice: dryRun,
    blocked: block.by !== null,
    waitMs,
    results,
    checks: REVIEW_STAGE - 1,
  });
  // The review card shows it beside the reason, where the candidate is looking (D-06).
  const retryEntry = entryRetryAvailable ? (
    <Button
      label={faceReviewSaveFailed ? "Retry saving review request" : "Retry contest entry"}
      variant="secondary"
      isDisabled={transitioning}
      onClick={() => void finalizeSecureStart()}
    />
  ) : undefined;

  // Frame budget: 1120px page, 248px progress rail, 40px gutter and a
  // flexible check panel. Below 960px, progress becomes a compact top region.
  return (
    <AppShell height="fill" variant="section" contentPadding={0} style={{ height: "100dvh" }}>
      <VStack
        data-onboarding-page
        gap={8}
        style={{
          width: "100%",
          maxWidth: "calc(var(--spacing-10) * 28)",
          // Let AppShell's scrollable main region own page scrolling. A nested
          // viewport-height scroller here traps wheel/touch input and can clip
          // setup content in short windows.
          minHeight: "100%",
          minWidth: 0,
          marginInline: "auto",
          padding: "clamp(var(--spacing-4), 4vw, var(--spacing-10))",
          fontFamily: "var(--font-sans)",
          color: "var(--color-text-primary)",
        }}
      >
        <HStack as="header" justify="between" align="center" gap={4} wrap="wrap">
          <HStack gap={3} align="center">
            <AccessLogo />
            <Text type="supporting" color="secondary">
              Device setup
            </Text>
          </HStack>
          <HStack gap={3} align="center" wrap="wrap">
            {/* Setup runs for several minutes on a machine that is about to
                be locked down for two hours. Knowing the charge now, while
                there is still time to find a cable, is worth more than
                knowing it mid-paper. */}
            <BatteryStatus />
            <ThemeToggle />
            {wideLayout && <SetupExitShortcut />}
            <Button
              type="button"
              variant="secondary"
              label={exitingSetup ? "Restoring controls…" : "Exit setup"}
              isDisabled={exitingSetup}
              onClick={() => void emergencyExit()}
              aria-label="Exit setup. Shortcut: Control Shift Q."
              aria-keyshortcuts="Control+Shift+Q"
              tooltip="Shortcut: Ctrl + Shift + Q"
            />
          </HStack>
        </HStack>
        {(exitError || exitingSetup) && (
          <Text type="supporting" role="status">
            {exitError ?? "Leaving setup and restoring device controls…"}
          </Text>
        )}
        <Divider />

        {setupLeaving ? (
          <VStack gap={4}>
            <Text>
              Setup has stopped. Returning requires the usual entry checks. No attempt completion
              was requested.
            </Text>
            <CloseAppButton />
          </VStack>
        ) : !presentationReady ? (
          <VStack gap={4} align="center" style={{ paddingBlock: "var(--spacing-10)" }}>
            <Spinner />
            <Text color="secondary">Preparing your setup…</Text>
          </VStack>
        ) : (
          <>
            <SetupContestContext
              contest={contestIndex}
              dryRun={dryRun}
              hasContest={Boolean(contestId)}
              sponsorPlacement={
                !dryRun && !policyBlock && !entryBlockedMessage
                  ? currentStage === 0
                    ? "introduction"
                    : currentStage === FINAL_STAGE && readyForStart && waitMs > 0
                      ? "waiting"
                      : undefined
                  : undefined
              }
            />
            {!setupAccessReady && (
              <VStack gap={4} aria-live="polite" data-setup-authorization={setupGate.kind}>
                <Banner
                  status={setupGate.kind === "unavailable" ? "error" : "info"}
                  title={setupGateTitle(setupGate)}
                  description={
                    setupGate.kind === "checking"
                      ? "Please keep this app open while the server verifies this entry attempt."
                      : setupGate.kind === "unavailable"
                        ? `${tooEarlyGate && isTooEarly && verifyOpensInMs > 0 ? `Opens in ${formatCountdown(verifyOpensInMs)}. ` : ""}${
                            tooEarlyGate && tooEarlyRetryDelay(tooEarlyTriesRef.current) === null
                              ? TOO_EARLY_SPENT
                              : setupGate.message
                          }`
                        : setupGate.kind === "approval"
                          ? setupGate.request
                            ? approvalMessage(
                                setupGate.request.status,
                                setupGate.request.review_note,
                                "setup"
                              )
                            : "Ask for organizer approval before running the device checks."
                          : ""
                  }
                />
                <HStack gap={3} wrap="wrap">
                  {setupGate.kind === "approval" &&
                    !["pending", "approved"].includes(setupGate.request?.status ?? "") && (
                      <Button
                        label="Request re-entry approval"
                        onClick={() => void requestSetupApproval()}
                        isLoading={approvalRequestBusy}
                        isDisabled={approvalRequestBusy}
                      />
                    )}
                  {setupGate.kind !== "checking" && (
                    <Button
                      label={
                        setupGate.kind === "approval" && setupGate.request?.status === "approved"
                          ? "Continue to setup"
                          : setupGate.kind === "unavailable"
                            ? "Retry entry authorization"
                            : "Check approval status"
                      }
                      onClick={() =>
                        void (setupGate.kind === "approval" &&
                        setupGate.request?.status !== "approved"
                          ? refreshSetupApproval()
                          : authorizeSetup())
                      }
                      isDisabled={approvalRequestBusy}
                    />
                  )}
                  <Button
                    label="Back to contests"
                    onClick={() => void emergencyExit()}
                    isDisabled={exitingSetup}
                  />
                </HStack>
                <Text color="secondary">{setupGateFooter(setupGate.kind)}</Text>
              </VStack>
            )}
            {setupAccessReady && block.shownIn === "banner" && (
              <Banner
                status="error"
                title="Setup needs your attention"
                role="alert"
                endContent={block.retryInBanner ? retryEntry : undefined}
                description={
                  <Text style={{ whiteSpace: "pre-line", overflowWrap: "anywhere" }}>
                    {policyBlock}
                  </Text>
                }
              />
            )}
            {setupAccessReady && currentStage === 0 && !dryRunComplete && (
              <HStack
                gap={10}
                align="start"
                wrap="wrap"
                style={{ paddingBlock: "clamp(var(--spacing-4), 5vh, var(--spacing-10))" }}
              >
                <VStack gap={5} style={{ flex: "1 1 calc(var(--spacing-10) * 9)", minWidth: 0 }}>
                  <Text type="supporting" color="secondary">
                    {dryRun ? "PRACTICE SETUP" : "PRE-CONTEST SETUP"}
                  </Text>
                  <Heading
                    level={1}
                    style={{
                      fontSize: "clamp(var(--font-size-3xl), 3.5vw, var(--font-size-5xl))",
                      lineHeight: "var(--text-display-2-leading)",
                      maxWidth: "16ch",
                    }}
                  >
                    {dryRun ? "Get familiar with your setup." : "A few checks. Then you’re ready."}
                  </Heading>
                  <Text
                    type="large"
                    color="secondary"
                    style={{ maxWidth: "40ch", fontWeight: "var(--font-weight-normal)" }}
                  >
                    {dryRun
                      ? "Rehearse your exam-day setup. Nothing is submitted, and you won’t enter a contest."
                      : "We’ll guide you through your device and camera checks before you enter the contest."}
                  </Text>
                  <Text color="secondary">
                    Allow a few minutes. Some steps may need your permission.
                  </Text>
                  <Link href="/privacy">Read the privacy policy before setup</Link>
                  <Text type="supporting" color="secondary" style={{ maxWidth: "48ch" }}>
                    Keep this app open during setup. If you need to leave, use Exit setup so the app
                    can restore your device settings.
                  </Text>
                </VStack>
                <VStack gap={6} style={{ flex: "1 1 calc(var(--spacing-10) * 10)", minWidth: 0 }}>
                  <VStack
                    gap={0}
                    as="ol"
                    aria-label="What setup checks"
                    style={{ listStyle: "none", margin: 0, padding: 0 }}
                  >
                    {[
                      ["Your workspace", "Fullscreen, connected displays and keyboard setup."],
                      ["Your device", "Restricted apps and device compatibility."],
                      ["Your camera", "Camera access, face scan and presence check."],
                      ["Audio & connection", "Microphone access and connection checks."],
                    ].map(([title, detail], index) => (
                      <HStack
                        as="li"
                        key={title}
                        gap={4}
                        align="start"
                        style={{
                          paddingBlock: "var(--spacing-5)",
                          borderBottom: "var(--border-width) solid var(--color-border)",
                        }}
                      >
                        <Text
                          type="supporting"
                          color="secondary"
                          style={{
                            paddingTop: "var(--spacing-1)",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          0{index + 1}
                        </Text>
                        <VStack gap={1} style={{ minWidth: 0 }}>
                          <Text weight="semibold">{title}</Text>
                          <Text color="secondary">{detail}</Text>
                        </VStack>
                      </HStack>
                    ))}
                  </VStack>
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    label="Begin setup"
                    onClick={() => {
                      if (setupAccessReady) setCurrentStage(1);
                    }}
                    style={{
                      width: "100%",
                      minHeight: "calc(var(--spacing-10) + var(--spacing-1))",
                    }}
                  />
                  <Text type="supporting" color="secondary">
                    {dryRun
                      ? "A practice run helps you find issues before exam day."
                      : "Your contest’s requirements determine whether you can continue."}
                  </Text>
                </VStack>
              </HStack>
            )}

            {dryRunComplete && (
              <VStack
                style={{
                  width: "100%",
                  maxWidth: "calc(var(--spacing-10) * 20)",
                  marginInline: "auto",
                }}
              >
                <Suspense fallback={<Spinner />}>
                  <DryRunSummary
                    results={results}
                    warningDetails={warningDetails}
                    networkOutcome={dryRunNetwork}
                    onDone={() => router.push("/home")}
                  />
                </Suspense>
              </VStack>
            )}

            {setupAccessReady && currentStage > 0 && !dryRunComplete && (
              <HStack
                gap={10}
                align="stretch"
                style={{
                  flexDirection: wideLayout ? "row" : "column",
                  // Stacked progress and checks need their natural height;
                  // squeezing both into a short column clips the card.
                  flex: wideLayout ? 1 : "0 0 auto",
                  minHeight: 0,
                  paddingBottom: "var(--spacing-4)",
                }}
              >
                <VStack
                  as="aside"
                  style={{
                    width: wideLayout ? "calc(var(--spacing-8) * 8)" : "100%",
                    flexShrink: 0,
                    // Thirteen steps on a short window scroll on their own
                    // rather than stretching the page.
                    maxHeight: "100%",
                    overflowY: "auto",
                  }}
                >
                  <ProgressBar
                    current={currentStage}
                    results={results}
                    compact={!wideLayout}
                    blocked={block.by}
                    waiting={waiting}
                  />
                </VStack>
                <VStack gap={5} style={{ flex: 1, width: "100%", minWidth: 0, minHeight: 0 }}>
                  <Heading level={1} style={{ fontSize: "var(--font-size-xl)" }}>
                    {dryRun ? "Practice setup" : "Pre-contest setup"}
                  </Heading>
                  <Card
                    padding={0}
                    style={{
                      width: "100%",
                      minWidth: 0,
                      minHeight: 0,
                      flex: 1,
                      display: "flex",
                      border: 0,
                      borderRadius: "var(--radius-container)",
                      background: "var(--color-background-card)",
                    }}
                  >
                    <VStack
                      gap={5}
                      data-onboarding-stage={currentStage}
                      style={{
                        padding: "clamp(var(--spacing-4), 3vw, var(--spacing-8))",
                        minWidth: 0,
                        width: "100%",
                        // The card is the only thing that scrolls. A long
                        // check list moves inside it while the frame, the
                        // progress rail and the stage's own action stay where
                        // the candidate last saw them.
                        minHeight: 0,
                        overflowY: "auto",
                        opacity: transitioning ? 0.5 : 1,
                      }}
                    >
                      {isTooEarly && (
                        <Banner
                          status="warning"
                          title="Verification not open yet"
                          description={
                            <VStack gap={2}>
                              <Text>Opens in {formatCountdown(verifyOpensInMs)}</Text>
                              <Text>
                                You can start setup only in the configured verification window
                                before contest start.
                              </Text>
                            </VStack>
                          }
                        />
                      )}
                      {isEnded && (
                        <Banner
                          status="error"
                          title="Contest has ended"
                          description="Return home to review your contests."
                          endContent={
                            <Button
                              label="Back to contests"
                              variant="secondary"
                              clickAction={emergencyExit}
                            />
                          }
                        />
                      )}
                      {canRunChecks && (
                        <>
                          {currentStage === FINAL_STAGE && dryRun && (
                            <VStack gap={4} role="status">
                              <Heading level={2}>Finishing your practice setup.</Heading>
                              <Text color="secondary">
                                Keep this window open while the app finishes its checks and restores
                                your device settings.
                              </Text>
                              <HStack gap={3} align="center">
                                <Spinner />
                                <Text type="supporting" color="secondary">
                                  Preparing your setup summary…
                                </Text>
                              </HStack>
                            </VStack>
                          )}
                          {currentStage === FINAL_STAGE &&
                            !dryRun &&
                            contestWindow &&
                            waitMs > 0 && (
                              <VStack gap={5}>
                                <Heading level={2}>
                                  {readyForStart
                                    ? "Ready for the start."
                                    : "Preparing your contest."}
                                </Heading>
                                <Text color="secondary">
                                  {readyForStart
                                    ? "Your workspace will open automatically when the contest begins. Keep this app open."
                                    : "Wait while your entry checks finish."}
                                </Text>
                                <VStack gap={2}>
                                  <Text type="supporting" color="secondary">
                                    Starts in
                                  </Text>
                                  <Text
                                    style={{
                                      fontSize: "var(--font-size-4xl)",
                                      fontVariantNumeric: "tabular-nums",
                                      lineHeight: "var(--text-display-1-leading)",
                                    }}
                                  >
                                    {formatCountdown(waitMs)}
                                  </Text>
                                  <Text type="supporting" color="secondary">
                                    at{" "}
                                    {dateTimeFormatter({
                                      hour: "2-digit",
                                      minute: "2-digit",
                                    }).format(new Date(contestWindow.startAt))}
                                  </Text>
                                </VStack>
                              </VStack>
                            )}
                          {currentStage === FINAL_STAGE &&
                            !dryRun &&
                            (!contestWindow || waitMs <= 0) && (
                              <VStack gap={4}>
                                <Heading level={2}>Verifying contest entry</Heading>
                                <Text color="secondary">
                                  Your setup results are retained. We now verify the current contest
                                  session and device protection before opening the workspace. Exit
                                  setup stays available.
                                </Text>
                                <HStack gap={3} align="center">
                                  <Spinner />
                                  <Text type="supporting" color="secondary">
                                    {entryProgress}…
                                  </Text>
                                </HStack>
                              </VStack>
                            )}
                          {currentStage === 1 && (
                            <Stage1_Fullscreen onPass={advancePass} onWarn={advanceWarn} />
                          )}
                          {(currentStage === 2 || currentStage === 6) &&
                            !effectivePolicy &&
                            contextError && (
                              <Banner
                                status="error"
                                title="Policy check unavailable"
                                description={contextError}
                                endContent={
                                  <Button
                                    label="Retry policy check"
                                    variant="secondary"
                                    onClick={() => {
                                      setContextError(null);
                                      setContextRetry((value) => value + 1);
                                    }}
                                  />
                                }
                              />
                            )}
                          {currentStage === 2 && (
                            <Stage2_MonitorDetection
                              onPass={advancePass}
                              policy={effectivePolicy}
                              overrideActive={externalDisplayOverride}
                              onWarn={advanceWarn}
                              onOverridesChanged={setOverrides}
                            />
                          )}
                          {currentStage === 3 && (
                            <Stage3_KeyboardLockdown
                              onPass={advancePass}
                              onWarn={advanceWarn}
                              onQuitAndReopen={
                                platform === "macos" ? () => void quitAndReopen() : undefined
                              }
                            />
                          )}
                          {currentStage === 4 && (
                            <Stage4_EnvironmentValidation onPass={advancePass} />
                          )}
                          {currentStage === 5 && (
                            <Stage5_RestrictedApps
                              onPass={advancePass}
                              onWarn={advanceWarn}
                              allowed={programsOverride}
                              practice={dryRun}
                              onOverridesChanged={setOverrides}
                            />
                          )}
                          {currentStage === 6 && (
                            <Stage7_CameraInit
                              onPass={advancePass}
                              onCameraReady={handleCameraReady}
                              onWarn={advanceWarn}
                              policy={effectivePolicy}
                              overrideActive={cameraOverride}
                              platform={platform}
                              onOverridesChanged={setOverrides}
                              onQuitAndReopen={
                                platform === "macos" ? () => void quitAndReopen() : undefined
                              }
                            />
                          )}
                          {currentStage === 7 && (
                            <Stage8_FaceCalibration
                              stream={cameraStream}
                              cameraUnavailable={cameraUnavailable}
                              onCameraReady={handleCameraReady}
                              onPass={advancePass}
                              dryRun={dryRun}
                              onFaceFallback={handleFaceFallback}
                            />
                          )}
                          {currentStage === 8 && reusedFaceScan && (
                            <Text color="secondary">
                              Reusing your recent face scan. Checking your presence again and taking
                              a new reference photo.
                            </Text>
                          )}
                          {currentStage === 8 && (
                            <Stage9_PresenceVerification
                              stream={cameraStream}
                              onReferencePhoto={
                                reusedFaceScan ? saveResumeReferencePhoto : undefined
                              }
                              onPhotoFailure={retryFullFaceScan}
                              onPass={advancePass}
                              onWarn={advanceWarn}
                            />
                          )}
                          {currentStage === 9 && (
                            <Stage10_AudioVerification
                              onPass={advancePass}
                              onWarn={advanceWarn}
                              onQuitAndReopen={
                                platform === "macos" ? () => void quitAndReopen() : undefined
                              }
                            />
                          )}
                          {currentStage === 10 && (
                            <Stage11_NetworkValidation onPass={advancePass} onWarn={advanceWarn} />
                          )}
                          {reviewOnScreen && (
                            <Stage12_IntegrityConfirmation
                              results={results}
                              warningDetails={warningDetails}
                              onPass={advancePass}
                              blocked={block.by !== null}
                              blockReason={block.reason}
                              platform={platform}
                              action={retryEntry}
                              recovery={
                                policyBlock && hasNativeBridge() ? (
                                  <Suspense fallback={null}>
                                    <EntryRestore
                                      key={policyBlock}
                                      reason={policyBlock}
                                      platform={platform}
                                      isDisabled={transitioning}
                                    />
                                  </Suspense>
                                ) : undefined
                              }
                              blockedKinds={blockReport?.[0] === policyBlock ? blockReport[1] : []}
                            />
                          )}
                        </>
                      )}
                    </VStack>
                  </Card>
                  {!wideLayout && (
                    <HStack gap={2} align="center" wrap="wrap">
                      <Text type="supporting" color="secondary">
                        Exit setup at the top, or press
                      </Text>
                      <SetupExitShortcut />
                    </HStack>
                  )}
                </VStack>
              </HStack>
            )}
          </>
        )}
      </VStack>
    </AppShell>
  );
}
