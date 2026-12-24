import test from "node:test";
import assert from "node:assert/strict";
import { createFocusLeave, NATIVE_WORD_MS } from "./focus-leave.ts";

function harness(t, storage = new Map()) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = { now: 1_000_000, sent: [], session: "s1", shift: 0, storage };
  h.store = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => void storage.set(key, value),
    removeItem: (key) => void storage.delete(key),
  };
  h.start = () =>
    createFocusLeave({
      session: () => h.session,
      now: () => ({ ms: h.now + h.shift, clock: "device" }),
      steady: () => h.now,
      record: (event) => h.sent.push(event),
      storage: h.store,
    });
  h.wait = (ms) => {
    h.now += ms;
    t.mock.timers.tick(ms);
  };
  h.states = () => h.sent.map((e) => [e.evidence.state, e.severity, e.evidence.seconds]);
  return h;
}

test("without a word from the desktop side the page tells it, then its length", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(200);
  leave.left("document_hidden");
  h.wait(NATIVE_WORD_MS);
  assert.deepEqual(
    h.states(),
    [["start", "warning", undefined]],
    "within a moment, not at the end"
  );
  h.wait(40_000);
  leave.back();
  assert.equal(h.sent.length, 2);
  assert.deepEqual(h.states()[1], ["end", "info", 42]);
  assert.equal(h.sent[0].evidence.episode, h.sent[1].evidence.episode);
});

test("what the desktop side has told is not told again", (t) => {
  for (const early of [false, true]) {
    const h = harness(t);
    const leave = h.start();
    if (early) leave.native("focus_loss");
    leave.left("window_blur");
    h.wait(700);
    if (!early) leave.native("program_in_front");
    h.wait(60_000);
    leave.back();
    assert.deepEqual(h.sent, [], `early ${early}`);
    // The next leaving is a new one.
    leave.left("window_blur");
    h.wait(NATIVE_WORD_MS);
    assert.equal(h.sent.length, 1);
    t.mock.timers.reset();
  }
});

test("other words of the desktop side change nothing", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  leave.native("focus_resumed");
  leave.native(undefined);
  h.wait(NATIVE_WORD_MS);
  assert.equal(h.sent.length, 1);
});

test("a short leaving is one event with its length", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(900);
  leave.back();
  h.wait(10_000);
  assert.deepEqual(h.states(), [["single", "warning", 1]]);
});

test("leaving again counts, also when nobody said that the window was back", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(5_000);
  leave.left("window_blur");
  h.wait(5_000);
  assert.deepEqual(
    h.sent.map((e) => e.evidence.state),
    ["start", "end", "start"]
  );
});

test("a clock that is set back hides nothing", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(2_000);
  h.shift = -3_600_000;
  leave.left("window_blur");
  h.wait(3_000);
  leave.back();
  assert.deepEqual(h.states(), [
    ["start", "warning", undefined],
    ["end", "info", 2],
    ["start", "warning", undefined],
    ["end", "info", 3],
  ]);
});

test("the app ends in the moment of waiting: its next start tells it, once", (t) => {
  const h = harness(t);
  h.start().left("window_blur");
  // Killed here: no timer runs any more. The disk is all that is left.
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.equal(h.sent.length, 0);
  h.now += 20_000;
  h.start();
  assert.deepEqual(h.states(), [["single", "warning", undefined]]);
  assert.equal(h.sent[0].evidence.at, "1970-01-01T00:16:40Z", "when it was, not when it was told");
  h.start();
  assert.equal(h.sent.length, 1);
});

test("the app ends before the desktop side has written what was in front", (t) => {
  for (const [kind, ms, told] of [
    ["program_in_front", 3_000, 1],
    // By then it is written.
    ["program_in_front", 6_000, 0],
    // Written when the page hears of it.
    ["unknown_window_over_exam", 0, 0],
    ["focus_loss", 0, 0],
  ]) {
    const h = harness(t);
    const leave = h.start();
    leave.left("window_blur");
    h.wait(500);
    leave.native(kind);
    h.wait(ms);
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    assert.deepEqual(h.sent, []);
    h.start();
    assert.equal(h.sent.length, told, `${kind} after ${ms}`);
    t.mock.timers.reset();
  }
});

test("a new leaving while the old note is still there has a note of its own", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(500);
  leave.native("program_in_front");
  h.wait(4_000);
  leave.left("window_blur");
  h.wait(1_200);
  assert.equal(h.storage.size, 1, "the end of the old one does not take it away");
  h.wait(NATIVE_WORD_MS);
  assert.deepEqual(h.states(), [["start", "warning", undefined]]);
  assert.equal(h.storage.size, 0);
  // The end of the sitting: the desktop side has closed everything.
  leave.back();
  leave.left("window_blur");
  leave.native("program_in_front");
  leave.close();
  assert.equal(h.storage.size, 0);
});

test("a note of another session is not told under this one", (t) => {
  const h = harness(t);
  h.start().left("window_blur");
  h.session = "s2";
  h.start();
  assert.deepEqual(h.sent, []);
});

test("without room for the note the page does not wait", (t) => {
  const h = harness(t);
  h.store.setItem = () => {
    throw new Error("full");
  };
  h.start().left("window_blur");
  assert.deepEqual(h.states(), [["start", "warning", undefined]]);
});

test("the exam ends while its window is left", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  leave.close();
  assert.deepEqual(
    h.sent.map((e) => [e.evidence.state, e.evidence.ended_by]),
    [
      ["start", undefined],
      ["end", "exam_end"],
    ]
  );
  h.wait(60_000);
  assert.equal(h.sent.length, 2);
});
