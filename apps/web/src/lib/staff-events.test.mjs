import test from "node:test";
import assert from "node:assert/strict";
import { createStaffEvents } from "./staff-events.ts";

const T0 = Date.UTC(2026, 11, 24, 9, 0, 0);
function watch(checks = { camera: 5_000, phone: 5_000 }) {
  const h = { now: T0, sent: [], ready: true };
  h.staff = createStaffEvents({
    record: (event) => h.sent.push(event),
    now: () => ({ ms: h.now, clock: "server" }),
    ready: () => h.ready,
    checks,
  });
  h.wait = (seconds) => (h.now += seconds * 1000);
  h.states = (kind) =>
    h.sent.filter((e) => e.kind === kind).map((e) => [e.evidence.state, e.severity]);
  return h;
}
const PHONE = {
  kind: "object_suspected",
  severity: "warning",
  sentence: "Seen.",
  ended: "Gone.",
};

test("a phone on the desk for ten minutes is one start and one end", () => {
  const h = watch();
  h.staff.seen({ ...PHONE, evidence: { label: "cell phone", thumbnail: "first" } });
  assert.equal(h.sent.length, 1, "the start is sent at the first look, not held for the end");
  assert.equal(h.sent[0].evidence.thumbnail, "first");
  for (let i = 0; i < 120; i++) {
    h.wait(5);
    h.staff.seen(PHONE);
  }
  for (let i = 0; i < 13; i++) {
    h.wait(5);
    h.staff.clear("object_suspected");
  }
  assert.deepEqual(h.states("object_suspected"), [
    ["start", "warning"],
    ["end", "info"],
  ]);
  const [start, end] = h.sent.map((e) => e.evidence);
  assert.equal(end.episode, start.episode);
  assert.equal(end.seconds, 600);
  assert.equal(end.at, "2026-12-24T09:10:00Z", "the last look that saw it");
  assert.equal(end.times, 1);
  assert.equal("thumbnail" in end, false, "the picture is on the start");
});

test("back within a minute is the same one; later it is a new one, told at once", () => {
  const h = watch();
  h.staff.seen(PHONE);
  h.wait(30);
  h.staff.clear("object_suspected");
  h.wait(20);
  h.staff.seen(PHONE);
  h.wait(5);
  h.staff.seen(PHONE);
  h.wait(60);
  h.staff.clear("object_suspected");
  assert.equal(h.sent.length, 2);
  assert.equal(h.sent[1].evidence.times, 2);
  assert.equal(h.sent[1].evidence.seconds, 5, "without the gap");
  h.wait(5);
  h.staff.seen(PHONE);
  assert.equal(h.sent.length, 3);
  assert.notEqual(h.sent[2].evidence.episode, h.sent[0].evidence.episode);
});

test("a clearer picture goes with the end", () => {
  const h = watch();
  h.staff.seen({ ...PHONE, evidence: { thumbnail: "first", score: 0.4 } });
  h.wait(5);
  h.staff.seen(PHONE, { thumbnail: "clear", score: 0.9 });
  h.staff.close();
  assert.equal(h.sent[0].evidence.thumbnail, "first");
  assert.equal(h.sent[1].evidence.thumbnail, "clear");
  assert.equal(h.sent[1].evidence.ended_by, "exam_end");
});

test("nothing is lost before there is a session: the next look tells it", () => {
  const h = watch();
  h.ready = false;
  h.staff.seen(PHONE);
  h.staff.bad("camera", "switched_off", {}, true);
  assert.equal(h.sent.length, 0);
  h.ready = true;
  h.wait(5);
  h.staff.seen(PHONE);
  h.staff.bad("camera", "switched_off", {}, true);
  assert.equal(h.sent.length, 2);
});

test("a check that fails is said once after three looks and 30 seconds, and ends nothing", () => {
  const h = watch();
  h.staff.seen(PHONE);
  for (let i = 0; i < 100; i++) {
    h.wait(5);
    h.staff.bad("phone", "timed_out");
    if (i === 5) assert.equal(h.sent.length, 1, "25 seconds");
    if (i === 6) assert.equal(h.sent.length, 2, "30 seconds");
  }
  assert.deepEqual(h.states("check_unavailable"), [["start", "info"]]);
  assert.deepEqual(
    h.states("object_suspected"),
    [["start", "warning"]],
    "no end from a blind look"
  );
  h.wait(5);
  h.staff.good("phone");
  const end = h.sent.at(-1);
  assert.equal(end.evidence.state, "end");
  assert.equal(end.evidence.check, "phone");
  assert.equal(end.evidence.reason, "timed_out");
  assert.equal(end.evidence.seconds, 500);
});

