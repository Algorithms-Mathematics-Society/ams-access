import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  /** The desktop side noticed it `ago` ms ago, and had last seen the exam in front before. */
  h.left = (leaving, ago = 0) => ({
    kind: "exam_left",
    leaving,
    since_ms_ago: ago + 20,
    ms_ago: ago,
  });
  h.written = (leaving) => ({ kind: "exam_left_written", leaving });
  h.killed = () => {
    // No timer runs any more. The disk is all that is left.
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ["setTimeout"] });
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
  assert.deepEqual(h.states()[1], ["end", "info", 47]);
  assert.equal(h.sent[0].evidence.episode, h.sent[1].evidence.episode);
});

test("a leaving the desktop side knows is never told here, whichever is first", (t) => {
  for (const away of [5, 900, 60_000])
    for (const word of [-1_500, -40, 0, 30, 700, 3_000, 6_000]) {
      const h = harness(t);
      const leave = h.start();
      // The word comes `word` ms after the page has noticed. It says when it was.
      const steps = [
        [0, () => leave.left("window_blur")],
        [away, () => leave.back()],
        [word, () => leave.native(h.left("a", Math.max(0, word)))],
        [word + 100, () => leave.native(h.written("a"))],
      ].sort((a, b) => a[0] - b[0]);
      let at = -1_500;
      for (const [when, step] of steps) {
        h.wait(when - at);
        at = when;
        step();
      }
      h.wait(60_000);
      assert.deepEqual(h.sent, [], `away ${away} ms, word after ${word} ms`);
      assert.equal(h.storage.size, 0);
      // The next leaving is a new one.
      leave.left("window_blur");
      h.wait(NATIVE_WORD_MS);
      assert.equal(h.sent.length, 1);
      t.mock.timers.reset();
    }
});

test("one word is for one leaving", (t) => {
  const h = harness(t);
  const leave = h.start();
  // Three in one second. The desktop side knows of the first and the third.
  for (let i = 0; i < 3; i++) {
    leave.left("window_blur");
    h.wait(100);
    leave.back();
    h.wait(300);
  }
  leave.native(h.left("a", 1_200));
  leave.native(h.left("c", 400));
  h.wait(NATIVE_WORD_MS);
  assert.deepEqual(h.states(), [["single", "warning", 0]]);
});

test("a word for something else, or a late one, takes no leaving away", (t) => {
  const h = harness(t);
  const leave = h.start();
  // The page did not notice this one, and it is long over.
  leave.native(h.left("a"));
  h.wait(10_000);
  leave.left("window_blur");
  leave.native({ kind: "focus_resumed" });
  leave.native(undefined);
  h.wait(100);
  leave.back();
  h.wait(5_000);
  // Of a leaving that begins only now.
  leave.native(h.left("b", 0));
  h.wait(NATIVE_WORD_MS);
  assert.deepEqual(h.states(), [["single", "warning", 0]]);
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
  h.wait(7_000);
  leave.left("window_blur");
  h.wait(7_000);
  assert.deepEqual(
    h.sent.map((e) => e.evidence.state),
    ["start", "end", "start"]
  );
});

test("a clock that is set back hides nothing", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(7_000);
  h.shift = -3_600_000;
  leave.left("window_blur");
  h.wait(8_000);
  leave.back();
  assert.deepEqual(h.states(), [
    ["start", "warning", undefined],
    ["end", "info", 7],
    ["start", "warning", undefined],
    ["end", "info", 8],
  ]);
});

test("the app ends in the moment of waiting: its next start tells it, once", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(100);
  leave.back();
  h.wait(400);
  leave.left("window_blur");
  h.killed();
  assert.equal(h.sent.length, 0);
  h.now += 20_000;
  h.start();
  assert.deepEqual(h.states(), [
    ["single", "warning", undefined],
    ["single", "warning", undefined],
  ]);
  assert.equal(h.sent[0].evidence.at, "1970-01-01T00:16:40Z", "when it was, not when it was told");
  h.start();
  assert.equal(h.sent.length, 2);
});

test("the note of an older version is read", (t) => {
  const h = harness(t);
  const note = { session: "s1", at: 1_000_000, source: "window_blur" };
  h.storage.set("ams_left_window", JSON.stringify(note));
  h.start();
  assert.equal(h.sent.length, 1);
  assert.equal(h.storage.size, 0);
});

test("the app ends before the desktop side has written it", (t) => {
  for (const isWritten of [false, true]) {
    const h = harness(t);
    const leave = h.start();
    leave.left("window_blur");
    h.wait(500);
    leave.native(h.left("a", 500));
    if (isWritten) leave.native(h.written("a"));
    h.wait(30_000);
    h.killed();
    assert.deepEqual(h.sent, []);
    h.start();
    assert.equal(h.sent.length, isWritten ? 0 : 1);
    t.mock.timers.reset();
  }
});

test("a note of another session is not told under this one, and not lost", (t) => {
  const h = harness(t);
  h.start().left("window_blur");
  h.killed();
  h.session = "s2";
  const leave = h.start();
  leave.left("window_blur");
  leave.native(h.left("a"));
  leave.native(h.written("a"));
  assert.deepEqual(h.sent, []);
  h.session = "s1";
  h.start();
  assert.equal(h.sent.length, 1);
});

test("without room for the note the page waits only a moment", (t) => {
  const h = harness(t);
  h.store.setItem = () => {
    throw new Error("full");
  };
  const leave = h.start();
  leave.left("window_blur");
  leave.native(h.left("a"));
  h.wait(10_000);
  leave.back();
  assert.deepEqual(h.sent, []);
  leave.left("window_blur");
  h.wait(500);
  assert.deepEqual(h.states(), [["start", "warning", undefined]]);
});

test("the exam ends while its window is left", (t) => {
  const h = harness(t);
  const leave = h.start();
  leave.left("window_blur");
  h.wait(100);
  leave.back();
  h.wait(100);
  leave.left("window_blur");
  leave.close();
  assert.deepEqual(
    h.sent.map((e) => [e.evidence.state, e.evidence.ended_by]),
    [
      ["single", undefined],
      ["start", undefined],
      ["end", "exam_end"],
    ]
  );
  h.wait(60_000);
  assert.equal(h.sent.length, 3);
  // What the desktop side knows it writes itself at the end.
  leave.left("window_blur");
  leave.native(h.left("a"));
  leave.close();
  h.wait(60_000);
  assert.equal(h.sent.length, 3);
  assert.equal(h.storage.size, 0);
});

test("the desktop side speaks of leavings in the words this page knows", () => {
  const desktop = new URL("../../../../../desktop/src-tauri/src/exam_watch.rs", import.meta.url);
  const page = new URL("./focus-leave.ts", import.meta.url);
  const [said, heard] = [desktop, page].map((file) => readFileSync(file, "utf8"));
  for (const word of ["exam_left", "exam_left_written"])
    assert.ok(said.includes(`"${word}"`) && heard.includes(`"${word}"`), word);
  for (const field of ["leaving", "since_ms_ago", "ms_ago"])
    assert.ok(
      said.includes(`"${field}":`) && new RegExp(`word\\??\\.${field}\\b`).test(heard),
      field
    );
});
