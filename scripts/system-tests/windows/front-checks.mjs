import { expect } from "../lib/process.mjs";

/** So long another program may keep the keyboard, or lie over the exam, before the exam is back. */
export const BACK_WITHIN_MS = 500;
export const TIMES = 5;

/** What staff read when the exam was left: what it was left for, or else the leaving itself. */
const LEAVING = ["focus_loss", "program_in_front", "unknown_window_over_exam"];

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

/**
 * The entries staff get for these leavings: each time that the exam was back, and what it
 * was left for. The same window again soon after is part of the entry about the first
 * time, so there may be fewer of those.
 */
export function expectRecorded(entries, wanted = TIMES) {
  const begins = ({ kind, payload }) => LEAVING.includes(kind) && payload?.state !== "end";
  const left = entries.filter(begins).length;
  const back = entries.filter(({ kind }) => kind === "focus_resumed").length;
  const seen = JSON.stringify(entries.map(({ kind, detail }) => ({ kind, detail })));
  expect(left > 0, `nothing says what the exam was left for: ${seen}`);
  expect(back >= wanted, `left ${wanted} times, recorded ${back}: ${seen}`);
  return { left, back };
}
