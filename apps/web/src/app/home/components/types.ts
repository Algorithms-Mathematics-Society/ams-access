import type { ReadinessReport } from "@ams/api-client";

export type { ReadinessReport };

export type InvitedContest = {
  id: string;
  title: string;
  description: string | null;
  start_at: string;
  end_at: string;
  timezone?: string;
  status: string;
  org_name: string;
  question_count: number;
  verification_window_minutes?: number | null;
  results_visible_at?: string | null;
  session_finished?: boolean;
  /** Finished because the server closed the session with the contest, not by a person. */
  session_closed?: boolean;
  /** A rehearsal on real problems, unscored and with no clock. Distinct from
   *  a "practice run", which is the device check at ?mode=dry-run and opens
   *  no contest at all, the two must never be labelled the same way. */
  is_practice?: boolean;
};

/**
 * Mirrors the report's four outcomes rather than flattening them.
 *
 * It was `ok | fail | checking`, which lost two distinctions the report had
 * already made correctly:
 *
 * * `warn` became "fail", overstating an advisory check as something the
 *   candidate must fix before entering.
 * * `unavailable` became "checking", so a probe this machine can *never* run
 *  , keyboard lockdown on a tiling WM, say, sat at "Checking..." for ever,
 *   with the log underneath it reporting the real failure.
 *
 * `checking` now means only what it says: the scan has not finished yet.
 */
export type ReadinessStatus = "ok" | "warn" | "unavailable" | "fail" | "checking";

export type ReadinessState = {
  camera: ReadinessStatus;
  mic: ReadinessStatus;
  network: ReadinessStatus;
  /** Whether egress can be restricted, separate from whether the net works. */
  networkLockdown: ReadinessStatus;
  keyboard: ReadinessStatus;
  restrictedApps: ReadinessStatus;
  platform: ReadinessStatus;
};

export type SecurityLogLevel = "error" | "warn" | "info";
export type SecurityLogEntry = { id: string; text: string; level: SecurityLogLevel };

export type PlatformInfo = {
  /** As the policy knows it ("windows_no_firewall"). Only `get_platform` sends it. */
  label?: string;
  os: string;
  arch: string;
  family: string;
  /** Windows: true when the process is UAC-elevated. Always true elsewhere. */
  elevated?: boolean;
};

export type SecurityEnvironment = {
  os: string;
  display_server: string;
  ld_preload_injection: boolean;
  ptrace_scope: number;
};

export type ProcessScanResult = {
  /** Apps that block entry: screen share, recording, remote access. */
  found: string[];
  clean: boolean;
  /**
   * Chat apps. Reported and recorded, never a reason to turn someone away:
   * they keep a tray process alive after their window closes, so a candidate
   * who has genuinely quit still scans dirty with nothing left to click.
   *
   * Optional because an older shell does not send it.
   */
  advisory?: string[];
};

export type NetworkCheckResult = {
  reachable: boolean;
  latency_ms: number | null;
  jitter_ms: number | null;
  quality: string;
};

export type SecurityScanSnapshot = {
  platform: PlatformInfo | null;
  env: SecurityEnvironment | null;
  processes: ProcessScanResult | null;
  network: NetworkCheckResult | null;
};

/** One scan's results, plus why any probe is missing from them. */
export type TelemetrySnapshot = SecurityScanSnapshot & {
  scanErrors: string[];
};

export type TelemetryQueryState = SecurityScanSnapshot & {
  lastScannedAt: number | null;
  isLoading: boolean;
  /** The whole scan failed. Distinct from scanErrors, which is per probe. */
  error: string | null;
  /** Probes that did not produce a result, each saying which and why. */
  scanErrors: string[];
};

export type FullTelemetry = {
  platform: PlatformInfo;
  env: SecurityEnvironment;
  // Null means the probe could not run, which is not the same as running and
  // finding nothing. Showing an unscanned machine as "no restricted apps"
  // would be a false negative in a proctoring tool.
  processes: ProcessScanResult | null;
  network: NetworkCheckResult | null;
  /** Why a probe produced no result, named per probe. Empty when all ran. */
  scan_errors: string[];
};

export type InviteCodeResolveResponse = {
  contest?: InvitedContest;
  eligibility_status: string;
  session_window_state?: string;
  blocked_reason?: string;
  active_session_id?: string;
};

export type ActiveSession = {
  id: string;
  contest_id: string;
  contest_title?: string;
  updated_at?: string;
  candidate_email?: string;
  status?: string;
  expires_at?: string;
  resume_request_id?: string;
  resume_request_status?: string;
  resume_request_requested_at?: string;
  resume_request_review_note?: string | null;
};

export type ResumeVerificationState =
  | "none"
  | "unverified"
  | "checking"
  | "verified"
  | "retryable"
  | "invalid";

export type ContestantReadinessStatus =
  | "checking"
  | "ready"
  | "needs_action"
  | "advisory_warning"
  | "blocked_by_policy";

export type ContestantReadinessContext = {
  status: ContestantReadinessStatus;
  /** Human-readable single sentence answering "what do I do next?" */
  message: string;
  failedRequired: number;
  failedOptional: number;
};

export type ContestEntryPhase =
  | "draft"
  | "too_early"
  | "verification_open"
  | "live"
  | "ended"
  | "blocked"
  | "metadata_unavailable";

export type ContestEntryState = {
  phase: ContestEntryPhase;
  canEnter: boolean;
  sessionType: "new" | "resume";
  ctaLabel: string;
  statusLabel: string;
  timingLabel: string;
  actionHelper: string;
  verificationOpensAt: string;
  contestStartsAt: string;
  contestEndsAt: string;
  contestDateLabel: string;
  disabledTitle?: string;
};

export type CloseAppsResult = {
  closed: string[];
  failed: string[];
};

export type HomeEntryOutcome = "blocked" | "navigating" | "ignored";
