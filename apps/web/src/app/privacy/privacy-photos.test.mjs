// The policy must describe the photos the app really sends. If the cadence or
// the kinds of photo change, this fails until the policy text is updated too.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { INTERVAL_MS } from "../../lib/identity-photo.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/g, " ");
const policy = read("./page.tsx");

test("the policy says session photos are uploaded, and when", () => {
  assert.match(policy, /Photos during a proctored session are uploaded/);
  assert.equal(INTERVAL_MS, 2 * 60 * 1000);
  assert.match(policy, /About every two minutes while the contest is open/);
  assert.match(read("../../lib/identity-photo.ts"), /PhotoKind = "entry" \| "interval" \| "exit"/);
  assert.match(policy, /When you enter the session/);
  assert.match(policy, /When you finish and leave the session/);
});

test("only the calibration snapshot is described as never uploaded", () => {
  assert.equal(policy.match(/never uploaded/g).length, 1);
  assert.match(policy, /During face calibration.*never uploaded to us/);
});

test("the policy names what the app adds to a sign-in help request", () => {
  assert.match(
    policy,
    /app version, the time on your computer, the result of your last sign-in attempt, OS/
  );
});
