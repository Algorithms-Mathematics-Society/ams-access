"use client";

import { CloseAppButton } from "@/components/CloseAppButton";

import { Suspense, lazy, useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useRouter } from "next/navigation";

import {
  applyOrganizerOverrides,
  collectDeviceState,
  evaluateSessionReadiness,
  fetchOrganizerOverrides,
  invoke,
  sessionPolicy,
  type RestoreStatus,
} from "@ams/api-client";
import { clearQueryCache, useApiQuery } from "@/lib/api-client";
import { useTheme } from "@/lib/theme";
import { authHeaders, participantToken } from "@/lib/candidate-auth";
import { supportsTeamDesktopWebView, TEAM_PLATFORM_MESSAGE } from "@/lib/team-platform";
import { probeTeamRound, TEAM_WRONG_CONTEST_MESSAGE } from "@/lib/team-lobby";
import { STORAGE_KEYS, finishedContestKey } from "@/constants/storage-keys";
import {
  authGeneration,
  currentParticipantUid,
  subscribeAuthChanges,
  type ContestSummary,
  ProctorApiError,
  getContest,
  getMyContestSession,
  getSession,
  hasToken,
  latestResumeRequest,
  listContests,
  logout,
  noteListServerTime,
  restoreToken,
  serverNow,
} from "@/lib/proctor-api";
import {
  beginSignOut,
  discardRecordedSessions,
  endParticipantSession,
  hasOwnUnsentWork,
} from "@/lib/participant-exit";

// ── Types ──────────────────────────────────────────────────────
import type {
  InvitedContest,
  ReadinessState,
  ReadinessStatus,
  SecurityLogEntry,
  SecurityLogLevel,
  TelemetryQueryState,
  FullTelemetry,
  PlatformInfo,
  SecurityEnvironment,
  SecurityScanSnapshot,
  TelemetrySnapshot,
  ActiveSession,
  ResumeVerificationState,
} from "./components/types";

// ── Utils / hooks ──────────────────────────────────────────────
import {
  API_URL,
  TELEMETRY_STALE_MS,
  ACTIVE_SESSION_KEY,
  EMPTY_TELEMETRY,
  getContestEntryState,
  getOrCreateDeviceId,
  getBrowserMediaAvailability,
  fetchWithTimeout,
  getNetworkProbeHost,
  readinessFromReport,
  getVerificationWindowMinutes,
} from "./components/utils";
import { hasNativeBridge, nativeCheckFallback } from "./components/readiness-status";
import { withTelemetryTimeout } from "./components/telemetry-timeout";

// ── Components ─────────────────────────────────────────────────
import { DashboardShell, DashboardColumns } from "./components/DashboardShell";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { Button as AstryxButton } from "@astryxdesign/core/Button";
import { Banner } from "@astryxdesign/core/Banner";
import { AccessDialog } from "@/components/AccessDialog";
import { HelpRequestModal } from "@/components/HelpRequestModal";
import { useHomeContestNavigation } from "./components/use-home-contest-navigation";
import { ContestCalendar } from "./components/ContestCalendar";
import { ContestsPanel } from "./components/ContestsPanel";
import { SessionActionsPanel } from "./components/SessionActionsPanel";
import { useCanGoBackIn, type SessionWindow } from "./components/use-can-go-back-in";
import { ReadinessWidget } from "./components/ReadinessPanel";
import { SettingsPanel } from "./components/SettingsPanel";
import { DiagnosticsPanel } from "./components/DiagnosticsPanel";
import { SecurityOperationsLog } from "./components/SecurityOperationsLog";
import { ResolveModal } from "./components/ResolveModal";
import { approvalMessage, STORAGE_FULL_NOTE } from "./components/approval-feedback";
import { mergeResumeRequestIntoSession, startResumePolling } from "./components/resume-polling";
import { dateTimeFormatter } from "@/lib/date-time-format";
import { exitToHome } from "@/lib/exit-to-home";
import { cameraSession } from "@/lib/camera-session";
import { clearSetupHandoff } from "@/app/session/onboarding/setup-handoff";
import {
  releaseWindowSetupAttempt,
  setupAttemptId,
} from "@/app/session/onboarding/setup-authorization";
import { deriveContestantReadiness } from "./components/readiness-context";
import { CHECK_KINDS, checkBlocksEntry } from "./components/readiness-blocking";
import { provenKeyboard, rememberKeyboard } from "./components/keyboard-proof";
import { CHECKING_ROWS, mergeScanRows } from "./components/readiness-rows";
import { readinessFindings } from "./components/readiness-advisories";
import { flushNativeEvents } from "@/lib/native-events";
import { watchClockAfterSleep } from "@/lib/server-clock-wake";
import type { HomeUpdateOffer as HomeOffer } from "@/components/AppUpdate";

// Only the desktop app can update itself, and only that app loads this.
const HomeUpdateOffer = lazy<typeof HomeOffer>(() =>
  import("@/components/AppUpdate").then(
    (module) => ({ default: module.HomeUpdateOffer }),
    () => ({ default: () => null })
  )
);

/** An update that is waiting must not hold up setup, and setup never waits for this. */
function cancelWaitingUpdate() {
  void import("@/lib/setup-open")
    .then((setup) => setup.cancelWaitingUpdate(window.__TAURI__))
    .catch(() => {});
}

/** The participant API's contest shape, in the one the home UI already reads.
 *
 * An adapter rather than a rewrite: `ContestCards` and its siblings are
 * ~7,000 lines of working UI whose only problem was where the data came
 * from. Changing that in one function is a much smaller thing to get wrong. */
function toInvitedContest(contest: ContestSummary): InvitedContest {
  return {
    id: contest.uid,
    title: contest.title,
    description: contest.description || null,
    start_at: contest.starts_at,
    end_at: contest.ends_at,
    status: contest.status,
    org_name: contest.organization_name,
    question_count: contest.problems.length,
    verification_window_minutes: contest.verification_window_minutes,
    // Dropped here until now, so the practice card and the graded card were
    // indistinguishable, a candidate had no way to tell which one counted.
    is_practice: contest.is_practice,
  };
}