test("three slow looks make no noise", () => {
  const h = watch();
  for (let i = 0; i < 50; i++) {
    for (let k = 0; k < 3; k++) {
      h.wait(5);
      h.staff.bad("phone", "timed_out");
    }
    h.staff.good("phone");
  }
  assert.equal(h.sent.length, 0);
});

test("coverage: after two minutes, every hour, and at the end; only answers count", () => {
  const h = watch();
  h.staff.openExam("session-A");
  for (let s = 5; s <= 7200; s += 5) {
    h.wait(5);
    h.staff.good("camera");
    // The phone check looks only in the first hour.
    if (s <= 3600) h.staff.good("phone");
    if (s % 30 === 0) h.staff.tick([{ check: "programs", ran: s - 10, of: s }]);
  }
  h.staff.close();
  const told = h.sent.filter((e) => e.kind === "check_coverage").map((e) => e.evidence);
  assert.deepEqual(
    told.map((e) => [e.final, e.checks]),
    [
      ["no", "camera:120/120,phone:120/120,programs:110/120"],
      ["no", "camera:3600/3600,phone:3600/3600,programs:3590/3600"],
      ["no", "camera:7200/7200,phone:3600/7200,programs:7190/7200"],
      ["yes", "camera:7200/7200,phone:3600/7200,programs:7190/7200"],
    ]
  );
});

test("one good look covers three of its intervals at most, never an hour", () => {
  const h = watch({ camera: 5_000 });
  h.staff.openExam("session-A");
  h.wait(5);
  h.staff.good("camera");
  h.wait(3595);
  h.staff.good("camera");
  h.staff.close();
  assert.equal(h.sent.at(-1).evidence.checks, "camera:20/3600");
});

test("the numbers go on after a page that loads again, and after a second opening", () => {
  const h = watch({ camera: 5_000 });
  h.staff.openExam("session-A", { camera: [60_000, 100_000] });
  h.wait(5);
  h.staff.good("camera");
  h.staff.close();
  assert.equal(h.sent.at(-1).evidence.checks, "camera:65/105");
  h.staff.openExam("session-A", { camera: [1, 1] });
  h.wait(5);
  h.staff.good("camera");
  h.staff.close();
  assert.equal(h.sent.at(-1).evidence.checks, "camera:70/110");
  assert.equal(h.sent.length, 2, "closing twice adds nothing");
  h.staff.close();
  assert.equal(h.sent.length, 2);
});

test("after the bell nothing begins; what was open at the bell got its end", () => {
  const h = watch();
  h.staff.openExam("session-A");
  h.staff.seen(PHONE);
  h.wait(5);
  h.staff.close();
  const told = h.sent.length;
  assert.deepEqual(h.states("object_suspected"), [
    ["start", "warning"],
    ["end", "info"],
  ]);
  assert.equal(h.staff.isOver(), true);
  // The candidate stays for the results; the looks go on until they leave.
  for (let i = 0; i < 20; i++) {
    h.wait(5);
    h.staff.seen(PHONE);
    h.staff.bad("camera", "switched_off", {}, true);
    h.staff.bad("phone", "timed_out");
    h.staff.single("media_toggle", "info", "Off.");
    h.staff.tick();
  }
  h.staff.close();
  assert.equal(h.sent.length, told);
  // The contest was made longer, or the next one begins.
  h.staff.enter();
  h.staff.seen(PHONE);
  assert.equal(h.sent.length, told + 1);
  h.staff.close();
  h.staff.openExam("session-A");
  h.staff.seen(PHONE);
  assert.equal(h.sent.at(-1).evidence.state, "start");
});

test("the numbers of one sitting never count in the next", () => {
  const h = watch({ camera: 5_000 });
  h.staff.openExam("session-A", { camera: [60_000, 100_000] });
  h.wait(5);
  h.staff.good("camera");
  h.staff.tick([{ check: "programs", ran: 50, of: 50 }]);
  h.staff.close();
  assert.equal(h.sent.at(-1).evidence.checks, "camera:65/105,programs:50/50");
  h.staff.openExam("session-B");
  h.wait(10);
  h.staff.good("camera");
  assert.deepEqual(h.staff.totals(), { camera: [5_000, 10_000] });
  h.staff.close();
  assert.equal(h.sent.at(-1).evidence.checks, "camera:5/10");
  // Left without its end: the next one still starts at nothing.
  h.staff.openExam("session-C");
  h.wait(60);
  h.staff.openExam("session-D");
  h.wait(5);
  h.staff.good("camera");
  assert.deepEqual(h.staff.totals(), { camera: [5_000, 5_000] });
});

