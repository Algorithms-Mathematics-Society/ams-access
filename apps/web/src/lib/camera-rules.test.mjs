import assert from "node:assert/strict";
import test from "node:test";
import { createCameraRules, faceHidden, personWithin } from "./camera-rules.ts";
import { createStaffEvents } from "./staff-events.ts";

/** The real events of the staff side, five seconds between two looks. */
function room() {
  const told = [];
  const here = { now: 1_800_000_000_000, told };
  const staff = createStaffEvents({
    now: () => ({ ms: here.now, clock: "server" }),
    ready: () => true,
    checks: { face: 5_000, phone: 5_000 },
    record: (event) => told.push(event),
  });
  const rules = createCameraRules({ staff, now: () => here.now, contestId: "c" });
  const sample = (faces) => ({
    status: faces === 1 ? "presence_ok" : faces ? "multiple_faces" : "face_missing",
    faces,
    thumbnail: "small",
    framing: "ok",
  });
  return Object.assign(here, {
    staff,
    /** `scores`: one look each, 0 for none. Returns what the last one said. */
    phone(scores, seconds = 5) {
      let last;
      for (const score of scores) {
        here.now += seconds * 1_000;
        last = rules.phone(score ? { label: "cell phone", score } : null, () => `at ${score}`);
      }
      return last;
    },
    face(looks, faces, person) {
      for (let i = 0; i < looks; i++) {
        here.now += 5_000;
        rules.face(sample(faces), person, () => "frame");
      }
    },
    list: () => told.map(({ kind, severity, evidence }) => [kind, severity, evidence.state]),
  });
}
const WARNED = (kind) => [[kind, "warning", "start"]];

test("a phone needs two of three looks", () => {
  for (const scores of [[0.5], [0.5, 0], [0.5, 0, 0], [0.5, 0, 0, 0.5, 0, 0, 0.5]]) {
    const r = room();
    assert.equal(r.phone(scores).flagged, false);
    assert.deepEqual(r.list(), [], String(scores));
  }
  for (const scores of [
    [0.5, 0.5],
    [0.5, 0, 0.5],
    [0, 0.5, 0.5],
    [0, 0, 0.5, 0, 0.5],
  ]) {
    const r = room();
    assert.equal(r.phone(scores).flagged, true);
    assert.deepEqual(r.list(), WARNED("object_suspected"), String(scores));
  }
});

test("another look is asked for only while it can decide something", () => {
  assert.equal(room().phone([0]).again, false);
  assert.equal(room().phone([0.5]).again, true);
  assert.equal(room().phone([0.5, 0]).again, true, "the third look can still confirm");
  assert.equal(room().phone([0.5, 0, 0]).again, false);
  assert.equal(room().phone([0.5, 0.5]).again, false);
  assert.equal(room().phone([0.5, 0.5, 0]).again, false, "the incident is open already");
});

test("staff get the clearest look, from the time of the first", () => {
  const r = room();
  const began = r.now + 1_000;
  r.phone([0.7, 0, 0.4], 1);
  const { evidence } = r.told[0];
  assert.equal(evidence.score, 0.7);
  assert.equal(evidence.thumbnail, "at 0.7");
  assert.equal(Date.parse(evidence.at), began);
  // Later only one that is clearly better, and it goes with the end.
  r.phone([0.75, 0.9, 0.5]);
  r.phone(Array(13).fill(0));
  assert.deepEqual(r.list(), [
    ["object_suspected", "warning", "start"],
    ["object_suspected", "info", "end"],
  ]);
  assert.equal(r.told[1].evidence.thumbnail, "at 0.9");
  assert.equal(r.told[1].evidence.score, 0.9);
});

test("a phone on the desk is one incident, also when every second look misses it", () => {
  const r = room();
  r.phone(Array.from({ length: 200 }, (_, i) => (i % 2 ? 0.4 : 0)));
  assert.deepEqual(r.list(), WARNED("object_suspected"));
});

test("two looks far apart do not confirm each other", () => {
  const r = room();
  r.phone([0.5, 0.5], 31);
  assert.deepEqual(r.list(), []);
});