export default function HomePage() {
  const router = useRouter();
  const { theme } = useTheme(); // canonical single source
  const [activeNav, setActiveNav] = useState<"overview" | "settings" | "diagnostics">("overview");
  const [sessionMoved, setSessionMoved] = useState(false);
  // A contest that ended with device settings still changed sends the
  // candidate here with ?restore=pending: open Settings, where the restore
  // card lists each setting and its fix. Read after mount, not in the state
  // initialiser, so the static prerender and the first client render agree.
  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    if (query.get("restore") === "pending") {
      setActiveNav("settings");
    }
    setSessionMoved(query.get("handoff") === "complete");
  }, []);
  // Backstop for any screen that reaches Home without releasing the lockdown.
  // No contest runs while Home is showing, so an engaged lockdown here is
  // left over: release it as "exit to home" does, and open the Settings
  // restore card if anything could not be put back.
  // Rechecked while Home shows: a secure start cancelled by Exit setup can
  // finish late and engage full screen after this page mounted.
  useEffect(() => {
    if (!hasNativeBridge()) return;
    let inFlight = false;
    let cancelled = false;
    const macos = invoke<{ os?: string }>("get_platform")
      .then((platform) => platform?.os === "macos")
      .catch(() => false);
    const check = () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      invoke<boolean>("is_lockdown_engaged")
        .then(async (engaged) => {
          if (cancelled) return;
          if (engaged) {
            await exitToHome({
              push: (href) => {
                if (!cancelled && href.includes("restore=pending")) setActiveNav("settings");
              },
            });
            return;
          }
          // Home is never kiosk full screen. On macOS that is simple full screen
          // only; native full screen there is the candidate's own green button.
          const isMac = await macos;
          if (cancelled) return;
          const win = window.__TAURI__?.window.getCurrentWindow();
          if (!win) return;
          if (isMac) {
            await win.setSimpleFullscreen(false);
          } else {
            // Avoid repeatedly sending GTK/window-manager mutations while already
            // windowed. Keep checking so a late secure start is still restored.
            const fullscreen = await win.isFullscreen();
            if (!cancelled && fullscreen) await win.setFullscreen(false);
          }
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    };
    check();
    const id = setInterval(check, 5_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);
  const [signingOut, setSigningOut] = useState(false);
  const signOutInFlightRef = useRef(false);
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false);
  const [contestSearch, setContestSearch] = useState("");
  const [homeHelpOpen, setHomeHelpOpen] = useState(false);
  const { highlightedContestId, showContest } = useHomeContestNavigation(
    setContestSearch,
    activeNav === "overview"
  );
  const [contests, setContests] = useState<InvitedContest[]>([]);
  const [contestsLoading, setContestsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false);
  const contestRefreshInFlightRef = useRef(false);
  const [activeSession, setActiveSessionState] = useState<ActiveSession | null>(null);
  const activeSessionRef = useRef<ActiveSession | null>(null);
  const setActiveSession = useCallback((session: ActiveSession | null) => {
    activeSessionRef.current = session;
    setActiveSessionState(session);
  }, []);
  const [resumeStatus, setResumeStatus] = useState<string | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [approvalUnavailable, setApprovalUnavailable] = useState(false);
  const [resumeVerification, setResumeVerification] = useState<ResumeVerificationState>("none");
  const [sessionWindow, setSessionWindow] = useState<SessionWindow | null>(null);
  const goesBackIn = useCanGoBackIn({
    session: activeSession,
    verification: resumeVerification,
    approvalUnavailable,
    busy: resumeBusy,
    window: sessionWindow,
    contest: contests.find((contest) => contest.id === activeSession?.contest_id),
  });
  // Who is signed in, for display. There is no email: candidates sign in with
  // a printed slip and the platform has no address for them.
  const [displayName, setDisplayName] = useState("");
  const [identityHydrated, setIdentityHydrated] = useState(false);
  const [activeResolveModal, setActiveResolveModal] = useState<string | null>(null);
  const resumeInFlightRef = useRef(false);
  const entryNavigationRef = useRef(false);
  const resumePollInFlightRef = useRef(false);
  // Invalidate responses that started before sign-out or this Home visit ended.
  const recoveryEpochRef = useRef(0);
  const scanGenerationRef = useRef(0);
  const rescanRef = useRef<Promise<ReadinessState | null> | null>(null);
  const [readiness, setReadiness] = useState<ReadinessState>(CHECKING_ROWS);
  const [readinessReport, setReadinessReport] = useState<
    import("@ams/api-client").ReadinessReport | null
  >(null);
  // As the policy knows it: "windows_no_firewall", not only "windows".
  const [devicePlatform, setDevicePlatform] = useState<string>();
  const [securityLogs, setSecurityLogs] = useState<SecurityLogEntry[]>([]);
  const [telemetryQuery, setTelemetryQuery] = useState<TelemetryQueryState>(EMPTY_TELEMETRY);
  const telemetryInFlightRef = useRef<Promise<TelemetrySnapshot | null> | null>(null);
  const lastScannedAtRef = useRef<number | null>(null);

  const appendSecurityEvent = useCallback((event: string, level: SecurityLogLevel = "info") => {
    const time = dateTimeFormatter({
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      hour12: false,
    }).format(new Date());
    setSecurityLogs((prev) => {
      const next = [
        ...prev,
        {
          id: String(Date.now()) + "-" + Math.random().toString(36).slice(2),
          text: "[" + time + "] " + event,
          level,
        },
      ];
      return next.slice(-12);
    });
  }, []);

  const refreshTelemetry = useCallback(
    async (force = false, source = "TELEMETRY") => {
      if (!hasNativeBridge()) {
        setTelemetryQuery((prev) => ({
          ...prev,
          isLoading: false,
          error: "Native device checks are unavailable in this browser. Use the desktop app.",
        }));
        return;
      }

      const now = Date.now();
      const cachedIsFresh =
        !force &&
        lastScannedAtRef.current !== null &&
        now - lastScannedAtRef.current < TELEMETRY_STALE_MS;
      if (cachedIsFresh) {
        appendSecurityEvent(source + ": Reused shared native telemetry snapshot");
        return;
      }

      if (telemetryInFlightRef.current) {
        appendSecurityEvent(source + ": Joined in-flight native telemetry scan");
        await telemetryInFlightRef.current;
        return;
      }

      setTelemetryQuery((prev) => ({ ...prev, isLoading: true, error: null }));
      appendSecurityEvent(source + ": Native telemetry scan started");

      const request = withTelemetryTimeout(
        invoke<FullTelemetry>("get_full_telemetry", {
          networkHost: API_URL,
          apiUrl: API_URL,
        })
      ).then((telemetry) => {
        if (!telemetry) return null;
        return {
          platform: telemetry.platform ?? null,
          env: telemetry.env ?? null,
          processes: telemetry.processes ?? null,
          network: telemetry.network ?? null,
          // Carried separately from `error`: the scan as a whole succeeded,
          // and these name the individual probes that did not.
          scanErrors: telemetry.scan_errors ?? [],
        } satisfies TelemetrySnapshot;
      });

      // The owning scan reports failures below. Joined callers must not reject
      // independently when a Settings effect or another panel requests the scan.
      telemetryInFlightRef.current = request.catch(() => null);
      try {
        const snapshot = await request;
        if (!snapshot) throw new Error("Native telemetry unavailable");
        lastScannedAtRef.current = Date.now();
        setTelemetryQuery((prev) => ({
          ...snapshot,
          // This scan does not send the label.
          platform: snapshot.platform && { ...prev.platform, ...snapshot.platform },
          lastScannedAt: lastScannedAtRef.current,
          isLoading: false,
          error: null,
        }));
        // The readiness report is the verdict: it knows the policy it was made
        // with and the real keyboard permission. This scan only fills checks the
        // report has not reached yet and refreshes what it measured, without
        // changing severity, and overwriting the report said that keyboard
        // lockdown had passed without Accessibility. Whether a finding keeps the
        // candidate out is `checkBlocksEntry`, not the status stored here.
        const supported =
          snapshot.platform &&
          (snapshot.platform.os === "linux" ||
            snapshot.platform.os.toLowerCase().startsWith("windows") ||
            snapshot.platform.os === "macos");
        const flagged = (current: ReadinessStatus) =>
          current === "warn" || current === "fail" ? current : "fail";
        setReadiness((r) => ({
          ...r,
          platform: r.platform === "checking" ? (supported ? "ok" : "fail") : r.platform,
          keyboard: r.keyboard === "checking" ? (supported ? "ok" : "fail") : r.keyboard,
          restrictedApps: snapshot.processes?.clean ? "ok" : flagged(r.restrictedApps),
          network: snapshot.network ? (snapshot.network.reachable ? "ok" : "warn") : "unavailable",
        }));
        appendSecurityEvent(
          source +
            ": Native scan completed; restricted_apps=" +
            (snapshot.processes ? (snapshot.processes.clean ? "clear" : "flagged") : "unknown") +
            ", network=" +
            (snapshot.network ? snapshot.network.quality : "unchecked")
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        setTelemetryQuery((prev) => ({
          ...prev,
          isLoading: false,
          error: detail || "Native telemetry unavailable",
        }));
        appendSecurityEvent(source + ": Native telemetry scan failed: " + detail, "error");
      } finally {
        telemetryInFlightRef.current = null;
      }
    },
    [appendSecurityEvent]
  );

  // One answer for the readiness panel, its guide and Settings.
  const blocks = useCallback(
    (key: string) =>
      checkBlocksEntry(key, readinessReport, devicePlatform ?? telemetryQuery.platform?.os),
    [readinessReport, devicePlatform, telemetryQuery.platform?.os]
  );
  const { fixes } = useMemo(
    () => readinessFindings(readiness, readinessReport, blocks),
    [readiness, readinessReport, blocks]
  );
  // For the guide, until a later scan has looked.
  const reported = useMemo(() => {
    const kind = CHECK_KINDS[activeResolveModal as keyof ReadinessState];
    const check = readinessReport?.checks.find((item) => item.kind === kind);
    return readinessReport && check && check.outcome !== "pass"
      ? { detail: check.detail, at: readinessReport.generated_at_ms }
      : null;
  }, [activeResolveModal, readinessReport]);
  const contestantReadiness = useMemo(
    () =>
      deriveContestantReadiness({
        readiness,
        report: readinessReport,
        entryWindowStatus: null,
        activeSession,
        blocks,
      }),
    [readiness, readinessReport, activeSession, blocks]
  );

  const contestsQueryKey = identityHydrated ? "contests:invited" : null;
  const invitedContestsQuery = useApiQuery<InvitedContest[]>(
    contestsQueryKey,
    async () => {
      // Whose contests these are comes from the participant token, not from a
      // `?email=` parameter, the old endpoint took the identity as a query
      // string, which made it both spoofable and dependent on an address the
      // platform does not have for a slip-authenticated candidate.
      const contests = await listContests();
      // Cards decide Enter, "Ended" and "Not open yet" by `serverNow()`, and
      // nothing anchors it after an app restart or a night's sleep, so they
      // ran on the Mac's own clock. Re-anchor on every load: from the list
      // when the server sends `server_time` there, otherwise from one contest's
      // detail, which carries it. A failed anchor must not hide the list.
      if (!noteListServerTime(contests) && contests[0]) {
        await getContest(contests[0].uid, { includeReference: false }).catch(() => {});
      }
      return contests.map(toInvitedContest);
    },
    { enabled: identityHydrated, staleMs: 30_000, retries: 0 }
  );

  useEffect(() => {
    if (invitedContestsQuery.data) {
      setContests(invitedContestsQuery.data);
      setContestsLoading(false);
    } else if (invitedContestsQuery.error) {
      setContestsLoading(false);
    }
  }, [invitedContestsQuery.data, invitedContestsQuery.error]);

  const loadContests = useCallback(
    async (mode: "initial" | "refresh" = "refresh") => {
      // Skipped, not done: the wake watcher must not count it as a re-anchor.
      if (contestRefreshInFlightRef.current) return new Error("refresh in flight");
      contestRefreshInFlightRef.current = true;
      const participant = currentParticipantUid();
      const generation = authGeneration();
      if (mode === "initial") setContestsLoading(true);
      else setSessionsRefreshing(true);
      appendSecurityEvent("SESSION: Contest list refresh requested");
      setSessionsError(null);
      try {
        const data = await invitedContestsQuery.mutate();
        if (authGeneration() !== generation) return;
        if (data) {
          if (mode === "refresh" && participant) {
            // Check only local receipts that currently suppress a live entry.
            for (const contest of data) {
              if (authGeneration() !== generation) return;
              if (contest.is_practice || !getContestEntryState(contest, serverNow()).canEnter)
                continue;
              try {
                const key = finishedContestKey(participant, contest.id);
                const receipt = localStorage.getItem(key);
                if (!receipt) continue;
                const session = await getMyContestSession(contest.id);
                if (authGeneration() !== generation) return;
                if (
                  session &&
                  session.contest_uid === contest.id &&
                  session.status !== "submitted" &&
                  localStorage.getItem(key) === receipt
                )
                  localStorage.removeItem(key);
              } catch {
                // Keep the confirmed receipt while its current state is unavailable.
              }
            }
          }
          if (authGeneration() !== generation) return;
          setContests([...data]);
          appendSecurityEvent(
            "SESSION: Contest list refresh completed (" + data.length + " records)"
          );
        }
      } catch (error) {
        if (mode === "refresh" && authGeneration() === generation) {
          setSessionsError("Could not refresh sessions. Check your connection and try again.");
          appendSecurityEvent("SESSION: Contest list refresh failed", "error");
        }
        return error;
      } finally {
        contestRefreshInFlightRef.current = false;
        setContestsLoading(false);
        setSessionsRefreshing(false);
      }
    },
    [invitedContestsQuery.mutate, appendSecurityEvent]
  );
  const refreshContests = useCallback(() => {
    void loadContests();
  }, [loadContests]);
  // The cards run on serverNow(), which falls behind while the machine sleeps
  // and Home asks the server nothing by itself. After a sleep, repeat the
  // Refresh button's load (its fetcher re-anchors the clock, and it reconciles
  // finished receipts), after up to 3 s so a hall woken together does not ask
  // at once. Its failure goes to the watcher, which stops on a 401.
  const loadContestsRef = useRef(loadContests);
  loadContestsRef.current = loadContests;
  useEffect(
    () =>
      watchClockAfterSleep(
        async () => {
          const error = await loadContestsRef.current();
          if (error) throw error;
        },
        undefined,
        3_000
      ),
    []
  );
  const contestsWithFinishStatus = useMemo(() => {
    const participant = identityHydrated ? currentParticipantUid() : null;
    if (!participant) return contests;
    try {
      return contests.map((contest) =>
        !contest.is_practice && localStorage.getItem(finishedContestKey(participant, contest.id))
          ? { ...contest, session_finished: true }
          : contest
      );
    } catch {
      return contests;
    }
  }, [contests, identityHydrated]);
  const [teamEntryMessage, setTeamEntryMessage] = useState<string | null>(null);
  const [unsupportedTeamDevice, setUnsupportedTeamDevice] = useState(false);
  const teamEntryProbe = useRef<AbortController | null>(null);
  useEffect(() => {
    setUnsupportedTeamDevice(
      hasNativeBridge() &&
        !supportsTeamDesktopWebView(true, navigator.platform, navigator.userAgent)
    );
    const stop = () => {
      teamEntryProbe.current?.abort();
      teamEntryProbe.current = null;
      entryNavigationRef.current = false;
    };
    const unsubscribe = subscribeAuthChanges(stop);
    return () => {
      unsubscribe();
      stop();
    };
  }, []);
  const openPreflight = useCallback(
    async (contestId: string, type: "new" | "resume" = "new") => {
      const resuming = type === "resume";
      if (entryNavigationRef.current) return "ignored" as const;
      entryNavigationRef.current = true;
      if (
        hasNativeBridge() &&
        !supportsTeamDesktopWebView(true, navigator.platform, navigator.userAgent)
      ) {
        const controller = new AbortController();
        teamEntryProbe.current = controller;
        const generation = authGeneration();
        const token = participantToken();
        setTeamEntryMessage("Checking whether this contest supports your device…");
        const timeout = setTimeout(() => controller.abort(), 8000);
        const result = await probeTeamRound({
          apiBase: API_URL,
          contestUid: contestId,
          headers: authHeaders(),
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (
          teamEntryProbe.current !== controller ||
          generation !== authGeneration() ||
          token !== participantToken()
        )
          return "ignored" as const;
        teamEntryProbe.current = null;
        if (result !== "solo") {
          entryNavigationRef.current = false;
          setTeamEntryMessage(
            result === "team"
              ? TEAM_PLATFORM_MESSAGE
              : result === "wrong-contest"
                ? TEAM_WRONG_CONTEST_MESSAGE
                : "Could not verify this contest for your device. Check your connection, then select the contest again to retry."
          );
          return "blocked" as const;
        }
        setTeamEntryMessage(null);
      }
      // Entering starts a new attempt, and a failure to persist it must block
      // entry rather than fall back on an old one. Resuming is the opposite
      // case: the server already holds this session under an attempt id, so
      // minting a new one here is precisely what made every relaunch look
      // like a second sitting and sent the candidate back through setup.
      try {
        if (!resuming) clearSetupHandoff(sessionStorage);
        setupAttemptId(sessionStorage, contestId, () => crypto.randomUUID(), !resuming);
        cancelWaitingUpdate();
        router.push(`/session/onboarding?contestId=${encodeURIComponent(contestId)}`);
        return "navigating" as const;
      } catch {
        entryNavigationRef.current = false;
        setResumeStatus(
          "Could not start a new setup attempt on this device. Ask your invigilator for help before rejoining."
        );
        return "blocked" as const;
      }
    },
    [router]
  );

  /**
   * Null when no result came of it: a newer scan took over, or it broke off.
   * A rescan leaves the rows and the report on the screen until it knows better.
   */
  async function runIntegrityScan(
    cancelledRef?: { current: boolean },
    contestId?: string | null,
    rescan = false
  ): Promise<ReadinessState | null> {
    const before = rescan ? readiness : CHECKING_ROWS;
    const generation = ++scanGenerationRef.current;
    const isCancelled = () =>
      Boolean(cancelledRef?.current) || generation !== scanGenerationRef.current;

    if (!isCancelled()) {
      if (!rescan) {
        setReadinessReport(null);
        setReadiness(CHECKING_ROWS);
      }
      appendSecurityEvent("READINESS: Local integrity scan started");
    }

    const startedAt = performance.now();
    // Not awaited here: a slow camera must not hold up the checks that have
    // nothing to do with it. Setup scans with the camera open as well. Never rejects.
    let cameraAnswered = false;
    const mediaRequest = getBrowserMediaAvailability(cameraSession.preferredVideoDevice()).then(
      (media) => {
        cameraAnswered = true;
        if (!isCancelled())
          appendSecurityEvent(
            "HARDWARE: Media availability camera=" +
              (media.cameraAvailable ? "available" : "missing") +
              ", microphone=" +
              (media.microphoneAvailable === null
                ? "not checked"
                : media.microphoneAvailable
                  ? "available"
                  : "missing")
          );
        return media;
      }
    );

    try {
      const strict = Boolean(contestId);
      const deviceId = getOrCreateDeviceId();

      // Live proctor "resolve" channel: organizer-issued override grants
      // loosen specific checks for this device. Without an answer the base
      // policy applies: this report only informs, and setup asks again.
      const overrides =
        (contestId &&
          (await fetchOrganizerOverrides(
            API_URL,
            contestId,
            deviceId,
            participantToken() ?? ""
          ))) ||
        [];
      if (isCancelled()) return null;
      // Pass the OS so platform-conditioned policy applies, without it the gate
      // used the platform-less defaults and hard-blocked macOS keyboard lockdown
      // (which is meant to be advisory on macOS). Also lets the Windows-only
      // display/RDP checks enforce here, matching the onboarding gate.
      // `label`, not `os`. `os` is the bare "windows", which cannot say
      // whether this build was meant to raise a firewall, so the policy left
      // the platform check required+blocking and every ordinary unelevated
      // contestant saw a red "Platform compatibility" in Required checks.
      // Falls back to `os` for an older shell that has no `label`.
      const platformInfo = await invoke<PlatformInfo>("get_platform").catch(() => undefined);
      const devicePlatform = platformInfo?.label ?? platformInfo?.os;
      if (isCancelled()) return null;
      setDevicePlatform(devicePlatform);
      // The guide speaks for this system from the first click, not only after
      // Settings or Device has scanned.
      if (platformInfo) setTelemetryQuery((prev) => ({ ...prev, platform: platformInfo }));
      const environment = invoke<SecurityEnvironment>("get_security_environment").catch(() => null);
      const basePolicy = sessionPolicy(
        strict ? "strict_contest" : "internal_pilot",
        devicePlatform
      );
      const policy = applyOrganizerOverrides(basePolicy, overrides);
      if (overrides.length > 0) {
        const kinds = overrides.map((grant) => grant.check_kind).join(", ");
        appendSecurityEvent(`READINESS: Organizer overrides active for ${kinds}`, "warn");
        void invoke("log_proctoring_event", {
          kind: "organizer_override_applied",
          detail: `organizer overrides active: ${kinds}`,
          timestamp: Date.now(),
          payload: { contest_id: contestId, device_id: deviceId, overrides },
        }).catch(() => {});
      }

      // macOS asks for the camera and for Accessibility in windows of its own:
      // one after the other. The Store build of Windows may ask as well, and
      // where the system is not known nobody can say.
      if (!devicePlatform || /^(macos|windows_msix)/i.test(devicePlatform)) await mediaRequest;
      if (isCancelled()) return null;
      const restore =
        devicePlatform === "linux"
          ? await invoke<RestoreStatus>("get_lockdown_restore_status").catch(() => null)
          : null;
      const keyboard = provenKeyboard(devicePlatform, rescan, restore?.pending);
      if (isCancelled()) return null;
      const deviceState = await collectDeviceState({
        // Run it. Skipping the probe did not make network readiness advisory,
        // the policy already does that: it only meant the check had no result,
        // which the report then recorded as a failure and the log printed as
        // "FAIL - readiness probe did not return a result". Advisory means it
        // must not *block*, not that it must not be *measured*.
        networkHost: getNetworkProbeHost(),
        apiUrl: API_URL,
        activateKeyboard: !keyboard,
      });
      if (keyboard) deviceState.keyboard = keyboard;
      else rememberKeyboard(devicePlatform, deviceState.keyboard);
      const env = await environment;
      if (isCancelled()) return null;
      // The same facts a telemetry scan collects. Settings, Device and the guides
      // use them, and do not scan again while they are fresh.
      if (deviceState.restricted_processes && deviceState.network) {
        const scannedAt = Date.now();
        lastScannedAtRef.current = scannedAt;
        setTelemetryQuery((prev) => ({
          ...prev,
          env: env ?? prev.env,
          processes: deviceState.restricted_processes,
          network: deviceState.network,
          lastScannedAt: scannedAt,
          error: null,
          scanErrors: [],
        }));
      }
      const measuredAt = lastScannedAtRef.current;
      const evaluate = (camera: boolean | null, microphone: boolean | null) =>
        evaluateSessionReadiness({
          policy,
          contestId: contestId ?? null,
          deviceId,
          deviceState: {
            ...deviceState,
            camera_available: camera,
            microphone_available: microphone,
          },
        });
      if (!cameraAnswered && !rescan) {
        const first = await evaluate(null, null);
        if (isCancelled()) return null;
        // With its report: the rows alone would call "Must fix" a warning. The
        // camera row keeps Home at "Checking" until the whole is judged.
        setReadinessReport(first);
        setReadiness((now) =>
          mergeScanRows(CHECKING_ROWS, now, { ...readinessFromReport(first), camera: "checking" })
        );
      }
      const media = await mediaRequest;
      if (isCancelled()) return null;
      const report = await evaluate(media.cameraAvailable, media.microphoneAvailable);
      if (isCancelled()) return null;
      setReadinessReport(report);
      // No network override any more. It was there because the probe above was
      // skipped, so the honest value would have been a red that meant nothing;
      // now the probe runs, the real result is the right thing to show, and
      // "advisory" is expressed by the status being `warn` rather than `fail`.
      const rows = readinessFromReport(report);
      // While the camera was opening, a guide or Settings may have looked again.
      const newer = lastScannedAtRef.current !== measuredAt;
      setReadiness((now) =>
        mergeScanRows(
          before,
          now,
          newer ? { ...rows, network: now.network, restrictedApps: now.restrictedApps } : rows
        )
      );
      appendSecurityEvent(
        "READINESS: Policy report " +
          report.decision.toUpperCase() +
          " for " +
          (strict ? "contest preflight" : "hub baseline") +
          ` (${Math.round(performance.now() - startedAt)} ms)`
      );
      return rows;
    } catch (error) {
      if (isCancelled()) return null;
      // An update or a recovery ended this scan early, which says nothing about
      // the computer. Measure again.
      if (/superseded/.test(String(error))) return runIntegrityScan(cancelledRef, null, rescan);
      if (rescan) {
        // The last results stay. Only the camera has answered for certain.
        const { cameraAvailable } = await mediaRequest;
        if (isCancelled()) return null;
        setReadiness((now) =>
          mergeScanRows(before, now, { ...now, camera: cameraAvailable ? "ok" : "fail" })
        );
        appendSecurityEvent("READINESS: Repeated integrity scan failed", "error");
        return null;
      }
      setReadinessReport(null);
      // Camera and microphone come from the browser, so they are real results
      // either way. The rest are native probes: in a browser they do not exist
      // rather than fail, and saying "fix 4 required checks" about probes that
      // cannot run there is advice nobody can act on.
      const native = nativeCheckFallback(hasNativeBridge());
      const media = await mediaRequest;
      if (isCancelled()) return null;
      const measured: ReadinessState = {
        camera: media.cameraAvailable ? "ok" : "fail",
        mic:
          media.microphoneAvailable === null
            ? "unavailable"
            : media.microphoneAvailable
              ? "ok"
              : "fail",
        // The scan threw, so nothing was measured. "ok" was a guess that
        // happened to be green; `unavailable` says we do not know, which is
        // the only true thing available here.
        network: "unavailable",
        networkLockdown: "unavailable",
        keyboard: native,
        restrictedApps: native,
        platform: native,
      };
      setReadiness((now) => mergeScanRows(CHECKING_ROWS, now, measured));
      appendSecurityEvent("READINESS: Local integrity scan failed", "error");
      return null;
    }
  }

  /**
   * Checks everything again and leaves the last results on the screen meanwhile.
   * One at a time: a native scan cannot be stopped, and setup waits in the same
   * queue. Before the first result there is nothing to leave.
   */
  function rescan() {
    rescanRef.current ??= runIntegrityScan(
      undefined,
      null,
      readiness.networkLockdown !== "checking"
    ).finally(() => {
      rescanRef.current = null;
    });
    return rescanRef.current;
  }

  useEffect(() => {
    if (!identityHydrated) return;
    const cancelled = { current: false };
    // Home readiness is informational; entry checks belong behind onboarding authorization.
    void runIntegrityScan(cancelled);
    return () => {
      cancelled.current = true;
      // Invalidate any manual scan when this Home visit ends.
      scanGenerationRef.current += 1;
    };
  }, [identityHydrated]);

  function clearStoredActiveSession(reason: string) {
    localStorage.removeItem(ACTIVE_SESSION_KEY);
    setActiveSession(null);
    setResumeVerification("invalid");
    setResumeStatus(reason);
  }

  function recoveryCurrent(sessionId: string, epoch: number) {
    if (epoch !== recoveryEpochRef.current) return false;
    try {
      return (
        (JSON.parse(localStorage.getItem(ACTIVE_SESSION_KEY) ?? "null") as ActiveSession | null)
          ?.id === sessionId
      );
    } catch {
      return false;
    }
  }

  /**
   * Poll the resume request.
   *
   * Only the explicit Resume action consumes approval. An approved grant used to be consumed the
   * moment the poller noticed it, which routed straight back into
   * onboarding: leaving a contest put you on /home, the poller saw
   * APPROVED, and pushed you into entry again. There was no way out of
   * that from inside the app, Ctrl+Shift+Q included, because the loop was
   * here and not in the kiosk.
   *
   * Approval now means re-entry is *available*, not that it happens.
   */
  async function refreshResumeRequest(session: ActiveSession, isCancelled = () => false) {
    if (!session.id || resumePollInFlightRef.current) return;
    const epoch = recoveryEpochRef.current;
    resumePollInFlightRef.current = true;
    const isStale = () =>
      isCancelled() ||
      !recoveryCurrent(session.id, epoch) ||
      resumeInFlightRef.current ||
      activeSessionRef.current?.id !== session.id ||
      activeSessionRef.current?.resume_request_id !== session.resume_request_id ||
      activeSessionRef.current?.resume_request_status !== session.resume_request_status;
    try {
      const latest = await latestResumeRequest(session.id);
      if (isStale()) return;
      if (!latest) {
        setApprovalUnavailable(true);
        setResumeStatus(
          "The server returned no current approval request. Your last-known status is retained; ask your invigilator for help."
        );
        return;
      }
      setApprovalUnavailable(false);
      const request = {
        id: latest.uid,
        status: latest.status,
        requested_at: latest.created_at,
        review_note: latest.review_note,
      };
      const currentSession = activeSessionRef.current!;
      const nextSession = mergeResumeRequestIntoSession(currentSession, request);
      if (nextSession !== currentSession) {
        setActiveSession(nextSession);
        try {
          localStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify(nextSession));
        } catch {
          appendSecurityEvent(
            "RECOVERY: latest approval decision could not be saved on this device",
            "warn"
          );
        }
      }

      const requestStatus = String(request.status ?? "").toUpperCase();
      if (requestStatus === "PENDING") {
        setResumeStatus(approvalMessage("PENDING"));
        setResumeBusy(false);
      } else if (requestStatus === "REJECTED") {
        setResumeStatus(approvalMessage("REJECTED", request.review_note));
        setResumeBusy(false);
      } else if (requestStatus === "EXPIRED") {
        setResumeStatus(approvalMessage("EXPIRED"));
        setResumeBusy(false);
      } else if (requestStatus === "APPROVED") {
        setResumeStatus(approvalMessage("APPROVED"));
        setResumeBusy(false);
      } else {
        setResumeStatus(approvalMessage(requestStatus, request.review_note));
        setResumeBusy(false);
      }
    } catch (error) {
      if (!isStale()) {
        setApprovalUnavailable(true);
        setResumeStatus("Could not check organizer approval. Retrying shortly.");
      }
      // Preserve Retry-After for the poller instead of retrying every three seconds.
      throw error;
    } finally {
      resumePollInFlightRef.current = false;
    }
  }
  const refreshResumeRequestRef = useRef(refreshResumeRequest);
  refreshResumeRequestRef.current = refreshResumeRequest;

  async function validateStoredActiveSession(session: ActiveSession, mode: "hydrate" | "resume") {
    if (!session.id) {
      clearStoredActiveSession("No active session found on this device.");
      return null;
    }
    const epoch = recoveryEpochRef.current;
    const isStale = () => !recoveryCurrent(session.id, epoch);

    if (mode === "resume") setResumeBusy(true);
    setResumeVerification("checking");
    if (mode === "resume") setResumeStatus(null);
    appendSecurityEvent(
      mode === "resume"
        ? "SESSION: Active session resume validation requested"
        : "SESSION: Stored active session validation requested"
    );

    try {
      let live;
      try {
        live = await getSession(session.id);
      } catch (error) {
        if (isStale()) return null;
        if (error instanceof ProctorApiError && error.code === "SESSION_DEVICE_MISMATCH") {
          clearStoredActiveSession(error.message);
          setSessionMoved(true);
          return null;
        }
        // Only an authoritative not-found response invalidates recovery. A
        // timeout, outage or expired sign-in says nothing about this session.
        if (error instanceof ProctorApiError && error.status === 404) {
          clearStoredActiveSession("Stored active session was not found.");
          appendSecurityEvent("SESSION: Active session validation failed", "error");
          return null;
        }
        throw error;
      }
      if (isStale()) return null;

      const data: Partial<ActiveSession> & {
        contest_id?: string;
        status?: string;
        ended_at?: string | null;
        resume_request_status?: string;
        resume_request?: {
          id?: string;
          status?: string;
          requested_at?: string;
          review_note?: string | null;
        } | null;
      } = {
        id: live.uid,
        contest_id: live.contest_uid,
        status: live.status,
        ended_at: live.ended_at,
      };
      const contestId = data.contest_id;
      if (!contestId || (session.contest_id && contestId !== session.contest_id)) {
        clearStoredActiveSession("Stored active session no longer matches the server record.");
        appendSecurityEvent("SESSION: Active session contest mismatch blocked", "error");
        return null;
      }

      // No candidate-identity comparison here any more. The session is
      // fetched with this participant's own token and the API answers 404 for
      // anyone else's, so ownership is enforced where it cannot be bypassed
      // rather than by the client checking a field the client was sent.

      // The API's terminal statuses. The old list named ones it never sends,
      // so a terminated session stayed resumable whenever `ended_at` was null.
      const status = String(data.status ?? "active").toLowerCase();
      if (["submitted", "terminated", "abandoned"].includes(status) || data.ended_at) {
        clearStoredActiveSession("Stored active session is no longer active.");
        appendSecurityEvent("SESSION: Inactive stored session cleared", "warn");
        return null;
      }

      if (data.expires_at) {
        const expiresAt = new Date(data.expires_at).getTime();
        if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
          clearStoredActiveSession("Stored active session has expired.");
          appendSecurityEvent("SESSION: Expired stored session cleared", "warn");
          return null;
        }
      }

      // Check the authoritative session first: an unavailable approval
      // endpoint must not keep a completed or mismatched session recoverable.
      const pending = await latestResumeRequest(session.id);
      if (isStale()) return null;
      setApprovalUnavailable(false);
      data.resume_request_status = pending?.status;
      data.resume_request = pending
        ? {
            id: pending.uid,
            status: pending.status,
            requested_at: pending.created_at,
            review_note: pending.review_note,
          }
        : null;

      const verifiedSession: ActiveSession = {
        ...session,
        ...data,
        id: data.id ?? session.id,
        contest_id: contestId,
        contest_title: data.contest_title ?? session.contest_title,
        updated_at: new Date().toISOString(),
      };
      const withResume = mergeResumeRequestIntoSession(verifiedSession, data.resume_request);
      const resumeRequestStatus = String(data.resume_request_status ?? "").toUpperCase();
      let statusText: string | null = null;
      if (resumeRequestStatus === "PENDING") {
        statusText = approvalMessage("PENDING");
      } else if (resumeRequestStatus === "REJECTED") {
        statusText =
          data.resume_request?.review_note?.trim() ||
          "Organizer rejected the previous resume request.";
      } else if (resumeRequestStatus === "EXPIRED") {
        statusText = "Previous resume request expired. Submit again to rejoin.";
      }
      try {
        localStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify(withResume));
      } catch {
        // The server has just confirmed this session for this sign-in, and the
        // record on the device still names it (`isStale`). Only its details are
        // older, so a full device must not keep the candidate out.
        statusText = [statusText, STORAGE_FULL_NOTE].filter(Boolean).join(" ");
        appendSecurityEvent("RECOVERY: this device has no room to update the session", "warn");
      }
      setResumeStatus(statusText);
      setActiveSession(withResume);
      setSessionWindow({ phase: live.phase, ends_at: live.ends_at });
      setResumeVerification("verified");
      appendSecurityEvent("SESSION: Active session verified for contest " + contestId);
      return withResume;
    } catch (error) {
      if (isStale()) return null;
      // Retain both the saved record and its approval state until the server
      // confirms them. Retry is explicit, so an outage cannot cause a loop.
      setResumeVerification("retryable");
      setResumeStatus(
        error instanceof ProctorApiError && error.status === 401
          ? "Your sign-in could not be verified. Saved session retained. Retry verification; if it still fails, ask an invigilator for help rejoining."
          : "Your saved session could not be verified. It is still saved on this device. Check your connection and retry verification."
      );
      appendSecurityEvent(
        "SESSION: Active session verification interrupted; recovery retained",
        "warn"
      );
      return null;
    } finally {
      if (mode === "resume" && epoch === recoveryEpochRef.current) setResumeBusy(false);
    }
  }

  useEffect(() => {
    // The token outlives the page: restoring it here is what lets a candidate
    // whose app restarted mid-exam carry on instead of signing in again.
    restoreToken();
    // Returning Home ends setup ownership. A later entry needs fresh server authorization.
    // A relaunch arrives with no attempt in this window and keeps the machine's
    // copy, so Resume replays the attempt the server already holds.
    try {
      clearSetupHandoff(sessionStorage);
      releaseWindowSetupAttempt(sessionStorage);
    } catch {
      setResumeStatus(
        "Saved setup attempt could not be cleared. Starting again must save a fresh attempt before entry."
      );
    }
    try {
      setDisplayName(localStorage.getItem(STORAGE_KEYS.DISPLAY_NAME) ?? "");
    } catch {
      setDisplayName("");
    }
    setIdentityHydrated(true);
    try {
      const storedSession = localStorage.getItem(ACTIVE_SESSION_KEY);
      if (storedSession) {
        let parsed: ActiveSession | null = null;
        try {
          parsed = JSON.parse(storedSession) as ActiveSession;
        } catch {
          // Invalid saved data is removed below; removal can also be denied.
        }
        if (parsed?.id) {
          setActiveSession(parsed);
          setResumeVerification("unverified");
          setResumeStatus("Validating stored session...");
        } else {
          localStorage.removeItem(ACTIVE_SESSION_KEY);
          setResumeVerification("none");
        }
      }
    } catch {
      // Unlike display metadata, recovery storage must not look healthy when
      // it cannot be read or cleared. Existing entry persistence checks remain.
      setResumeVerification("invalid");
      setResumeStatus(
        "Saved session data could not be accessed. Ask an invigilator before continuing."
      );
    }

    return () => {
      recoveryEpochRef.current += 1;
      scanGenerationRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (!identityHydrated || resumeVerification !== "unverified" || !activeSession?.id) return;
    void validateStoredActiveSession(activeSession, "hydrate");
  }, [activeSession, resumeVerification, identityHydrated]);

  useEffect(() => {
    if (!activeSession?.id || resumeVerification !== "verified") return;
    const requestStatus = String(activeSession.resume_request_status ?? "").toUpperCase();
    if (requestStatus !== "PENDING") return;
    return startResumePolling((isCancelled) => {
      const current = activeSessionRef.current;
      if (current) return refreshResumeRequestRef.current(current, isCancelled);
    });
  }, [
    activeSession?.id,
    activeSession?.resume_request_id,
    activeSession?.resume_request_status,
    resumeVerification,
  ]);

  async function handleResumeActiveSession() {
    if (resumeBusy || resumeInFlightRef.current) return;
    setResumeStatus(null);
    resumeInFlightRef.current = true;
    if (!activeSession?.id) {
      resumeInFlightRef.current = false;
      setResumeStatus("No active session found on this device.");
      setResumeVerification("none");
      return;
    }

    try {
      const verifiedSession = await validateStoredActiveSession(activeSession, "resume");
      if (!verifiedSession?.contest_id) return;
      const requestStatus = String(verifiedSession.resume_request_status ?? "").toUpperCase();
      if (requestStatus === "PENDING") return;
      // The setup gate asks the server, which re-admits a live session from the
      // same device without approval and consumes an approved grant atomically.
      // The gate offers the approval request only when the server requires one.
      openPreflight(verifiedSession.contest_id, "resume");
    } finally {
      resumeInFlightRef.current = false;
    }
  }

  function handleSignOut() {
    // A local draft may be the only copy of work the server never accepted.
    // Deleting it is the candidate's call, not a side effect of signing out.
    // Only the signing-out participant's own work: on a shared machine, the
    // drafts of whoever sat here before are not theirs to discard.
    let hasDrafts = false;
    try {
      hasDrafts = hasOwnUnsentWork(localStorage, currentParticipantUid());
    } catch {
      // Storage unavailable: there is nothing readable to lose.
    }
    if (hasDrafts) {
      setConfirmDiscardOpen(true);
      return;
    }
    signOut();
  }

  async function signOut() {
    // Own cleanup immediately, before React can disable the invoking control.
    if (signOutInFlightRef.current) return;
    signOutInFlightRef.current = true;
    setConfirmDiscardOpen(false);
    setSigningOut(true);
    recoveryEpochRef.current += 1;
    // Storage is not the session: `router.push` keeps module state, so the
    // in-memory token and cached responses must be dropped explicitly, and
    // before touching storage, which can throw. Who is leaving is read first:
    // the cleanup below removes their sessions' drafts.
    const leaver = beginSignOut();
    logout();
    const generation = authGeneration();
    clearQueryCache();
    try {
      if (hasNativeBridge()) {
        await flushNativeEvents(window.__TAURI__);
        await withTelemetryTimeout(
          invoke("configure_event_stream", { apiUrl: "", sessionId: null, token: null })
        );
      }
    } catch {
      signOutInFlightRef.current = false;
      setSigningOut(false);
      setActiveNav("overview");
      setResumeStatus(
        "Sign-out cleanup could not be confirmed. Native uploads may still be active. Retry Sign out, or close AMS Access before another candidate signs in. Saved work has been kept."
      );
      return;
    }
    if (authGeneration() !== generation) {
      // Someone signed in while the cleanup ran: they are not ours to sign
      // out or send anywhere. Only the leaver's own work goes.
      discardRecordedSessions(leaver);
      signOutInFlightRef.current = false;
      setSigningOut(false);
      return;
    }
    try {
      endParticipantSession("signed-out", clearQueryCache);
    } finally {
      setTimeout(() => router.push("/"), 600);
    }
  }

  // Match the existing resume guards; keep position stable while the action runs.
  const prioritizeRecovery = Boolean(
    activeSession &&
    (goesBackIn ||
      resumeVerification === "retryable" ||
      (resumeVerification === "verified" &&
        String(activeSession.resume_request_status ?? "").toUpperCase() !== "PENDING"))
  );
  // A token that expired, was revoked or is missing (a signed-out exit lands
  // here too) made Refresh fail for ever with no way to sign in. Drafts and
  // the saved session stay on the device for after sign-in.
  const signInExpired =
    identityHydrated &&
    (!hasToken() ||
      (invitedContestsQuery.error instanceof ProctorApiError &&
        invitedContestsQuery.error.status === 401));
  // The update offer needs the server's own list and no exam session that may
  // still be open. Anything less counts as no answer, and hides it.
  const openSession =
    activeSession && !contests.some((c) => c.id === activeSession.contest_id && c.is_practice);
  const contestsForUpdate =
    signInExpired || openSession || !invitedContestsQuery.data || invitedContestsQuery.error
      ? null
      : contests;
  const contestsPanel = signInExpired ? (
    <Banner
      key="contests"
      status="warning"
      title="Your sign-in expired"
      description="Sign in again to see your contests. Work saved on this device is kept."
      endContent={
        <AstryxButton
          label={signingOut ? "Signing out..." : "Sign in"}
          isDisabled={signingOut}
          onClick={() => {
            endParticipantSession("expired", clearQueryCache);
            router.push("/login");
          }}
        />
      }
    />
  ) : (
    <ContestsPanel
      key="contests"
      onRefresh={refreshContests}
      refreshing={sessionsRefreshing}
      highlightedContestId={highlightedContestId}
      resumeContestId={goesBackIn ? activeSession?.contest_id : null}
      contests={contestsWithFinishStatus}
      loading={contestsLoading}
      theme={theme}
      searchQuery={contestSearch}
      onSearchChange={setContestSearch}
      error={sessionsError ?? (invitedContestsQuery.error ? "Could not load your contests." : null)}
      onPreflight={openPreflight}
      readinessContext={contestantReadiness}
    />
  );
  const recoveryPanel = (
    <SessionActionsPanel
      key="recovery"
      activeSession={activeSession}
      onResume={handleResumeActiveSession}
      goesBackIn={goesBackIn}
      resumeBusy={resumeBusy}
      resumeStatus={resumeStatus}
      approvalUnavailable={approvalUnavailable}
      resumeVerification={resumeVerification}
      sessionsError={sessionsError}
      theme={theme}
    />
  );

  return (
    <>
      <DashboardShell
        activeNav={activeNav}
        onNavigate={setActiveNav}
        displayName={displayName}
        onSignOut={handleSignOut}
        signingOut={signingOut}
        calendar={
          activeNav === "overview" ? (
            <ContestCalendar
              contests={contests}
              loading={contestsLoading}
              onSelectContest={showContest}
              error={invitedContestsQuery.error ? "Could not load your contests." : null}
            />
          ) : undefined
        }
        headerAction={
          <HStack gap={2} wrap="wrap">
            <CloseAppButton />
            {activeNav === "overview" ? (
              <AstryxButton
                label="Get help"
                variant="secondary"
                onClick={() => setHomeHelpOpen(true)}
              />
            ) : activeNav === "settings" ? (
              <AstryxButton
                label={telemetryQuery.isLoading ? "Running..." : "Run Full Diagnostic"}
                isDisabled={telemetryQuery.isLoading}
                onClick={() => void refreshTelemetry(true, "run-full-diagnostic")}
              />
            ) : undefined}
          </HStack>
        }
      >
        {activeNav === "overview" && (
          <DashboardColumns
            readiness={
              <ReadinessWidget
                platformNotice={unsupportedTeamDevice ? TEAM_PLATFORM_MESSAGE : undefined}
                report={readinessReport}
                blocks={blocks}
                readiness={readiness}
                onSettingsRedirect={() => setActiveNav("settings")}
                theme={theme}
                onResolve={(key) => setActiveResolveModal(key)}
                context={contestantReadiness}
                onCheckAgain={rescan}
                onPracticeRun={() => {
                  cancelWaitingUpdate();
                  router.push("/session/onboarding?mode=dry-run");
                }}
              />
            }
          >
            {identityHydrated && hasNativeBridge() && (
              <Suspense fallback={null}>
                <HomeUpdateOffer contests={contestsForUpdate} />
              </Suspense>
            )}
            {sessionMoved && (
              <Banner
                status="warning"
                title="Your exam continued on another device"
                description="Use the device approved by your organizer to continue."
              />
            )}
            {(unsupportedTeamDevice || teamEntryMessage) && (
              <Banner
                status="warning"
                title="Team round compatibility"
                description={teamEntryMessage ?? TEAM_PLATFORM_MESSAGE}
              />
            )}
            {prioritizeRecovery ? [recoveryPanel, contestsPanel] : [contestsPanel, recoveryPanel]}
          </DashboardColumns>
        )}
        {activeNav === "settings" && (
          <SettingsPanel
            readiness={readiness}
            setReadiness={setReadiness}
            restrictedAppsBlock={blocks("restrictedApps")}
            theme={theme}
            onSecurityEvent={appendSecurityEvent}
            telemetry={telemetryQuery}
            refreshTelemetry={refreshTelemetry}
          />
        )}
        {activeNav === "diagnostics" && (
          <VStack gap={6}>
            <DiagnosticsPanel
              onOpenSettings={() => setActiveNav("settings")}
              readiness={readiness}
              fixes={fixes}
              telemetry={telemetryQuery}
              refreshTelemetry={refreshTelemetry}
            />
            <SecurityOperationsLog logs={securityLogs} />
          </VStack>
        )}
      </DashboardShell>

      <AccessDialog
        open={confirmDiscardOpen}
        onClose={() => setConfirmDiscardOpen(false)}
        labelId="sign-out-discard-title"
        title="Discard unsubmitted work?"
        width="calc(var(--spacing-10) * 12)"
      >
        <VStack gap={5}>
          <Text color="secondary">
            This device holds contest code that may exist nowhere else: answers that may not have
            reached the server, or code kept aside when a newer saved copy was opened. Signing out
            deletes it from this device and it cannot be recovered. Stay signed in to resume your
            session and submit or restore it first.
          </Text>
          <HStack gap={3} justify="end" wrap="wrap">
            <AstryxButton
              label="Stay signed in"
              variant="secondary"
              onClick={() => setConfirmDiscardOpen(false)}
            />
            <AstryxButton label="Discard and sign out" variant="destructive" onClick={signOut} />
          </HStack>
        </VStack>
      </AccessDialog>

      <HelpRequestModal
        open={homeHelpOpen}
        onClose={() => setHomeHelpOpen(false)}
        kind="OTHER"
        summary="I need help with my assigned contests or home page."
        details={{ source: "home_dashboard" }}
      />

      {activeResolveModal && (
        <ResolveModal
          isOpen={true}
          onClose={() => setActiveResolveModal(null)}
          checkKey={activeResolveModal}
          advisory={!blocks(activeResolveModal)}
          reported={reported}
          cameraChosen={cameraSession.preferredVideoDevice() !== null}
          theme={theme}
          telemetry={telemetryQuery}
          onOpenSettings={() => {
            setActiveResolveModal(null);
            setActiveNav("settings");
          }}
          onRetry={async (key) => {
            // These two are measured by themselves, and the guide shows the result.
            if (key === "restrictedApps" || key === "network") {
              await refreshTelemetry(true, `RESOLVE_${key}`);
              return;
            }
            const rows = await rescan();
            const passed = rows?.[key as keyof ReadinessState] === "ok";
            return { passed, finished: rows !== null };
          }}
        />
      )}
    </>
  );
}
