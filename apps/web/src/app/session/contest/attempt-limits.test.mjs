import test from "node:test";
import assert from "node:assert/strict";

import {
  MAX_CASE_CHARS,
  MAX_SOURCE_CHARS,
  attemptLimitError,
  runCooldownMessage,
} from "./attempt-limits.ts";

test("code within the limits passes", () => {
  assert.equal(attemptLimitError("int main() {}"), null);
  assert.equal(attemptLimitError("x".repeat(MAX_SOURCE_CHARS), [{ input: "1" }]), null);
});

test("empty or whitespace-only code is refused", () => {
  assert.match(attemptLimitError(""), /empty/);
  assert.match(attemptLimitError("  \n\t"), /empty/);
});

test("code over the server's limit is refused", () => {
  assert.match(attemptLimitError("x".repeat(MAX_SOURCE_CHARS + 1)), /too large/);
});

test("too many custom cases are refused", () => {
  const cases = Array.from({ length: 21 }, () => ({ input: "1" }));
  assert.match(attemptLimitError("code", cases), /20 cases/);
});

test("an oversized custom input or expected output is refused", () => {
  const big = "x".repeat(MAX_CASE_CHARS + 1);
  assert.match(attemptLimitError("code", [{ input: big }]), /per case/);
  assert.match(attemptLimitError("code", [{ input: "1", expected: big }]), /per case/);
});

test("the run cooldown counts down and names the burst limit", () => {
  assert.equal(
    runCooldownMessage("RUN_LIMIT", 300),
    "Run limit reached (30 runs per 5 minutes). You can run again within 5:00."
  );
  assert.match(runCooldownMessage("RUN_LIMIT", 61), /within 1:01\./);
  assert.equal(runCooldownMessage("COOLDOWN", 7), "Please wait 7s before running again.");
  assert.equal(runCooldownMessage("COOLDOWN", 0.2), "Please wait 1s before running again.");
});

// The room's own countdown, with its state as a plain object.
import ts from "typescript";
import { roomSource } from "./room-source.mjs";

function cooldown() {
  const room = roomSource();
  const start = room.indexOf("const until = performance.now()");
  const body = room.slice(start, room.indexOf("} else if", start));
  const s = { now: 0, slices: { all: { error: null }, custom: { error: null } }, tick: null };
  new Function(
    "caught",
    "mode",
    "performance",
    "setInterval",
    "clearInterval",
    "runVisitRef",
    "setRunSlices",
    "patchRun",
    "runCooldownMessage",
    `const runVisit = runVisitRef.current; ${ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText}`
  )(
    { retryAfterSeconds: 5, code: "COOLDOWN" },
    "all",
    { now: () => s.now },
    (tick) => ((s.tick = tick), 1),
    () => (s.tick = null),
    (s.visit = { current: 1 }),
    (update) => (s.slices = update(s.slices)),
    (mode, patch) => (s.slices = { ...s.slices, [mode]: { ...s.slices[mode], ...patch } }),
    runCooldownMessage
  );
  s.after = (ms) => ((s.now += ms), s.tick?.());
  return s;
}

test("the wait before the next run counts down and goes", () => {
  const s = cooldown();
  assert.match(s.slices.all.error, /wait 5s/);
  s.after(1000);
  assert.match(s.slices.all.error, /wait 4s/);
  s.after(4000);
  assert.deepEqual([s.slices.all.error, s.tick], [null, null]);
});

test("a run on another problem takes the wait away, and nothing newer", () => {
  const s = cooldown();
  s.visit.current += 1;
  s.after(1000);
  assert.deepEqual([s.slices.all.error, s.tick], [null, null]);

  const same = cooldown();
  same.visit.current += 1;
  same.slices = { ...same.slices, all: { error: "The judge is temporarily unavailable." } };
  same.after(1000);
  assert.equal(same.slices.all.error, "The judge is temporarily unavailable.");
});
