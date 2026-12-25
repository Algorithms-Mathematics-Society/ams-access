import assert from "node:assert/strict";
import test from "node:test";
import { expectBackEachTime, TIMES } from "./front-checks.mjs";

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
