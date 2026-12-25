import test from "node:test";
import assert from "node:assert/strict";
import { setupProgress, setupPhase, waitsForStart } from "./progress-state.ts";

const passed = count => Object.fromEntries(Array.from({ length: count }, (_, i) => [i + 1, "pass"]));

test("completed progress advances with each real step and leaves secure entry pending", () => {
  for (let step = 1; step <= 13; step++) {
    assert.deepEqual(setupProgress(step, passed(step - 1), 13), { step, completed: step - 1 });
  }
});
test("a retry ignores stored results for the current and future steps", () => {
  assert.deepEqual(setupProgress(4, passed(12), 13), { step: 4, completed: 3 });
  assert.equal(setupPhase({ start: 4, end: 6 }, 4, passed(12)).label, "In progress");
  assert.equal(setupPhase({ start: 7, end: 7 }, 4, passed(12)).label, "Upcoming");
});
test("returning from entry to review does not count a previous review as completed", () => {
  assert.equal(setupProgress(12, passed(12), 13).completed, 11);
});
test("warnings count as completed steps and remain visible in the active phase", () => {
  const results = { 1: "warn", 2: "pass" };
  assert.equal(setupProgress(3, results, 13).completed, 2);
  assert.deepEqual(setupPhase({ start: 1, end: 3 }, 3, results), {
    active: true, label: "In progress · warning recorded", variant: "warning",
  });
  assert.equal(setupPhase({ start: 1, end: 3 }, 4, { ...results, 3: "pass" }).label, "Complete with warnings");
});
test("failed or missing checks are not invented completion", () => {
  assert.equal(setupProgress(4, { 1: "fail", 2: "pending", 3: "checking" }, 13).completed, 0);
  assert.equal(setupPhase({ start: 1, end: 3 }, 4, { 1: "fail", 2: "pass", 3: "pass" }).label, "Must fix");
  assert.equal(setupPhase({ start: 1, end: 3 }, 4, { 1: "pass" }).label, "Not fully checked");
});
test("a policy block is shown on the current phase even when earlier checks passed", () => {
  assert.deepEqual(setupPhase({ start: 11, end: 13 }, 12, passed(12), true), {
    active: true, label: "Must fix", variant: "error",
  });
  assert.equal(setupPhase({ start: 1, end: 3 }, 12, passed(12), true).label, "Complete");
});
test("stale future failures and warnings do not mark upcoming phases", () => {
  assert.equal(setupPhase({ start: 8, end: 9 }, 4, { 8: "fail", 9: "warn" }).label, "Upcoming");
});
test("presentation derivation never mutates stored check results", () => {
  const results = Object.freeze({ ...passed(12), 5: "warn" });
  setupProgress(4, results, 13);
  setupPhase({ start: 4, end: 6 }, 4, results);
  assert.equal(results[5], "warn");
  assert.equal(Object.keys(results).length, 12);
});

const atTheStart = { ready: true, practice: false, blocked: false, waitMs: 60_000, results: passed(11), checks: 10 };
test("all checks done: the wait for the start is full, and the last phase says what it waits for", () => {
  assert.equal(waitsForStart(atTheStart), true);
  assert.deepEqual(setupProgress(12, passed(11), 12, true), { step: 12, completed: 12 });
  assert.deepEqual(setupPhase({ start: 10, end: 12 }, 12, passed(11), false, true), {
    active: true, label: "Waiting for the start", variant: "accent",
  });
  assert.equal(setupPhase({ start: 1, end: 3 }, 12, passed(11), false, true).label, "Complete");
});
test("a check that ended with a warning is done, and its phase keeps the warning", () => {
  const results = { ...passed(11), 2: "warn", 10: "warn" };
  assert.equal(waitsForStart({ ...atTheStart, results }), true);
  assert.equal(setupPhase({ start: 1, end: 3 }, 12, results, false, true).label, "Complete with warnings");
  assert.deepEqual(setupPhase({ start: 10, end: 12 }, 12, results, false, true), {
    active: true, label: "Waiting for the start · warning recorded", variant: "warning",
  });
});
test("nothing says that all is done before it is", () => {
  const { 4: _, ...notRun } = passed(11);
  for (const [why, change] of Object.entries({
    "not ready yet": { ready: false },
    "a practice run": { practice: true },
    "entry is blocked": { blocked: true },
    "the contest has started": { waitMs: 0 },
    "a check did not run": { results: notRun },
    "no check ran": { results: {} },
    "a check still runs": { results: { ...passed(11), 10: "checking" } },
    "a check failed": { results: { ...passed(11), 10: "fail" } },
  }))
    assert.equal(waitsForStart({ ...atTheStart, ...change }), false, why);
  // The review is no check: some ways to the wait go past it.
  assert.equal(waitsForStart({ ...atTheStart, results: passed(10) }), true);
});
test("a contest that ended or moved is no task for the student", () => {
  const last = { start: 10, end: 12 };
  assert.deepEqual(setupPhase(last, 11, passed(10), "contest"), {
    active: true, label: "Cannot continue", variant: "error",
  });
  assert.equal(setupPhase(last, 11, passed(10), true).label, "Must fix");
  assert.equal(setupPhase({ start: 1, end: 3 }, 11, passed(10), "contest").label, "Complete");
});
