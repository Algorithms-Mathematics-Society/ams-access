// The first seconds of a contest, for a whole hall at once.
import test from "node:test";
import assert from "node:assert/strict";
import { START_SPREAD_MS, noteStart, readStart, startWaitMs } from "./start-slot.ts";

const START = "2026-12-23T10:00:00.000Z";
const T0 = Date.parse(START);
const store = new Map();
globalThis.sessionStorage = {
  getItem: (key) => store.get(key) ?? null,
  setItem: (key, value) => void store.set(key, value),
};
/** In small steps: the fake `Date` jumps to the end of each tick. */
const advance = (t, ms, step) => {
  for (let at = 0; at < ms; at += step) t.mock.timers.tick(step);
};
/** One candidate's note, as setup leaves it. */
const note = (startsAt = START, solo = true) => {
  noteStart("contest", startsAt, solo);
  return readStart("contest");
};

test("5,000 candidates released in one second ask over the whole 15 seconds", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
  const perSecond = Array(16).fill(0);
  for (let i = 0; i < 5000; i++)
    setTimeout(
      () => perSecond[Math.floor((Date.now() - T0) / 1000)]++,
      startWaitMs(note(), Date.now())
    );
  advance(t, START_SPREAD_MS, 50);
  assert.equal(
    perSecond.reduce((sum, n) => sum + n, 0),
    5000,
    "everyone is in after 15 seconds"
  );
  const seconds = perSecond.slice(0, 15);
  // 333 a second on average instead of 5,000. The bounds are 5 sigma wide.
  assert.ok(Math.max(...seconds) < 425, `busiest second: ${Math.max(...seconds)}`);
  assert.ok(Math.min(...seconds) > 240, `quietest second: ${Math.min(...seconds)}`);
});

test("nobody waits twice, and a restart keeps what is left of the same wait", (t) => {
  t.mock.method(Math, "random", () => 0.8);
  const start = note();
  assert.equal(startWaitMs(start, T0), 12_000);
  assert.equal(startWaitMs(readStart("contest"), T0 + 5_000), 7_000);
  assert.equal(startWaitMs(start, T0 + 12_000), 0);
});

test("a late arrival and a restart in the middle of a contest do not wait", (t) => {
  t.mock.method(Math, "random", () => 0.9999);
  for (const late of [15_000, 30_000, 3_600_000])
    assert.equal(startWaitMs(note(), T0 + late), 0, `${late} ms after the start`);
});

test("only the start itself is a reason to wait", () => {
  assert.equal(startWaitMs(null, T0), 0, "no note");
  noteStart("contest", undefined, true);
  assert.equal(startWaitMs(readStart("contest"), T0), 0, "setup did not know the start");
  assert.equal(startWaitMs(note("not a date"), T0), 0);
  // A practice contest is open whatever its dates say.
  assert.equal(startWaitMs(note(new Date(T0 + 86_400_000).toISOString()), T0), 0);
  // The room opened a moment before the server's second: still at most 15 s.
  assert.ok(startWaitMs(note(), T0 - 500) <= START_SPREAD_MS);
});

test("the note belongs to one contest, and a missing or broken one is no note", () => {
  note();
  assert.equal(readStart("another"), null);
  assert.equal(note(START, false).solo, false);
  store.set("ams_contest_start", "{broken");
  assert.equal(readStart("contest"), null);
  const { setItem } = globalThis.sessionStorage;
  globalThis.sessionStorage.setItem = () => {
    throw new Error("storage is full");
  };
  assert.doesNotThrow(() => noteStart("contest", START, true));
  globalThis.sessionStorage.setItem = setItem;
});
