import assert from "node:assert/strict";
import test from "node:test";
import {
  expectBack,
  leavingsIn,
  readChanges,
  SWITCHED_OFF,
  takeTheFront,
  timesAway,
} from "./front.mjs";

const [RIVAL, EXAM] = [700, 500];
const exam = (at, more = {}) => ({
  at,
  pid: RIVAL,
  active: false,
  hidden: false,
  frontmost: EXAM,
  options: SWITCHED_OFF,
  keys: 0,
  ...more,
});
const rival = (at, more = {}) => exam(at, { active: true, frontmost: RIVAL, options: 0, ...more });

test("reads the changes and leaves out a line that is not finished", () => {
  const line = '{"at":5,"state":{"active":true,"pid":700}}\n';
  assert.deepEqual(readChanges(`${line}{"at":6,"sta`), [{ at: 5, active: true, pid: RIVAL }]);
  assert.deepEqual(readChanges(""), []);
});

test("measures every time the exam was left", () => {
  const changes = [
    exam(0),
    rival(100),
    exam(180),
    // It became active before macOS named it as the app in front.
    exam(300, { active: true }),
    rival(310),
    exam(650, { hidden: true, options: 0 }),
    exam(660),
  ];
  assert.deepEqual(timesAway(changes, EXAM), [
    { from: 100, hidden: false, ms: 80 },
    { from: 300, hidden: true, ms: 350 },
  ]);
  assert.deepEqual(expectBack(changes, EXAM, { atLeast: 2 }), {
    timesInMs: [80, 350],
    leavings: { least: 1, most: 2 },
    hidden: 1,
  });
});

test("fails when the exam stays away, is late, or the other app never had the front", () => {
  const back = (changes, atLeast = 1) => expectBack(changes, EXAM, { atLeast });
  assert.throws(() => back([exam(0), rival(100)]), /not back/);
  assert.throws(() => back([rival(100), exam(2_100)]), /not back/);
  assert.throws(() => back([exam(0)]), /too seldom/);
  assert.throws(() => back([rival(100), exam(200)], 2), /too seldom/);
  // Somebody else got it afterwards.
  assert.throws(() => back([rival(100), exam(200), exam(300, { frontmost: 9 })]), /in front/);
});

test("fails when the Dock or the menu bar are not off again", () => {
  const missing = SWITCHED_OFF & ~(1 << 5);
  const changes = [rival(100), exam(200, { options: missing })];
  assert.throws(() => expectBack(changes, EXAM, { atLeast: 1 }), /not off again/);
});

/** An app that takes the front whenever it is opened or clicked, and an exam. */
function mac({ backAfterMs }) {
  const seen = [exam(0)];
  let clock = 0;
  const take = async () => {
    clock += 5_000;
    seen.push(rival(clock));
    if (backAfterMs) seen.push(exam(clock + backAfterMs));
  };
  return { take, rival: { pid: RIVAL, changes: () => seen, show: take } };
}

test("lets the other app take the front six times and wants the exam back each time", async () => {
  const quick = { waitMs: 5, restMs: 0 };
  const good = mac({ backAfterMs: 90 });
  await good.take();
  const result = await takeTheFront(good.rival, EXAM, good.take, quick);
  const leavings = { least: 6, most: 6 };
  assert.deepEqual(result, { timesInMs: Array(6).fill(90), leavings, hidden: 0 });

  // As before the way back was built: the other app keeps the front.
  const bad = mac({});
  await bad.take();
  await assert.rejects(takeTheFront(bad.rival, EXAM, bad.take, quick), /not back/);
  // The slow watch alone, every two seconds, is not enough.
  const slow = mac({ backAfterMs: 2_000 });
  await slow.take();
  await assert.rejects(takeTheFront(slow.rival, EXAM, slow.take, quick), /not back/);
});

test("an app that gets the front twice in a blink was one leaving", () => {
  const first = { from: 1_000, ms: 20 };
  assert.deepEqual(leavingsIn([]), { least: 0, most: 0 });
  const twice = [first, { from: 1_034, ms: 116 }];
  assert.deepEqual(leavingsIn(twice), { least: 1, most: 1 });
  assert.deepEqual(leavingsIn([...twice, { from: 1_310, ms: 20 }]), { least: 2, most: 2 });
  // Too close to the limit: the exam may have seen it otherwise.
  assert.deepEqual(leavingsIn([...twice, { from: 1_250, ms: 20 }]), { least: 1, most: 2 });
});