test("an incident that ended does not help the next one", () => {
  const r = room();
  r.phone([0.9, 0.9, ...Array(13).fill(0)]);
  assert.equal(r.told.length, 2);
  assert.equal(r.phone([0.4]).flagged, false);
  assert.equal(r.phone([0.5]).flagged, true);
  assert.equal(r.told[2].evidence.thumbnail, "at 0.5");
});

test("nobody means no face and no person", () => {
  const missing = { status: "face_missing" };
  assert.equal(faceHidden(missing, true), true);
  assert.equal(faceHidden(missing, false), false);
  assert.equal(faceHidden(missing, null), false, "without an answer: as before");
  assert.equal(faceHidden({ status: "multiple_faces" }, true), false);

  for (const person of [false, null]) {
    const r = room();
    r.face(2, 0, person);
    assert.deepEqual(r.list(), []);
    r.face(1, 0, person);
    assert.deepEqual(r.list(), WARNED("face_missing"));
    assert.equal(r.told[0].evidence.thumbnail, "frame");
  }
});

test("a face that stays hidden is information after five minutes, once and without a picture", () => {
  const r = room();
  r.face(60, 0, true);
  assert.deepEqual(r.list(), [], "4 min 55 s after the first such look");
  const began = r.now - 59 * 5_000;
  r.face(1, 0, true);
  assert.deepEqual(r.list(), [["face_not_visible", "info", "start"]]);
  assert.match(r.told[0].sentence, /for 5 minutes\. Writing on paper and looking down/);
  assert.equal("thumbnail" in r.told[0].evidence, false);
  assert.equal(Date.parse(r.told[0].evidence.at), began);
  r.face(500, 0, true);
  assert.equal(r.told.length, 1);
  r.face(13, 1, null);
  assert.equal(r.told.length, 2);
  assert.equal(r.told[1].evidence.state, "end");
  assert.equal(r.told[1].evidence.seconds, 560 * 5);
});

test("one look with a face starts the five minutes again", () => {
  const r = room();
  for (let i = 0; i < 20; i++) {
    r.face(59, 0, true);
    r.face(1, 1, null);
  }
  assert.deepEqual(r.list(), []);
});

test("somebody who writes and then leaves is told as absent, as before", () => {
  const r = room();
  r.face(40, 0, true);
  r.face(3, 0, false);
  assert.deepEqual(r.list(), WARNED("face_missing"));
  // Back, still bent over: the absence is over, and hidden time counts from here.
  r.face(14, 0, true);
  assert.deepEqual(r.list()[1], ["face_missing", "info", "end"]);
  r.face(30, 0, true);
  assert.equal(r.told.length, 2);
});

test("a chair where every third look sees a person is not silence", () => {
  const r = room();
  for (let i = 0; i < 30; i++) {
    r.face(2, 0, false);
    r.face(1, 0, true);
  }
  assert.deepEqual(r.list(), [["face_not_visible", "info", "start"]]);
});

test("a second person is told after three looks, also beside a hidden face", () => {
  const r = room();
  r.face(20, 0, true);
  r.face(2, 2, null);
  assert.deepEqual(r.list(), []);
  r.face(1, 2, null);
  assert.deepEqual(r.list(), WARNED("multiple_faces"));
});

test("a detector that hangs or fails answers nothing, in time", async () => {
  assert.equal(await personWithin(new Promise(() => {}), 5), null);
  assert.equal(await personWithin(Promise.reject(new Error("gone")), 5), null);
  assert.equal(await personWithin(Promise.resolve(true), 5), true);
  assert.equal(await personWithin(Promise.resolve(null), 5), null);
});

test("the time with the camera off is nobody's absence", () => {
  const r = room();
  r.face(2, 0, false);
  r.now += 10 * 60_000;
  r.face(1, 0, false);
  r.face(1, 1, false);
  assert.deepEqual(r.list(), []);

  // The same for a person whose face is hidden.
  r.face(2, 0, true);
  r.now += 10 * 60_000;
  r.face(1, 0, true);
  assert.deepEqual(r.list(), []);

  // It is told as before once three looks in a row see nobody.
  r.now += 10 * 60_000;
  r.face(3, 0, false);
  assert.deepEqual(r.list(), WARNED("face_missing"));
  assert.equal(r.told[0].evidence.samples, 3);
});
