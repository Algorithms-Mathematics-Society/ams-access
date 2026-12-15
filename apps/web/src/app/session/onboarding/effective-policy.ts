import {
  applyLockdownConfig,
  applyOrganizerOverrides,
  strictContestPolicy,
  type OrganizerOverride,
  type SessionPolicy,
} from "@ams/api-client";

type LockdownConfig = Parameters<typeof applyLockdownConfig>[1];

/** Resolve the policy used by policy-dependent readiness stages.
 * Practice has no contest record, so it uses the platform baseline directly. */
export function effectiveReadinessPolicy(input: {
  dryRun: boolean;
  nativeAvailable: boolean;
  platform: string | null;
  hasContest: boolean;
  lockdown: LockdownConfig;
  overrides: readonly OrganizerOverride[];
  /** `serverNow()`. Grant expiry is in server time, never the device clock. */
  nowMs: number;
}): SessionPolicy | null {
  if (input.nativeAvailable && !input.platform) return null;
  const baseline = strictContestPolicy(input.platform ?? undefined);
  if (input.dryRun) return baseline;
  if (!input.hasContest) return null;
  return contestPolicy(input.platform ?? undefined, input.lockdown, input.overrides, input.nowMs);
}

/** The contest's policy: its lockdown choices, then the organizer grants still
 * live at `nowMs` (`serverNow()`), so a grant kept from an earlier fetch that
 * has expired since is not honoured. */
export function contestPolicy(
  platform: string | undefined,
  lockdown: LockdownConfig,
  overrides: readonly OrganizerOverride[],
  nowMs: number
): SessionPolicy {
  return applyOrganizerOverrides(
    applyLockdownConfig(strictContestPolicy(platform), lockdown),
    overrides.filter((grant) => grant.expires_at_ms > nowMs)
  );
}
