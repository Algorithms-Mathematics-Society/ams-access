/**
 * Whether the exam comes back when an ordinary app takes the front, from what that app
 * (rival.swift) wrote down: one line for every change it saw.
 */
import { expect, sleep, until } from "../lib/process.mjs";

/** An exam that was left has to be back in this time, also on a slow test machine. */
export const BACK_WITHIN_MS = 1_000;

/**
 * NSApplicationPresentationOptions that only the exam asks for: Dock and menu bar gone,
 * Apple menu, switching programs, force quit and hiding switched off.
 */
export const SWITCHED_OFF = (1 << 1) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6) | (1 << 8);

/** The changes, oldest first. A last line that is still being written is left out. */
export function readChanges(text) {
  const whole = text.slice(0, text.lastIndexOf("\n") + 1);
  return whole
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .map(({ at, state }) => ({ at, ...state }));
}

const has = (state, pid) => state.frontmost === pid;
const rivalHasIt = (state) => state.active || has(state, state.pid);
export const optionsMissing = ({ options }) => (options & SWITCHED_OFF) !== SWITCHED_OFF;

/**
 * Every time the other app had the front: from when, how long until the exam had it
 * again (undefined: not yet), and whether the exam had to hide the other app.
 */
export function timesAway(changes, exam) {
  const times = [];
  let open;
  for (const change of changes) {
    if (!open && rivalHasIt(change)) {
      open = { from: change.at, hidden: false };
      times.push(open);
    }
    if (!open) continue;
    open.hidden ||= change.hidden;
    if (has(change, exam) && !change.active) {
      open.ms = change.at - open.from;
      open = undefined;
    }
  }
  return times;
}

/** `SAME_MS` in leaving.rs: an app that asks twice gets the front for another blink. */
const SAME_LEAVING_MS = 100;
/** The other app and the exam see a change so much apart. */
const APART_MS = 60;

/** How many leavings these times are for staff, as far as that can be said from here. */
export function leavingsIn(times) {
  const between = times.slice(1).map(({ from }, i) => from - (times[i].from + times[i].ms));
  const longer = (ms) => Math.min(times.length, 1) + between.filter((gap) => gap >= ms).length;
  return {
    least: longer(SAME_LEAVING_MS + APART_MS),
    most: longer(SAME_LEAVING_MS - APART_MS),
  };
}

/** Fails unless the exam was back in time after each of these, and is in charge now. */
export function expectBack(changes, exam, { atLeast, withinMs = BACK_WITHIN_MS }) {
  const times = timesAway(changes, exam);
  const now = changes.at(-1);
  const seen = JSON.stringify({ times, now });
  const late = times.filter(({ ms }) => ms === undefined || ms > withinMs);
  expect(late.length === 0, `the exam was not back within ${withinMs} ms: ${seen}`);
  expect(times.length >= atLeast, `the other app got the front too seldom: ${seen}`);
  expect(has(now, exam), `the exam is not in front: ${seen}`);
  expect(!optionsMissing(now), `Dock, menu bar or switching are not off again: ${seen}`);
  return {
    timesInMs: times.map(({ ms }) => ms),
    leavings: leavingsIn(times),
    hidden: times.filter((one) => one.hidden).length,
  };
}

/**
 * The other app takes the front: it has just started, is opened again twice and, with
 * `click`, clicked three times. What it saw of the way back, or an error.
 */
export async function takeTheFront(rival, exam, click, { waitMs = 6_000, restMs = 1_500 } = {}) {
  const away = () => timesAway(rival.changes(), exam);
  let count = 0;
  const wayBack = async () => {
    const isBack = () => away().length > count && away().every(({ ms }) => ms !== undefined);
    // Without that expectBack says what was wrong, with everything that was seen.
    await until("the exam is back", isBack, { timeoutMs: waitMs }).catch(() => {});
    // It has to stay in front, and the other app may have to show its window again.
    await sleep(restMs);
    count = away().length;
  };
  await wayBack();
  for (const take of [rival.show, rival.show, click, click, click]) {
    if (!take) continue;
    await take();
    await wayBack();
  }
  // macOS may refuse an app that is only opened, but never a person's click.
  return expectBack(rival.changes(), exam, { atLeast: click ? 4 : 1 });
}
