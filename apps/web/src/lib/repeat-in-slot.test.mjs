// Heartbeats and draft backups of a whole hall, on a fake clock.
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { repeatInSlot, slotMs } from "./repeat-in-slot.ts";

const T0 = Date.parse("2026-12-23T10:00:00Z");

/** In small steps: the fake `Date` jumps to the end of each tick. */
const advance = (t, ms, step) => {
  for (let at = 0; at < ms; at += step) t.mock.timers.tick(step);
};

for (const [what, period] of [
  ["heartbeats", 60_000],
  ["draft backups", 45_000],
]) {
  test(`5,000 rooms opened within 20 s spread their ${what} over the whole period`, (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
    const seconds = period / 1000;
    const perSecond = Array(seconds).fill(0);
    const longest = [];
    for (let i = 0; i < 5000; i++) {
      const opens = Math.floor((i / 5000) * 20_000);
      setTimeout(() => {
        let last = Date.now();
        longest[i] = 0;
        repeatInSlot(randomUUID(), period, () => {
          const now = Date.now();
          longest[i] = Math.max(longest[i], now - last);
          last = now;
          // Count one settled period, after everybody has opened.
          if (now >= T0 + 2 * period && now < T0 + 3 * period)
            perSecond[Math.floor(((now - T0) % period) / 1000)]++;
        });
      }, opens);
    }
    advance(t, 3 * period, 50);
    assert.equal(
      perSecond.reduce((sum, n) => sum + n, 0),
      5000,
      "each room asks exactly once a period"
    );
    const mean = 5000 / seconds;
    const slack = 5.5 * Math.sqrt(mean);
    assert.ok(Math.max(...perSecond) < mean + slack, `busiest second ${Math.max(...perSecond)}`);
    assert.ok(Math.min(...perSecond) > mean - slack, `quietest second ${Math.min(...perSecond)}`);
    // The first gap counts from the opening of the room: never over a period.
    assert.ok(Math.max(...longest) <= period + 50, `longest gap ${Math.max(...longest)} ms`);
  });
}

test("a session keeps its moment after a restart, and starting again never delays it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
  const id = randomUUID();
  const at = [];
  const run = () => at.push(Date.now());
  let stop = repeatInSlot(id, 60_000, run);
  advance(t, 25_000, 1);
  stop();
  stop = repeatInSlot(id, 60_000, run);
  advance(t, 155_000, 1);
  stop();
  advance(t, 120_000, 50);
  assert.equal(at.length, 3, "one a minute, and none after stop()");
  for (const time of at) assert.equal(time % 60_000, slotMs(id, 60_000));
});

test("an id that is not a uuid still gets a moment inside the period", () => {
  for (const id of ["session", ""]) {
    const slot = slotMs(id, 60_000);
    assert.ok(slot >= 0 && slot < 60_000);
  }
});
