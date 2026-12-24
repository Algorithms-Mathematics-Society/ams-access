import assert from "node:assert/strict";
import test from "node:test";
import { expectBackEachTime, expectRecorded, TIMES } from "./front-checks.mjs";

const quick = { clicked: true, examBackMs: 120, examVisibleMs: 130, minimised: true };
const times = (last) => [...Array(TIMES - 1).fill(quick), last];

test("an exam that is soon back every time passes", () => {
  assert.equal(expectBackEachTime(times(quick)).length, TIMES);
});

test("one time that is late, or never over, is a failure", () => {
  for (const change of [
    { examBackMs: 501 },
    { examBackMs: null },
    { examVisibleMs: 501 },
    { examVisibleMs: null },
  ]) {
    assert.throws(() => expectBackEachTime(times({ ...quick, ...change })), /not back within/);
  }
});

test("a window that never had the keyboard proves nothing", () => {
  assert.throws(
    () => expectBackEachTime(times({ ...quick, clicked: false })),
    /did not reach the other window/
  );
  for (const none of [[], undefined, [quick]]) {
    assert.throws(() => expectBackEachTime(none), /was not tried/);
  }
});

const left = { kind: "focus_loss", detail: "pwsh.exe", payload: {} };
const back = { kind: "focus_resumed", detail: "away 0s", payload: {} };
const recorded = (count, ...entries) => Array(count).fill(entries).flat();

test("every leaving counts, whatever name its entry has", () => {
  const named = { kind: "program_in_front", payload: { state: "start" } };
  assert.deepEqual(expectRecorded(recorded(TIMES, left, back)), { left: TIMES, back: TIMES });
  // The same window again belongs to the first entry about it.
  assert.deepEqual(expectRecorded([named, ...recorded(TIMES, back)]), { left: 1, back: TIMES });
});

test("a leaving without an entry is a failure, and an end does not say what it was", () => {
  const few = recorded(TIMES - 1, left, back);
  assert.throws(() => expectRecorded(few), /left 5 times, recorded 4/);
  const end = { kind: "program_in_front", payload: { state: "end" } };
  assert.throws(() => expectRecorded([end, ...recorded(TIMES, back)]), /nothing says/);
});
