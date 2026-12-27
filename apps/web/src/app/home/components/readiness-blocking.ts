import {
  applyLockdownConfig,
  sessionPolicy,
  type CheckKind,
  type LockdownConfig,
  type LockdownPolicy,
  type ReadinessReport,
} from "@ams/api-client";
import type { ReadinessState } from "./types";

export const CHECK_KINDS: Record<keyof ReadinessState, CheckKind> = {
  camera: "camera",
  mic: "microphone",
  network: "network",
  networkLockdown: "network_lockdown",
  keyboard: "keyboard_lockdown",
  restrictedApps: "restricted_apps",
  platform: "platform",
};

/**
 * Whether a problem with this check keeps the student out: "Must fix", or only
 * "Warning". For the words on the screen; nothing is decided or stored by it.
 *
 * A stored "fail" does not say this. A test in Settings, a later scan, and a
 * scan that broke off set it for checks that are advisory as well.
 *
 * The report's own check answers when it blocks, and when the report was made
 * with a contest's policy, which also knows what staff permitted. The report Home
 * makes by itself has the practice-like baseline, where nearly everything is a
 * warning, also what a contest refuses. So a warning from that one, or no check
 * at all, leaves it to the rules for a contest on this platform (`sessionPolicy`,
 * the mirror of core-rs), and on an unknown platform to the strictest of them:
 * what may block is not called a warning.
 */
export function checkBlocksEntry(
  /** A row on Home, or a check as the report names it. */
  key: string,
  report: Pick<ReadinessReport, "checks" | "policy_profile"> | null | undefined,
  platform: string | null | undefined
): boolean {
  const kind = CHECK_KINDS[key as keyof ReadinessState] ?? key;
  const reported = report?.checks.find((check) => check.kind === kind);
  if (reported?.blocking || (reported?.required && reported.severity === "block")) return true;
  if (reported && report?.policy_profile === "strict_contest") return false;
  const known = platform && /^(windows|macos|linux)/i.test(platform);
  return (known ? [platform] : ["windows", "macos", "linux"]).some((name) => {
    const rule = sessionPolicy("strict_contest", name).checks.find((check) => check.kind === kind);
    return !rule || (rule.required && rule.severity === "block");
  });
}

/** The settings with which a contest changes what a check does. The type finds
 * them, so the build stops until a new one is named below as well. */
type CheckSetting = {
  [K in keyof LockdownConfig]-?: NonNullable<LockdownConfig[K]> extends LockdownPolicy ? K : never;
}[keyof LockdownConfig];
const MOST_ALLOWED: Required<Pick<LockdownConfig, CheckSetting>> = {
  display_policy: "warn",
  remote_access_policy: "warn",
};

/**
 * Whether a contest can be set to let the student in with this. Home belongs to
 * no contest and cannot know, so it says neither "Must fix" nor "Warning".
 *
 * A waiver is not meant: staff can give one for nearly every check, after they
 * looked at the student's case, and until then the check has to be fixed.
 */
export function contestMayAllow(kind: CheckKind): boolean {
  const check = {
    kind,
    required: true,
    severity: "block" as const,
    organizer_override_allowed: false,
  };
  const policy = applyLockdownConfig({ profile: "strict_contest", checks: [check] }, MOST_ALLOWED);
  return policy.checks.some((item) => item.kind === kind && item.severity !== "block");
}
