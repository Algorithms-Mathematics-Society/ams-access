import { roomSource } from "./room-source.mjs";
// C-07: what the candidate is told at the bell and at the door.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AUTO_FINISH_AFTER_BELL_MS, bellNotice, endedNotice } from "./session-clock.ts";
import { loadGateCopy } from "./entry-wait.ts";
import { scheduleAutoFinish } from "./auto-finish.ts";

const client = roomSource();
const gate = readFileSync(new URL("./components/GateScreens.tsx", import.meta.url), "utf8");

test("the bell says the computer stays locked until Finish contest, and when it unlocks by itself", () => {
  const notice = bellNotice();
  assert.match(notice, /contest has ended/i);
  assert.match(notice, /stays locked until you press Finish contest/);
  const minutes = AUTO_FINISH_AFTER_BELL_MS / 60_000;
  assert.equal(minutes, 10);
  assert.match(notice, new RegExp(`by itself after ${minutes} minutes`));
  assert.doesNotMatch(notice, /\u2014/);
});

test("a session that was ended says how the computer is unlocked", () => {
  const ended = endedNotice("terminated", false);
  assert.match(ended, /^An invigilator ended this session\. /);
  assert.match(ended, /stays locked until you press Finish contest\.$/);
  assert.match(
    endedNotice("submitted", false),
    /^This session has already been submitted\. This computer stays locked until/
  );
  // The timer of the bell runs here too, and is only told once it runs.
  assert.equal(
    endedNotice("terminated", true),
    `${ended} ${bellNotice().split("Finish contest. ")[1]}`
  );
  assert.match(client, /\? endedNotice\(sessionEnded, bellRung\)/);
});

test("the notice and the auto-finish timer read the same constant", () => {
  assert.match(client, /\? bellNotice\(\)/, "the bell banner must use bellNotice()");
  assert.match(
    client,
    /scheduleAutoFinish\(\{\s*finish: \(\) => void finishHandlerRef\.current\(\),\s*busy: \(\) => submitInFlightRef\.current,\s*delayMs: AUTO_FINISH_AFTER_BELL_MS,/
  );
  assert.doesNotMatch(client, /finishHandlerRef\.current\(\), 10 \* 60_000/);
});

test("the Judge error verdict is written without the banned dash", () => {
  const label = /\bIE: "([^"]+)"/.exec(client)?.[1];
  assert.ok(label);
  assert.match(label, /^Judge error\. Please retry\.?$/);
});

test("waiting for the session or the start is shown as waiting, not as a failure", () => {
  // The loader's own sentences, read from the source so a reworded one fails here.
  const waiting = [
    /"(Waiting for the server to open your session\.[^"]*)"/,
    /"(The contest has not started yet\.[^"]*)"/,
  ].map((pattern) => pattern.exec(client)?.[1]);
  for (const message of waiting) {
    assert.ok(message);
    const copy = loadGateCopy(message);
    assert.equal(copy.status, "info");
    assert.doesNotMatch(`${copy.heading} ${copy.title}`, /unable|error|fail/i);
    // The automatic retry is bounded, so the screen must say what to do after it.
    assert.match(copy.hint, /press Retry/);
  }
  const failure = loadGateCopy(
    "Unable to load contest. Return to your contest list and try again."
  );
  assert.deepEqual(failure, {
    status: "error",
    heading: "Unable to open your contest",
    title: "Contest load error",
    hint: null,
  });
  assert.match(gate, /loadGateCopy\(loadError\)/);
  assert.doesNotMatch(gate, /<Banner status="error" title="Contest load error"/);
});

// Review item 7: Finish refuses while a solution request is in flight. The
// automatic finish waits for it instead of giving up, so the machine unlocks.
test("the automatic finish waits for an in-flight submission, then finishes once", () => {
  const timers = [];
  let busy = true;
  let finished = 0;
  scheduleAutoFinish({
    finish: () => finished++,
    busy: () => busy,
    delayMs: AUTO_FINISH_AFTER_BELL_MS,
    retryMs: 5_000,
    setTimer: (callback, ms) => timers.push([callback, ms]),
    clearTimer() {},
  });
  assert.deepEqual(
    timers.map(([, ms]) => ms),
    [AUTO_FINISH_AFTER_BELL_MS]
  );
  timers.shift()[0](); // The mark: a submission is still in flight.
  assert.equal(finished, 0);
  assert.deepEqual(
    timers.map(([, ms]) => ms),
    [5_000]
  );
  timers.shift()[0](); // Still in flight.
  busy = false; // The request settles.
  timers.shift()[0]();
  assert.equal(finished, 1);
  assert.equal(timers.length, 0);
});

test("the automatic finish is bounded, and cancelled with the bell", () => {
  const timers = [];
  let finished = 0;
  scheduleAutoFinish({
    finish: () => finished++,
    busy: () => true,
    delayMs: 10,
    maxChecks: 3,
    setTimer: (callback) => timers.push(callback),
    clearTimer() {},
  });
  for (let i = 0; i < 4; i++) timers.shift()();
  assert.equal(finished, 1, "after the bound it tries anyway (Finish shows why it cannot)");
  let cleared = null;
  const cancel = scheduleAutoFinish({
    finish: () => finished++,
    busy: () => false,
    delayMs: 10,
    setTimer: () => "timer-1",
    clearTimer: (id) => (cleared = id),
  });
  cancel();
  assert.equal(cleared, "timer-1");
});
