// "Must fix" is for a check that keeps the student out, "Warning" for one that
// does not. Both mistakes matter, so both directions are here.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkBlocksEntry, contestMayAllow } from "./readiness-blocking.ts";

// Written by core-rs itself, see policy-parity.test.mjs in @ams/api-client.
const rules = JSON.parse(
  readFileSync(new URL("../../../../../../packages/policy-fixtures.json", import.meta.url), "utf8")
);
const KINDS = {
  camera: "camera",
  mic: "microphone",
  network: "network",
  networkLockdown: "network_lockdown",
  keyboard: "keyboard_lockdown",
  restrictedApps: "restricted_apps",
  platform: "platform",
};
const reportWith = (kind, check, policy_profile = "strict_contest") => ({
  policy_profile,
  checks: [{ kind, outcome: "pass", ...check }],
});

test("a contest's report decides by its own severity, whatever its result was", () => {
  for (const [key, kind] of Object.entries(KINDS))
    for (const platform of ["windows", "macos", "linux", undefined]) {
      const block = reportWith(kind, { required: true, severity: "block" });
      assert.equal(checkBlocksEntry(key, block, platform), true, `${key} on ${platform}`);
      const warning = reportWith(kind, { required: false, severity: "warning" });
      assert.equal(checkBlocksEntry(key, warning, platform), false, `${key} on ${platform}`);
    }
  // The gate said no: nothing may call that a warning.
  const refused = reportWith("camera", { required: false, severity: "warning", blocking: true });
  assert.equal(checkBlocksEntry("camera", refused, "linux"), true);
});

test("Home's own report blocks where it says so, and its warnings are not a contest's", () => {
  const baseline = (key, platform) => {
    const check = rules[`internal_pilot/${platform}`][KINDS[key]];
    return checkBlocksEntry(key, reportWith(KINDS[key], check, "internal_pilot"), platform);
  };
  // Advisory in a contest as well: the reported cases.
  for (const platform of ["windows", "macos", "linux"])
    assert.equal(baseline("mic", platform), false, platform);
  assert.equal(baseline("camera", "linux"), false);
  assert.equal(baseline("keyboard", "macos"), false);
  // Only a warning in that report, and a contest does not let the student in.
  for (const platform of ["windows", "macos", "linux"])
    assert.equal(baseline("restrictedApps", platform), true, platform);
  assert.equal(baseline("camera", "windows_no_firewall"), true);
  // A block in that report as well.
  assert.equal(baseline("camera", "macos"), true);
});

test("without a report the contest rules of the platform decide, as core-rs has them", () => {
  const platforms = Object.keys(rules)
    .filter((name) => name.startsWith("strict_contest/") && !name.endsWith("/none"))
    .map((name) => name.split("/")[1]);
  assert.ok(platforms.length >= 6);
  for (const platform of platforms)
    for (const [key, kind] of Object.entries(KINDS)) {
      const { required, severity } = rules[`strict_contest/${platform}`][kind];
      const blocks = required && severity === "block";
      for (const report of [null, undefined, { checks: [] }])
        assert.equal(checkBlocksEntry(key, report, platform), blocks, `${key} on ${platform}`);
    }
});

test("the cases a student meets", () => {
  const answers = (platform) =>
    Object.keys(KINDS).filter((key) => checkBlocksEntry(key, null, platform));
  assert.deepEqual(answers("linux"), ["restrictedApps", "platform"]);
  assert.deepEqual(answers("macos"), ["camera", "restrictedApps", "platform"]);
  assert.deepEqual(answers("windows_no_firewall"), ["camera", "keyboard", "restrictedApps"]);
});

test("on an unknown platform a check that blocks anywhere is not called a warning", () => {
  for (const platform of [undefined, null, "", "plan9"]) {
    for (const key of ["camera", "keyboard", "restrictedApps", "platform", "something new"])
      assert.equal(checkBlocksEntry(key, null, platform), true, `${key} on ${platform}`);
    // No platform has these as a condition.
    for (const key of ["mic", "network", "networkLockdown"])
      assert.equal(checkBlocksEntry(key, null, platform), false, `${key} on ${platform}`);
  }
});

test("only what a contest can set differently may be allowed, as the policy code has it", () => {
  const kinds = Object.keys(rules["strict_contest/windows"]);
  assert.deepEqual(kinds.filter(contestMayAllow).sort(), ["external_display", "remote_server"]);
  // None of them has a row on Home, so its guide and Settings never speak of one.
  assert.deepEqual(Object.values(KINDS).filter(contestMayAllow), []);
});
