import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const SCRIPT = path.join(import.meta.dirname, "restore-network.sh");

/** The script with stand-ins that write down how they were called. */
function restore(args, { done = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-restore-"));
  const calls = path.join(dir, "calls");
  const standIn = path.join(dir, "stand-in");
  writeFileSync(calls, "");
  writeFileSync(standIn, `#!/bin/sh\necho "$*" >>"${calls}"\nexit 1\n`, { mode: 0o755 });
  if (done) writeFileSync(path.join(dir, "done"), "");
  const env = { ...process.env, PFCTL: standIn, LAUNCHCTL: standIn };
  const { status } = spawnSync("sh", [SCRIPT, ...args(dir)], { env });
  return {
    status,
    calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean),
    left: (name) => existsSync(path.join(dir, name)),
  };
}

const EVERYTHING = [
  "bootout system/com.ams.access.networkhelper",
  "-a com.apple/amsaccess.proctor -F all",
  "-d",
];

test("restores at once, even when every command fails", () => {
  const { status, calls } = restore(() => ["now"]);
  assert.equal(status, 0);
  assert.deepEqual(calls, EVERYTHING);
});

test("restores by itself when the time is up", () => {
  const { calls, left } = restore((dir) => ["after", "1", dir]);
  assert.deepEqual(calls, EVERYTHING);
  assert.ok(left("pid") && left("fired"));
});

test("does nothing when the test finished in time", () => {
  const { status, calls, left } = restore((dir) => ["after", "30", dir], { done: true });
  assert.equal(status, 0);
  assert.deepEqual(calls, []);
  assert.ok(!left("fired"));
});

test("a wrong call is refused", () => {
  assert.equal(restore(() => []).status, 2);
});
