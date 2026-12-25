import { sessionPolicy, type CheckKind, type ReadinessReport } from "@ams/api-client";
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
