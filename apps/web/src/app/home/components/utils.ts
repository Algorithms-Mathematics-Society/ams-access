import { dateTimeFormatter } from "@/lib/date-time-format";
import { sessionPolicy, type ReadinessCheck, type ReadinessReport } from "@ams/api-client";
import { allowlistHostFor, resolveApiBase } from "@/lib/api-base";
import { STORAGE_KEYS } from "@/constants/storage-keys";
import type {
  InvitedContest,
  ReadinessState,
  ReadinessStatus,
  SecurityScanSnapshot,
  ContestEntryState,
  ContestEntryPhase,
} from "./types";
import {
  PRACTICE_TICK_MS,
  isArchivedContest,
  isPracticeContest,
  practiceEntryState,
} from "./practice-card";
import { readinessStatusForOutcome } from "./readiness-status";

export { sessionPolicy };
export type { ReadinessCheck, ReadinessReport };

export const API_URL = resolveApiBase();

export const TELEMETRY_STALE_MS = 30_000;
export const DEFAULT_VERIFICATION_WINDOW_MINUTES = 20;
export const CAMERA_RETRY_DELAY_MS = 180;
export const CAMERA_START_TIMEOUT_MS = 6000;
export const READINESS_TIMEOUT_MS = {
  media: 2000,
  platform: 2500,
  process: 3500,
  network: 5000,
};

export const ACTIVE_SESSION_KEY = STORAGE_KEYS.ACTIVE_SESSION;
export const UNLOCKED_CONTESTS_KEY = STORAGE_KEYS.UNLOCKED_CONTESTS;

export const EMPTY_TELEMETRY = {
  platform: null,
  env: null,
  processes: null,
  network: null,
  lastScannedAt: null,
  isLoading: false,
  error: null,
  scanErrors: [],
};

// ── Contest list helpers ──────────────────────────────────────

export function mergeContestLists(
  primary: InvitedContest[],
  secondary: InvitedContest[]
): InvitedContest[] {
  const byId = new Map<string, InvitedContest>();
  for (const c of secondary) byId.set(c.id, c);
  for (const c of primary) byId.set(c.id, c);
  return Array.from(byId.values()).sort(
    (a, b) => new Date(a.start_at).getTime() - new Date(b.start_at).getTime()
  );
}

