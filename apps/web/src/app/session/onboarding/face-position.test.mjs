// The scan told every candidate it could see but not use "Please come back into
// frame": one who sat too near the camera moved nearer, until the time was up.
import test from "node:test";
import assert from "node:assert/strict";
import { faceQuality, insideGuide, moveIntoGuide } from "./face-position.ts";

const level = { yaw: 0, pitch: 0, roll: 0 };
const good = { cx: 0.5, cy: 0.48, w: 0.35, h: 0.5 };

test("a well placed face may be captured", () => {
  assert.equal(insideGuide(good), true);
  assert.deepEqual(faceQuality(good, level), { ok: true, hint: "Hold still..." });
});

test("a face outside the guide is told which way to go", () => {
  for (const [change, hint] of [
    [{ w: 0.8, h: 0.9 }, "Step back a little"],
    [{ h: 0.95 }, "Step back a little"],
    [{ w: 0.08, h: 0.11 }, "Move a bit closer"],
    // The preview is a mirror: a high cx is on the left of it.
    [{ cx: 0.85 }, "Move your face right"],
    [{ cx: 0.15 }, "Move your face left"],
    [{ cy: -0.05 }, "Move your face down"],
    [{ cy: 1 }, "Move your face up"],
  ]) {
    const box = { ...good, ...change };
    assert.equal(insideGuide(box), false, JSON.stringify(change));
    assert.equal(moveIntoGuide(box), hint);
  }
});

test("the borders of the guide stay where they were", () => {
  for (const w of [0.1, 0.72]) assert.equal(insideGuide({ ...good, w }), true);
  for (const w of [0.099, 0.721]) assert.equal(insideGuide({ ...good, w }), false);
  for (const h of [0.12, 0.92]) assert.equal(insideGuide({ ...good, h }), true);
  for (const h of [0.119, 0.921]) assert.equal(insideGuide({ ...good, h }), false);
  // 0.22 * sqrt(1.8) = 0.2952 to each side of the middle.
  assert.equal(insideGuide({ ...good, cx: 0.5 + 0.295 }), true);
  assert.equal(insideGuide({ ...good, cx: 0.5 + 0.296 }), false);
});

test("inside the guide a turned, tilted, low or high face still waits", () => {
  assert.equal(faceQuality(good, { ...level, roll: 31 }).hint, "Keep your head level");
  assert.equal(faceQuality(good, { ...level, yaw: -23 }).hint, "Look straight at the camera");
  assert.equal(faceQuality({ ...good, cy: 0.1 }, level).hint, "Move your face down");
  assert.equal(faceQuality({ ...good, cy: 0.9 }, level).hint, "Move your face up");
});
