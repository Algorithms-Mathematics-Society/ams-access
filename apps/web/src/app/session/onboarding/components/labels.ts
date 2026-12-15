import { type ReadinessCheck, type ReadinessReport } from "@ams/api-client";
import { STAGES, type StageStatus } from "../support";

// ─── Readiness check-kind labels ──────────────────────────────────────────────
//
// Human-readable labels for the readiness check kinds, used when a blocked
// readiness report comes back from the Rust evaluator (`start_secure_session`
// returns Err(JSON-of-report) on a Blocked decision) so the candidate sees a
// clear message instead of a raw JSON blob or an "unknown" kind. The two
// Windows-only entry checks — `external_display` and `remote_server` — are
// included here so they render with a real label and their detail string.
export const CHECK_KIND_LABELS: Record<string, string> = {
  contest_id: "Contest link",
  device_id: "Device registration",
  camera: "Camera",
  microphone: "Microphone",
  network: "Network connection",
  network_lockdown: "Network restrictions",
  clock_integrity: "Device clock",
  keyboard_lockdown: "Keyboard lockdown",
  restricted_apps: "Restricted applications",
  platform: "Platform compatibility",
  external_display: "External display",
  remote_server: "Remote-desktop session",
};

export function checkKindLabel(kind: string): string {
  return CHECK_KIND_LABELS[kind] ?? kind;
}

// Tauri rejects Rust Result<_, String> commands with strings, not Error objects.
export function readinessErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return (
    message.trim() ||
    "Contest launch failed without an error description. Exit setup and retry. If it still fails, ask your invigilator for help."
  );
}

/**
 * Turn a Blocked `ReadinessReport` (the JSON string thrown by
 * `start_secure_session`) into a candidate-facing message. Each blocking check
 * is rendered as "<label> — <detail>" so the Windows-only `external_display` /
 * `remote_server` blocks surface their contract detail strings ("A second or
 * wireless display is connected…", "This machine is hosting a remote-desktop
 * session.") rather than an opaque code. Returns null when `raw` is not a
 * readiness report, so callers can fall back to the original error text.
 */
function blockingChecks(raw: string): ReadinessCheck[] {
  let report: ReadinessReport;
  try {
    report = JSON.parse(raw) as ReadinessReport;
  } catch {
    return [];
  }
  return report?.decision === "blocked" && Array.isArray(report.checks)
    ? report.checks.filter((c): c is ReadinessCheck => !!c && c.blocking === true)
    : [];
}

export function readinessBlockMessage(raw: string): string | null {
  const blocking = blockingChecks(raw);
  if (blocking.length === 0) return null;
  const lines = blocking.map((c) => {
    const label = checkKindLabel(c.kind);
    return c.detail ? `${label} \u2014 ${c.detail}` : label;
  });
  return `Your device isn't ready for a secured contest:\n${lines.join("\n")}`;
}

/** The kinds of the blocking checks in a Blocked report; empty for anything else. */
export function readinessBlockKinds(raw: string): string[] {
  return blockingChecks(raw).map((c) => c.kind);
}

// The setup stage (STAGES id) each blocking check kind re-tests at entry.
// Kinds no setup stage tests (clock, platform, remote desktop) get their own row.
export const BLOCKED_ROW: Record<string, number> = {
  external_display: 2,
  keyboard_lockdown: 3,
  restricted_apps: 5,
  camera: 6,
  microphone: 9,
  network: 10,
  network_lockdown: 10,
};

/** Setup results with every row the blocking report names marked failed, so
 * the review cannot say "Application Check: Ready" beside "OBS Studio is
 * running" (D-06). Reads the report's check kinds, never its wording. */
export function markBlockedChecks(
  results: Record<number, StageStatus>,
  kinds: string[]
): Record<number, StageStatus> {
  const next = { ...results };
  for (const kind of kinds) if (BLOCKED_ROW[kind]) next[BLOCKED_ROW[kind]] = "fail";
  return next;
}

// ─── Progress indicator labels ────────────────────────────────────────────────

// Friendly, de-jargoned names for each setup phase (the raw STAGES groups still
// drive logic elsewhere; this is display only).
export const PHASE_FRIENDLY_NAME: Record<string, string> = {
  "Workspace Lockdown": "Setting up your workspace",
  "System Checks": "Checking your device",
  "Media Setup": "Camera & microphone",
  "Identity Scan": "Quick identity check",
  Finalizing: "Finishing up",
};

// Contiguous runs of the same group, in stage order — the candidate-facing "phases".
export function computePhases(): { group: string; start: number; end: number }[] {
  const phases: { group: string; start: number; end: number }[] = [];
  for (const s of STAGES) {
    const last = phases[phases.length - 1];
    if (last && last.group === s.group) {
      last.end = s.id;
    } else {
      phases.push({ group: s.group, start: s.id, end: s.id });
    }
  }
  return phases;
}