export function loadUnlockedContests(): InvitedContest[] {
  try {
    const raw = localStorage.getItem(UNLOCKED_CONTESTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as InvitedContest[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveUnlockedContests(list: InvitedContest[]) {
  localStorage.setItem(UNLOCKED_CONTESTS_KEY, JSON.stringify(list));
}

// ── Device identity ──────────────────────────────────────────

export function getOrCreateDeviceId() {
  const existing = localStorage.getItem(STORAGE_KEYS.DEVICE_ID);
  if (existing) return existing;
  const generated =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `device-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  localStorage.setItem(STORAGE_KEYS.DEVICE_ID, generated);
  return generated;
}

export function getNetworkProbeHost() {
  // Readiness uses a neutral connectivity canary so AMS service outages do not
  // look like local network failures.
  return "www.google.com";
}

/** See the note on the onboarding copy of this: `allowlistHostFor` throws
 * rather than falling back to `"localhost"`, which used to build a
 * loopback-only firewall and call it engaged. */
export function getNetworkLockdownAllowlistHost() {
  return allowlistHostFor(API_URL);
}

// ── Async helpers ─────────────────────────────────────────────

export function withUiTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise
      .then((value) => resolve(value))
      .catch(() => resolve(null))
      .finally(() => clearTimeout(timer));
  });
}

export { getBrowserMediaAvailability, getUserMediaWithTimeout } from "./media-availability";

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  ms = 8000
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isCameraReleaseRaceError(err: unknown) {
  const name = err instanceof DOMException ? err.name : "";
  const msg = err instanceof Error ? err.message : String(err);
  return (
    name === "NotReadableError" ||
    name === "AbortError" ||
    msg.includes("NotReadable") ||
    msg.includes("Abort") ||
    msg.toLowerCase().includes("busy")
  );
}

export function describeMediaError(err: unknown, kind: "camera" | "microphone") {
  const name = err instanceof DOMException ? err.name : err instanceof Error ? err.name : "";
  const message = err instanceof Error ? err.message : String(err);
  const text = `${name} ${message}`.toLowerCase();

  if (text.includes("notallowed") || text.includes("permission") || text.includes("denied")) {
    return `${kind === "camera" ? "Camera" : "Microphone"} permission denied`;
  }
  if (text.includes("notfound") || text.includes("no device") || text.includes("not found")) {
    return `No ${kind} found`;
  }
  if (text.includes("notreadable") || text.includes("abort") || text.includes("busy")) {
    return `${kind === "camera" ? "Camera" : "Microphone"} is busy or unavailable`;
  }
  return `${kind === "camera" ? "Camera" : "Microphone"} check failed`;
}

// ── Readiness helpers ─────────────────────────────────────────

export function statusFromReport(report: ReadinessReport, kind: string): ReadinessStatus {
  const check = report.checks.find((item) => item.kind === kind);
  // A check the report does not carry at all is not the same as one that ran
  // and warned: we cannot say the machine is clean, so this stays fail-closed.
  if (!check) return "fail";
  // Via the shared mapper rather than a second `=== "pass"` collapse. This path
  // kept its own three-way version after #38/#39/#40 fixed the other one, which
  // is why an advisory warn -- network lockdown on an unelevated Linux or
  // Windows build, the ordinary case -- painted red on the hub and told
  // candidates to fix something that was never going to stop them entering.
  return readinessCheckStatus(check);
}

export function readinessFromReport(report: ReadinessReport): ReadinessState {
  return {
    camera: statusFromReport(report, "camera"),
    mic: statusFromReport(report, "microphone"),
    network: statusFromReport(report, "network"),
    networkLockdown: statusFromReport(report, "network_lockdown"),
    keyboard: statusFromReport(report, "keyboard_lockdown"),
    restrictedApps: statusFromReport(report, "restricted_apps"),
    platform: statusFromReport(report, "platform"),
  };
}

export function readinessCheckStatus(check: ReadinessCheck): ReadinessStatus {
  return readinessStatusForOutcome(check.outcome);
}

export function readinessCheckCopy(kind: ReadinessCheck["kind"]) {
  switch (kind) {
    case "network":
      return { label: "Network connection", success: "Network ready", fail: "Network unavailable" };
    case "network_lockdown":
      return {
        label: "Network lockdown",
        success: "Egress can be restricted",
        // Says what is and is not wrong. The connection working while lockdown
        // does not is the common Linux case — the app runs unelevated so the
        // desktop session works at all — and a candidate told only "network
        // problem" cannot tell that from being offline.
        fail: "Your connection works, but egress cannot be restricted",
      };
    case "microphone":
      return { label: "Microphone", success: "Microphone ready", fail: "Microphone not available" };
    case "camera":
      return { label: "Camera", success: "Camera ready", fail: "Camera not available" };
    case "keyboard_lockdown":
      return {
        label: "Keyboard lockdown",
        success: "Keyboard lockdown ready",
        fail: "Keyboard lockdown unavailable",
      };
    case "restricted_apps":
      return {
        label: "Restricted apps",
        success: "No restricted apps found",
        fail: "Restricted app detected",
      };
    case "platform":
      return {
        label: "Platform compatibility",
        success: "Platform supported",
        fail: "Platform not supported",
      };
    case "contest_id":
      return { label: "Contest link", success: "Contest linked", fail: "Contest not linked" };
    case "device_id":
      return { label: "Device ID", success: "Device registered", fail: "Device not registered" };
    case "clock_integrity":
      return { label: "Clock check", success: "Clock in sync", fail: "Clock out of sync" };
    // Both are Windows-only entry checks. Without these cases the default
    // branch printed the raw `external_display` / `remote_server` identifiers
    // straight into the candidate's readiness list, next to sentence-case
    // labels — it read like a leaked internal, and neither name tells a
    // contestant what to actually do about it.
    case "external_display":
      return {
        label: "Extra monitors",
        success: "One display",
        fail: "Disconnect extra monitors",
      };
    case "remote_server":
      return {
        label: "Remote access",
        success: "No remote session",
        fail: "Close remote desktop software",
      };
    default:
      return { label: String(kind), success: "Check passed", fail: "Check failed" };
  }
}

export function toPreflightPolicyItem(check: ReadinessCheck, scope: "required" | "optional") {
  const copy = readinessCheckCopy(check.kind);
  const warningLabel = scope === "optional" ? "Optional warning" : "Warning";
  // The platform check reports UnsupportedPlatform both for a genuinely
  // unsupported OS and for Windows launched without Administrator rights. The
  // latter is recoverable in one click (the ResolveModal offers "Relaunch as
  // Administrator"), so surface it as "Administrator required" rather than the
  // dead-end "Platform not supported". Only the no-admin case carries an
  // admin-mentioning detail (see core-rs evaluate_requirement / Platform).
  const needsAdmin =
    check.kind === "platform" && (check.detail?.toLowerCase().includes("administrator") ?? false);
  const failCopy = needsAdmin ? "Administrator required" : copy.fail;
  // The display and remote-access probes say what they found ("2 displays
  // detected", "Close: TeamViewer"). That is the answer the candidate needs,
  // so it replaces the generic copy whenever the probe actually ran.
  const measured =
    (check.kind === "external_display" || check.kind === "remote_server") &&
    check.outcome !== "unknown" &&
    check.detail
      ? capitalize(check.detail)
      : null;
  const specific = measured ?? keyboardFailCopy(check);
  return {
    key: scope + "-" + check.kind,
    label: copy.label,
    status: readinessCheckStatus(check),
    successLabel: measured ?? copy.success,
    failLabel: specific ?? (check.outcome === "warn" ? warningLabel : failCopy),
  };
}

function capitalize(text: string) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// The keyboard check's detail carries the native method string, which says
// exactly what is missing. "Optional warning" told a macOS candidate nothing
// about the permission they could grant in ten seconds.
function keyboardFailCopy(check: ReadinessCheck): string | null {
  if (check.kind !== "keyboard_lockdown" || check.outcome === "pass" || !check.detail) {
    return null;
  }
  if (check.detail.includes("accessibility_denied")) return "Accessibility permission needed";
  if (check.detail.includes("input_monitoring_denied")) return "Input Monitoring permission needed";
  if (check.detail.includes("tap_create_failed")) return "Keyboard lockdown could not start";
  return null;
}

// ── Contest entry state ───────────────────────────────────────

export function formatDurationUntil(targetMs: number, now: number, elapsedLabel = "now") {
  const diff = targetMs - now;
  if (diff <= 0) return elapsedLabel;
  const minutes = Math.ceil(diff / 60000);
  if (minutes < 60) return minutes === 1 ? "1m" : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function formatStartsIn(startAt: string, now: number) {
  return formatDurationUntil(new Date(startAt).getTime(), now, "Starting now");
}

function formatContestDateTime(
  value: string | number,
  timezone: string | undefined,
  options: Intl.DateTimeFormatOptions
) {
  const date = new Date(value);
  const withTimezone = timezone ? { ...options, timeZone: timezone } : options;
  try {
    return dateTimeFormatter(withTimezone).format(date);
  } catch {
    return dateTimeFormatter(options).format(date);
  }
}

export function formatContestClock(value: string | number, timezone?: string) {
  return formatContestDateTime(value, timezone, {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

export function formatContestDateLabel(startAt: string, endAt: string, timezone?: string) {
  const startLabel = formatContestDateTime(startAt, timezone, { month: "short", day: "numeric" });
  const endLabel = formatContestDateTime(endAt, timezone, { month: "short", day: "numeric" });
  return startLabel === endLabel ? startLabel : `${startLabel} - ${endLabel}`;
}

export function getVerificationWindowMinutes(c: InvitedContest) {
  const value = c.verification_window_minutes;
  // 0 is the server's "no verification window": entry opens at the start.
  // Only a missing value falls back to the default.
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : DEFAULT_VERIFICATION_WINDOW_MINUTES;
}

export function getContestEntryState(c: InvitedContest, now: number): ContestEntryState {
  const status = String(c.status ?? "").toUpperCase();
  const start = new Date(c.start_at).getTime();
  const end = new Date(c.end_at).getTime();
  const verificationWindowMinutes = getVerificationWindowMinutes(c);

  const unavailable: ContestEntryState = {
    phase: "metadata_unavailable",
    canEnter: false,
    sessionType: "new",
    ctaLabel: "Unavailable",
    statusLabel: "TIMING UNAVAILABLE",
    timingLabel: "timing unavailable",
    actionHelper: "Contest timing unavailable. Refresh or contact support.",
    verificationOpensAt: "Unavailable",
    contestStartsAt: "Unavailable",
    contestEndsAt: "Unavailable",
    contestDateLabel: "Date unavailable",
    disabledTitle: "Contest timing metadata is unavailable",
  };

  // The API's fifth status. An archived contest is stopped, practice or not,
  // whatever its dates say: the server answers entry with "this contest has
  // ended". Read before the practice rule, which would offer it as startable.
  const archived = isArchivedContest(c);
  const closed = {
    phase: "ended",
    canEnter: false,
    sessionType: "resume",
    ctaLabel: "Ended",
    statusLabel: "ENDED",
    timingLabel: "closed",
    actionHelper: "This contest is closed. Entry is no longer available.",
    disabledTitle: "This contest has ended",
  } as const;

  // Before every time-based branch, including the metadata one — see
  // practice-card.ts for why.
  if (isPracticeContest(c) && !archived) return practiceEntryState();

  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start)
    return archived ? { ...unavailable, ...closed } : unavailable;

  const verificationOpen = start - verificationWindowMinutes * 60 * 1000;
  // Format all displayed times in the candidate's LOCAL timezone (no contest-tz
  // override), so they agree with the countdown driven by server time.
  const verificationOpensAt = formatContestClock(verificationOpen);
  const contestStartsAt = formatContestClock(c.start_at);
  const contestEndsAt = formatContestClock(c.end_at);
  const contestDateLabel = formatContestDateLabel(c.start_at, c.end_at);

  if (status === "DRAFT") {
    return {
      phase: "draft",
      canEnter: false,
      sessionType: "new",
      ctaLabel: "Draft",
      statusLabel: "DRAFT",
      timingLabel: "not published",
      actionHelper: "This contest is not published for contestants yet.",
      verificationOpensAt,
      contestStartsAt,
      contestEndsAt,
      contestDateLabel,
      disabledTitle: "This contest is still in draft",
    };
  }

  if (archived || status === "ENDED" || now >= end) {
    return {
      phase: "ended",
      canEnter: false,
      sessionType: "resume",
      ctaLabel: "Ended",
      statusLabel: "ENDED",
      timingLabel: `ended at ${contestEndsAt}`,
      actionHelper: `Contest ended at ${contestEndsAt}.`,
      verificationOpensAt,
      contestStartsAt,
      contestEndsAt,
      contestDateLabel,
      disabledTitle: "This contest has ended",
      ...(archived ? closed : null),
    };
  }

  // A missing/blank status is UNKNOWN — checked AFTER the time-based ENDED branch
  // above so an ended contest still surfaces its results CTA. For a live/upcoming
  // window we can't confirm eligibility, so show "unavailable" (refresh / contact
  // support), not a hard "blocked". A known-but-unhandled status falls through to
  // the blocked default below.
  if (!status) return unavailable;

  if (now < verificationOpen) {
    const opensIn = formatDurationUntil(verificationOpen, now);
    return {
      phase: "too_early",
      canEnter: false,
      sessionType: "new",
      ctaLabel: "Not open yet",
      statusLabel: "SCHEDULED",
      timingLabel: `verification opens in ${opensIn}`,
      actionHelper: `Verification opens at ${verificationOpensAt}.`,
      verificationOpensAt,
      contestStartsAt,
      contestEndsAt,
      contestDateLabel,
      disabledTitle: "Verification has not opened yet",
    };
  }

  if (now < start) {
    return {
      phase: "verification_open",
      canEnter: status === "SCHEDULED" || status === "ACTIVE",
      sessionType: "new",
      ctaLabel: "Begin Verification",
      statusLabel: "VERIFICATION OPEN",
      timingLabel: `contest starts in ${formatDurationUntil(start, now)}`,
      actionHelper: `Verification is open. Contest starts at ${contestStartsAt}.`,
      verificationOpensAt,
      contestStartsAt,
      contestEndsAt,
      contestDateLabel,
    };
  }

  if (status === "SCHEDULED" || status === "ACTIVE" || status === "RUNNING") {
    return {
      phase: "live",
      canEnter: true,
      sessionType: "resume",
      ctaLabel: "Enter Contest",
      statusLabel: "LIVE",
      timingLabel: "live now",
      actionHelper: `Contest is live until ${contestEndsAt}.`,
      verificationOpensAt,
      contestStartsAt,
      contestEndsAt,
      contestDateLabel,
    };
  }

  return {
    phase: "blocked",
    canEnter: false,
    sessionType: "new",
    ctaLabel: "Blocked",
    statusLabel: status || "BLOCKED",
    timingLabel: "entry unavailable",
    actionHelper: "Entry is unavailable for this contest. Refresh or contact support.",
    verificationOpensAt,
    contestStartsAt,
    contestEndsAt,
    contestDateLabel,
    disabledTitle: "This contest is not open for entry",
  };
}

export function getScheduledContestTickDelay(contest: InvitedContest, now: number) {
  if (isPracticeContest(contest)) return PRACTICE_TICK_MS;
  let nextTickAt = Math.ceil((now + 1) / 60000) * 60000;
  const start = new Date(contest.start_at).getTime();
  const end = new Date(contest.end_at).getTime();
  const windowOpen = start - getVerificationWindowMinutes(contest) * 60 * 1000;
  for (const boundary of [windowOpen, start, end]) {
    if (boundary > now && boundary < nextTickAt) nextTickAt = boundary;
  }
  return Math.max(1000, Math.min(nextTickAt - now, 60000));
}

// ── Theme ─────────────────────────────────────────────────────

// Compatibility keys for existing pages; the root Astryx theme owns values.
export function getThemeColors(_theme: "dark" | "light") {
  return {
    bg: "var(--color-background-body)",
    sidebarBg: "var(--color-background-body)",
    cardBg: "var(--color-background-card)",
    innerBg: "var(--color-background-surface)",
    border: "var(--color-border)",
    borderStrong: "var(--color-border-emphasized)",
    text: "var(--color-text-primary)",
    textMuted: "var(--color-text-secondary)",
    textMutedStrong: "var(--color-text-secondary)",
    accent: "var(--color-accent)",
    accentLight: "var(--color-accent-muted)",
    accentBorder: "var(--color-border-purple)",
    accentText: "var(--color-text-accent)",
    consoleText: "var(--color-text-secondary)",
    shadow: "var(--shadow-low)",
    shadowHover: "var(--shadow-med)",
    dot: "var(--color-success)",
  };
}

// ── Readiness scoring ─────────────────────────────────────────

export function calculateReadinessScore(r: ReadinessState) {
  let score = 100;
  const cameraOk = r.camera === "ok";
  const micOk = r.mic === "ok";
  const networkOk = r.network === "ok";
  const secureEnvOk = r.keyboard === "ok" && r.platform === "ok";

  if (!networkOk) score -= 30;
  if (!secureEnvOk) {
    const kbDeduct = r.keyboard !== "ok" ? 10 : 0;
    const platDeduct = r.platform !== "ok" ? 10 : 0;
    score -= kbDeduct + platDeduct;
  }

  if (!cameraOk && !micOk) {
    score -= 25;
  } else if (!cameraOk) {
    score -= 8;
  } else if (!micOk) {
    score -= 6;
  }

  return Math.max(10, Math.min(100, score));
}

export function getEstimatedTimeToReady(r: ReadinessState) {
  let time = 0;
  if (r.camera !== "ok") time += 45;
  if (r.mic !== "ok") time += 15;
  if (r.network !== "ok") time += 30;
  if (r.keyboard !== "ok") time += 60;
  return time;
}
