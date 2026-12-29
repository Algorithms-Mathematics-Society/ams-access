import type { CheckKind, FailureReasonCode } from "@ams/api-client";
import { CLIENT_VERSION, request } from "@/lib/proctor-api";
import { getOrCreateDeviceId } from "./support";

/** The check that stops the candidate, as the report of the last step names it. */
export type StoppedCheck = {
  check: CheckKind;
  reason: FailureReasonCode;
  detail: string;
};

/** The first try, and one more with a later question of the waiver watch. */
const TRIES = 4;
const WAIT_MS = 10_000;

/** Tries left per report. Nothing left: the server has it, or it cannot take it. */
const left = new Map<string, number>();

/** Setup starts again: what stops it then is news. */
export function forgetStoppedReports(): void {
  left.clear();
}

/** The name that the desktop side gives the system in the report of the last step. */
function osName(): string {
  const platform = typeof navigator === "undefined" ? "" : navigator.platform;
  if (/^win/i.test(platform)) return "windows";
  if (/^mac/i.test(platform)) return "macos";
  return /^linux/i.test(platform) ? "linux" : platform;
}

/**
 * A step of setup stops the candidate and only the invigilator can help: the
 * console gets the readiness report that otherwise comes at the last step, so
 * that the check can be permitted there. Once for each check and reason. The
 * report of the last step comes later and takes its place. Setup never waits for this.
 */
export async function reportStopped(contestId: string, stopped: StoppedCheck): Promise<void> {
  const { check: kind, reason, detail } = stopped;
  const key = JSON.stringify([contestId, kind, reason, detail]);
  const tries = left.get(key) ?? TRIES;
  if (tries <= 0) return;
  // Taken before the request, so that a second call cannot send it again meanwhile.
  left.set(key, 0);
  const check = {
    kind,
    required: true,
    severity: "block",
    outcome: "fail",
    blocking: true,
    organizer_override_allowed: true,
    reason,
    recovery_actions: ["contact_organizer"],
    detail,
  };
  const device = getOrCreateDeviceId();
  try {
    await request(
      "POST",
      `/participant/contests/${encodeURIComponent(contestId)}/readiness-reports`,
      {
        contest_uid: contestId,
        device_fingerprint: device,
        passed: false,
        failed_checks: [kind],
        unsupported_checks: [],
        os_name: osName(),
        app_version: CLIENT_VERSION,
        report: {
          contest_id: contestId,
          device_id: device,
          policy_profile: "strict_contest",
          decision: "blocked",
          checks: [check],
          required_checks: [check],
          optional_checks: [],
          blocking_reasons: [reason],
          generated_at_ms: Date.now(),
        },
      },
      WAIT_MS
    );
  } catch (error) {
    const status = (error as { status?: number } | null)?.status ?? 0;
    // No connection or a busy server: once more, later. A refusal stays one.
    if (status === 0 || status === 429 || status >= 500) left.set(key, tries - 1);
  }
}
