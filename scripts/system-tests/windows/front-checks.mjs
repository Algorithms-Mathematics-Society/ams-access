import { expect } from "../lib/process.mjs";

/** So long another program may keep the keyboard, or lie over the exam, before the exam is back. */
export const BACK_WITHIN_MS = 500;
export const TIMES = 5;

/** Every time the other window really had the keyboard, and the exam was soon back. */
export function expectBackEachTime(times, { limitMs = BACK_WITHIN_MS, wanted = TIMES } = {}) {
  const seen = JSON.stringify(times);
  expect(times?.length === wanted, `it was not tried ${wanted} times: ${seen}`);
  // Otherwise there was nothing to come back from, and this would prove nothing.
  expect(
    times.every(({ clicked }) => clicked),
    `the click did not reach the other window: ${seen}`
  );
  const soon = (ms) => typeof ms === "number" && ms <= limitMs;
  const late = times.filter((time) => !soon(time.examBackMs) || !soon(time.examVisibleMs));
  expect(late.length === 0, `not back within ${limitMs} ms: ${seen}`);
  return times;
}
