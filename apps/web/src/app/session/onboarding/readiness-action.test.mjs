import assert from "node:assert/strict";
import test from "node:test";

import { clockMayBeWrong, readinessAction } from "./readiness-action.ts";
import { effectiveReadinessPolicy } from "./effective-policy.ts";

const requirement = (overrides = {}) => ({
  kind: "camera",
  required: true,
  severity: "block",
  organizer_override_allowed: true,
  unsupported_severity: "block",
  ...overrides,
});

const policy = (...checks) => ({ profile: "strict_contest", checks });

test("waits until the effective policy contains the requested check", () => {
  assert.deepEqual(readinessAction(null, "camera", "failure"), {
    decision: "pending",
    requirement: null,
  });
  assert.equal(readinessAction(policy(), "camera", "failure").decision, "pending");
});

test("a passing observation proceeds regardless of a blocking requirement", () => {
  assert.equal(readinessAction(policy(requirement()), "camera", "pass").decision, "pass");
});

test("required blocking failures and unavailable probes hold entry", () => {
  const strict = policy(requirement());
  assert.equal(readinessAction(strict, "camera", "failure").decision, "block");
  assert.equal(readinessAction(strict, "camera", "probe_unavailable").decision, "block");
});

test("advisory failures and unavailable probes preserve a warning path", () => {
  const advisory = policy(requirement({ required: false, severity: "warning" }));
  assert.equal(readinessAction(advisory, "camera", "failure").decision, "warn");
  assert.equal(readinessAction(advisory, "camera", "probe_unavailable").decision, "warn");
});

test("required checks with non-blocking severity still warn", () => {
  const configuredWarning = policy(requirement({ severity: "warning" }));
  assert.equal(readinessAction(configuredWarning, "camera", "failure").decision, "warn");
});

test("unsupported observations use unsupported severity independently", () => {
  const strict = policy(requirement({ severity: "warning", unsupported_severity: "block" }));
  assert.equal(readinessAction(strict, "camera", "failure").decision, "warn");
  assert.equal(readinessAction(strict, "camera", "unsupported").decision, "block");

  const defaultWarning = policy(requirement({ unsupported_severity: undefined }));
  assert.equal(readinessAction(defaultWarning, "camera", "unsupported").decision, "warn");
});

test("the last requirement wins, matching core policy merge and organizer overrides", () => {
  const base = requirement();
  const override = requirement({ required: false, severity: "warning" });
  const result = readinessAction(policy(base, override), "camera", "failure");
  assert.equal(result.decision, "warn");
  assert.equal(result.requirement, override);
});

test("practice without a contest receives the platform baseline policy", () => {
  const practice = effectiveReadinessPolicy({
    dryRun: true,
    nativeAvailable: true,
    platform: "linux",
    hasContest: false,
    lockdown: null,
    overrides: [],
  });
  assert.equal(practice?.profile, "strict_contest");
  assert.ok(practice?.checks.some((check) => check.kind === "external_display"));
  assert.ok(practice?.checks.some((check) => check.kind === "camera"));
});

test("a wrong clock stops setup only where the launch would stop for it", () => {
  const clock = { check_kind: "clock_integrity", expires_at_ms: 2_000, issued_by: "organizer" };
  for (const platform of ["windows_no_firewall", "macos", "linux"]) {
    const passes = (dryRun, overrides = []) =>
      clockMayBeWrong(
        dryRun,
        effectiveReadinessPolicy({
          dryRun,
          nativeAvailable: true,
          platform,
          hasContest: !dryRun,
          lockdown: null,
          overrides,
          nowMs: 1_000,
        })
      );
    assert.equal(passes(true), true, "practice has no launch, and nobody who can permit it");
    assert.equal(passes(false), false);
    assert.equal(passes(false, [clock]), true, "permitted for this student");
  }
  const advisory = policy(requirement({ kind: "clock_integrity", severity: "warning" }));
  assert.equal(clockMayBeWrong(false, advisory), true, "a contest that only warns");
  assert.equal(clockMayBeWrong(false, null), false, "not known yet");
});

test("native practice waits for platform while browser practice can use baseline", () => {
  const input = { dryRun: true, platform: null, hasContest: false, lockdown: null, overrides: [] };
  assert.equal(effectiveReadinessPolicy({ ...input, nativeAvailable: true }), null);
  assert.ok(effectiveReadinessPolicy({ ...input, nativeAvailable: false }));
});