test("the end of the exam says 'still so' only of what the last look saw", () => {
  const h = watch();
  h.staff.openExam("session-A");
  const kinds = ["still", "gone", "blind"];
  for (const kind of kinds) h.staff.seen({ ...PHONE, kind });
  h.staff.bad("camera", "start_failed", {}, true);
  for (let i = 0; i < 4; i++) {
    h.wait(5);
    h.staff.seen({ ...PHONE, kind: "still" });
    h.staff.clear("gone");
  }
  h.staff.close();
  const ends = h.sent.filter((e) => e.evidence.state === "end");
  assert.deepEqual(
    ends.map((e) => [e.kind, e.evidence.ended_by, e.sentence]),
    [
      ["still", "exam_end", "It was still so when the exam ended."],
      ["gone", "closed", "Gone."],
      ["blind", "unknown", "The last looks did not work, so nobody knows how it ended."],
      ["check_unavailable", "exam_end", "It was still so when the exam ended."],
    ]
  );
});

/** Failed looks of the page every five seconds, each with the numbers of the desktop
 * side: `works(second)` says whether its own look worked then. */
function bothLook(works, reason = "stopped_answering", { seconds = 120, before = 60 } = {}) {
  const h = watch({ programs: 5_000 });
  h.staff.openExam("session-A");
  let ran = 0;
  let failed;
  const native = (at) => {
    if (works(at)) ran += 5;
    else failed = reason;
    return [{ check: "programs", ran, of: at + before, reason: failed ?? null }];
  };
  for (let at = -before; at < seconds; at += 5) {
    h.wait(5);
    if (at < 0) {
      h.staff.good("programs");
      const numbers = native(at);
      // While all is well the page asks for them twice a minute.
      if (at % 30 === 0) h.staff.tick(numbers);
    } else {
      h.staff.tick(native(at));
      h.staff.bad("programs", "unknown");
      assert.equal(h.staff.isFailing("programs"), at >= 30);
    }
  }
  h.told = h.states("check_unavailable").length;
  return h;
}

test("a failed scan of the page is told, also where the desktop side has a check of that name", () => {
  const h = bothLook(() => true);
  assert.deepEqual(h.states("check_unavailable"), [["start", "info"]]);
  h.staff.good("programs");
  assert.equal(h.staff.isFailing("programs"), false);
  assert.deepEqual(h.states("check_unavailable").at(-1), ["end", "info"]);
  // It never could, and said so at the start: that is something else.
  assert.equal(bothLook(() => false, "not_supported").told, 1);
  // It has failed since long before, or it failed once and works.
  assert.equal(bothLook(() => false, "permission_missing", { before: 120 }).told, 1);
  assert.equal(bothLook((at) => at !== -30).told, 1);
});

test("one failure that both sides meet is one entry, the desktop side's", () => {
  for (const from of [-10, 0, 10]) assert.equal(bothLook((at) => at < from).told, 0, String(from));
  // Its look came back before it told anybody, the page's did not.
  assert.equal(bothLook((at) => at < 0 || at >= 20).told, 1);
  // No answer from there is no sign of a failure.
  const h = watch({ programs: 5_000 });
  h.staff.openExam("session-A");
  h.staff.tick([{ check: "programs", ran: 5, of: 5, reason: "timed_out" }]);
  for (let i = 0; i < 12; i++) {
    h.wait(5);
    h.staff.tick([]);
    h.staff.bad("programs", "timed_out");
  }
  assert.deepEqual(h.states("check_unavailable"), [["start", "info"]]);
});

test("of a check that both sides have the coverage tells the one that saw less", () => {
  const told = (pageLooks, native) => {
    const h = watch({ programs: 5_000 });
    h.staff.openExam("session-A");
    for (let i = 1; i <= 20; i++) {
      h.wait(5);
      if (i <= pageLooks) h.staff.good("programs");
    }
    h.staff.tick([{ check: "programs", ...native }]);
    h.staff.close();
    return h.sent.at(-1).evidence.checks;
  };
  assert.equal(told(4, { ran: 90, of: 90 }), "programs:20/100");
  assert.equal(told(20, { ran: 45, of: 90 }), "programs:45/90");
  assert.equal(told(20, { ran: 0, of: 0 }), "programs:100/100");
});
