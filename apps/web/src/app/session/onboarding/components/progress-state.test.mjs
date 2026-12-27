import test from "node:test";
import assert from "node:assert/strict";
import { blockedMessage, WINDOW_UNREAD_MESSAGE } from "../entry-gate.ts";
import { entryBlock, setupProgress, setupPhase, waitsForStart } from "./progress-state.ts";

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
  assert.deepEqual(setupPhase({ start: 11, end: 13 }, 12, passed(12), "device"), {
    active: true, label: "Must fix", variant: "error",
  });
  assert.equal(setupPhase({ start: 1, end: 3 }, 12, passed(12), "device").label, "Complete");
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
  assert.deepEqual(setupPhase({ start: 10, end: 12 }, 12, passed(11), null, true), {
    active: true, label: "Waiting for the start", variant: "accent",
  });
  assert.equal(setupPhase({ start: 1, end: 3 }, 12, passed(11), null, true).label, "Complete");
});
test("a check that ended with a warning is done, and its phase keeps the warning", () => {
  const results = { ...passed(11), 2: "warn", 10: "warn" };
  assert.equal(waitsForStart({ ...atTheStart, results }), true);
  assert.equal(setupPhase({ start: 1, end: 3 }, 12, results, null, true).label, "Complete with warnings");
  assert.deepEqual(setupPhase({ start: 10, end: 12 }, 12, results, null, true), {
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
  assert.equal(setupPhase(last, 11, passed(10), "device").label, "Must fix");
  assert.equal(setupPhase({ start: 1, end: 3 }, 11, passed(10), "contest").label, "Complete");
});

const ENDED = blockedMessage({ kind: "ended" });
const TOO_EARLY = blockedMessage({ kind: "too_early", opensInMs: 60_000 });
const DEVICE = "Restricted applications: OBS Studio is running.";
const block = (policyBlock, entryBlockedMessage = null, reviewOnScreen = false) =>
  entryBlock({ policyBlock, entryBlockedMessage, reviewOnScreen });
test("a contest that ended or moved blocks by itself, whichever way the page learns it", () => {
  // The server's answer at entry sets both; the clock at the start only the first;
  // the poll during setup only the second.
  for (const [policyBlock, message] of [
    [ENDED, ENDED], [TOO_EARLY, TOO_EARLY], [ENDED, null], [TOO_EARLY, null], [null, ENDED], [null, TOO_EARLY],
  ]) {
    const { by, reason } = block(policyBlock, message);
    assert.equal(by, "contest");
    assert.equal(reason, policyBlock ?? message);
    assert.equal(setupPhase({ start: 10, end: 12 }, 11, passed(10), by).label, "Cannot continue");
  }
});
test("anything else is for the student to fix, and nothing blocks without a reason", () => {
  assert.equal(block(DEVICE).by, "device");
  assert.deepEqual(block(null), { by: null, reason: null, shownIn: null, retryInBanner: false });
  assert.equal(setupPhase({ start: 10, end: 12 }, 11, passed(10), block(DEVICE).by).label, "Must fix");
});
test("contest times that could not be read are to be asked again, not to be fixed", () => {
  const last = { start: 10, end: 12 };
  const { by, reason, shownIn, retryInBanner } = block(WINDOW_UNREAD_MESSAGE);
  assert.deepEqual([by, reason], ["server", WINDOW_UNREAD_MESSAGE]);
  assert.deepEqual(setupPhase(last, 11, passed(10), by), {
    active: true, label: "Try again", variant: "error",
  });
  assert.equal(setupPhase({ start: 1, end: 3 }, 11, passed(10), by).label, "Complete");
  // A check of the same phase that failed is still to be fixed.
  assert.equal(setupPhase(last, 11, { ...passed(10), 10: "fail" }, by).label, "Must fix");
  // Retry stays where it is.
  assert.deepEqual([shownIn, retryInBanner], ["banner", true]);
  assert.equal(block(WINDOW_UNREAD_MESSAGE, null, true).shownIn, "review");
  assert.equal(block(WINDOW_UNREAD_MESSAGE, ENDED).by, "contest");
});
test("a reason is said once, except that check-in is not open yet, with a retry only where it can help", () => {
  const at = (...given) => {
    const { shownIn, retryInBanner } = block(...given);
    return [shownIn, retryInBanner];
  };
  // The review has a retry of its own, so the page's banner is not there as well.
  assert.deepEqual(at(DEVICE, null, true), ["review", false]);
  assert.deepEqual(at(DEVICE), ["banner", true]);
  // The clock at the start: no card shows yet, so the banner has to say it.
  assert.deepEqual(at(ENDED, null), ["banner", false]);
  // The step's card says that it ended, with the way home. The banner does not repeat it.
  assert.deepEqual(at(ENDED, ENDED), ["card", false]);
  assert.deepEqual(at(DEVICE, ENDED), ["card", false]);
  // Here the card has the countdown, and only the banner says that the screen
  // lets the student in by itself.
  assert.deepEqual(at(TOO_EARLY, TOO_EARLY), ["banner", false]);
  // Without a block from entry the step's card tells it, with its countdown or way home.
  assert.deepEqual(at(null, ENDED), ["card", false]);
});