// A-03. GET /participant/contests/{uid}/overrides returns only the grants that
// are live by the server clock, with expires_at_ms in server epoch ms. Judging
// expiry again on the device clock dropped a live waiver on any device whose
// clock runs ahead, which is the very device a clock_integrity waiver is for.
test("a live clock_integrity waiver reaches a device whose clock is 3 hours ahead", async (t) => {
  const { fetchOrganizerOverrides, applyOrganizerOverrides, sessionPolicy } =
    await import("@ams/api-client");
  const serverNowMs = Date.parse("2026-12-15T09:45:00Z");
  t.mock.method(Date, "now", () => serverNowMs + 3 * 3600_000);
  const grant = {
    check_kind: "clock_integrity",
    expires_at_ms: serverNowMs + 59 * 60_000,
    issued_by: "organizer",
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(JSON.stringify([grant]), { status: 200 })
  );

  const overrides = await fetchOrganizerOverrides("https://api.example.test", "c", "d", "token");
  assert.deepEqual(
    overrides.map((o) => o.check_kind),
    ["clock_integrity"],
    "the server says this grant is in force"
  );
  const waived = applyOrganizerOverrides(sessionPolicy("strict_contest", "linux"), overrides);
  assert.equal(waived.checks.filter((c) => c.kind === "clock_integrity").at(-1).required, false);

  // Between fetches the policy stages measure expiry on the server's clock.
  const input = {
    dryRun: false,
    nativeAvailable: true,
    platform: "linux",
    hasContest: true,
    lockdown: null,
    overrides,
  };
  const last = (nowMs) =>
    effectiveReadinessPolicy({ ...input, nowMs })
      .checks.filter((c) => c.kind === "clock_integrity")
      .at(-1);
  assert.equal(last(serverNowMs).required, false, "live by server time, whatever the device says");
  assert.equal(last(grant.expires_at_ms + 1).required, true, "expired by server time");
});

test("the fetch still refuses malformed and non-waivable grants", async (t) => {
  const { fetchOrganizerOverrides } = await import("@ams/api-client");
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify([
          { check_kind: "contest_id", expires_at_ms: Date.now() + 60_000 },
          { check_kind: "camera" },
          { check_kind: "not_a_check", expires_at_ms: Date.now() + 60_000 },
          null,
          { check_kind: "camera", expires_at_ms: Date.now() + 60_000 },
        ]),
        { status: 200 }
      )
  );
  const overrides = await fetchOrganizerOverrides("https://api.example.test", "c", "d", "token");
  assert.equal(overrides.length, 1);
  assert.equal(overrides[0].check_kind, "camera");
});

test("setup never judges a waiver's expiry on the device clock", async () => {
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
  const policy = readFileSync(new URL("./effective-policy.ts", import.meta.url), "utf8");
  assert.doesNotMatch(page, /expires_at_ms > Date\.now\(\)/);
  assert.doesNotMatch(policy, /Date\.now\(\)/);
  assert.match(page, /nowMs: serverNow\(\)/);
});

// A-03 follow-up. The final gate re-fetches grants; when that refresh fails
// or times out it keeps the list loaded earlier. A grant from that list may
// have expired since, by the server's clock, and must not waive the check.
test("the final gate honours only grants live by server time at the gate", async (t) => {
  const policyModule = await import("./effective-policy.ts");
  const serverNowMs = Date.parse("2026-12-15T09:45:00Z");
  const kept = [
    { check_kind: "clock_integrity", expires_at_ms: serverNowMs - 1, issued_by: "organizer" },
    { check_kind: "camera", expires_at_ms: serverNowMs + 60_000, issued_by: "organizer" },
  ];
  const required = (policy, kind) => policy.checks.filter((c) => c.kind === kind).at(-1).required;
  // Whatever the device clock says, behind or ahead.
  for (const deviceNow of [serverNowMs - 3 * 3600_000, serverNowMs + 3 * 3600_000]) {
    t.mock.method(Date, "now", () => deviceNow);
    const policy = policyModule.contestPolicy?.("linux", null, kept, serverNowMs);
    assert.ok(policy, "the final gate builds its policy through effective-policy.ts");
    assert.equal(required(policy, "clock_integrity"), true, "expired since the fetch: not applied");
    assert.equal(required(policy, "camera"), false, "still live by server time: applied");
    t.mock.restoreAll();
  }
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
  assert.match(
    page,
    /contestPolicy\(\s*devicePlatform,\s*lockdownConfig,\s*liveOverrides \?\? \[\],\s*serverNow\(\)\s*\)/
  );
});
