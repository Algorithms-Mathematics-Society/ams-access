// Runs the real processDetection of the face scan with one detector answer.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as position from "../../face-position.ts";
import * as frame from "../../face-frame.ts";

const source = readFileSync(new URL("./Stage8_FaceCalibration.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("s.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const named = {};
(function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name) named[node.name.text] = node.getText(ast);
  ts.forEachChild(node, visit);
})(ast);
const code = ts.transpileModule(
  ["keypointAt", "estimatePose", "getPoseLabel", "isInsideGuide", "getQuality", "processDetection"]
    .filter((n) => named[n])
    .map((n) => named[n])
    .join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;

/** One running scan. Each look gets a box in pixels of the 128 x 128 picture. */
function scan() {
  const clock = { now: 0 };
  const shown = {};
  const ref = (current) => ({ current });
  let box = null;
  let picture = { luma: 120 };
  // Every second pixel is brighter by `spread`: noise, or things in a dark room.
  const pixels = () =>
    Uint8ClampedArray.from({ length: 64 * 4 }, (_, i) =>
      i % 4 === 3 ? 255 : picture.luma + ((i >> 2) % 2) * (picture.spread ?? 0)
    );
  const detector = {
    estimateFaces: async () =>
      box ? [{ topLeft: box.slice(0, 2), bottomRight: box.slice(2), landmarks: [] }] : [],
  };
  const captured = [];
  const scope = {
    ...position,
    ...frame,
    performance: { now: () => clock.now },
    blackSinceRef: ref(null),
    severalCamerasRef: ref(false),
    detectorRef: ref(detector),
    detectCanvasRef: ref({
      getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels() }) }),
    }),
    detectionBusyRef: ref(false),
    fallbackStartedRef: ref(false),
    inferenceRef: ref(null),
    attemptRef: ref({ generation: 1 }),
    detectionErrorsRef: ref(0),
    smooth: ref({ cx: 0.5, cy: 0.5, w: 0, h: 0 }),
    keypointsRef: ref(null),
    poseRef: ref({ yaw: 0, pitch: 0, roll: 0 }),
    facePresentRef: ref(false),
    qualityOkRef: ref(false),
    outsideRef: ref(null),
    capturingRef: ref(false),
    capturedRef: ref([false]),
    capturePhaseRef: ref(async () => captured.push(1)),
    holdMsRef: ref(0),
    lockPctRef: ref(0),
    withCameraTimeout: (work) => work,
    CameraTimeoutError: class extends Error {},
    ownsFaceScanAttempt: () => true,
    owns: () => true,
    makeReviewAvailable: assert.fail,
    PHASE_HOLD_MS: 700,
  };
  for (const [setter] of named.processDetection.matchAll(/\bset[A-Z]\w+/g))
    scope[setter] = (value) => (shown[setter[3].toLowerCase() + setter.slice(4)] = value);
  const run = new Function(
    ...Object.keys(scope),
    `let cancelled = false, prevFP = false, prevQK = false, prevGuidance = "", prevPoseLabel = "";
     const generation = 1, EMA = 0.28, DETECT_INTERVAL = 250;
     ${code}; return processDetection;`
  )(...Object.values(scope));
  return {
    scope,
    shown,
    captured,
    async look(next, shows = picture) {
      box = next;
      picture = shows;
      clock.now += 250;
      run({});
      for (let i = 0; i < 20; i++) await Promise.resolve();
      return { shown, held: scope.holdMsRef.current };
    },
  };
}
const look = (box) => scan().look(box);

test("a face too near, too far or beside the guide is told what to do", async () => {
  for (const [box, guidance] of [
    [[10, 5, 118, 125], "Step back a little"],
    [[60, 60, 69, 72], "Move a bit closer"],
    [[90, 40, 126, 90], "Move your face right"],
    [[2, 40, 38, 90], "Move your face left"],
  ]) {
    const { shown, held } = await look(box);
    assert.equal(shown.guidance, guidance);
    assert.equal(shown.facePresent, false, "it still does not count as a face in the guide");
    assert.equal(held, 0);
  }
});

test("no face at all still asks the candidate to come back", async () => {
  assert.equal((await look(null)).shown.guidance, "Please come back into frame");
});

test("a face in the guide starts the hold", async () => {
  const { shown, held } = await look([42, 30, 86, 94]);
  assert.equal(shown.guidance, "Hold still...");
  assert.equal(held, 250);
});

test("a face that left during a capture is told so when the capture ends", async () => {
  const { look, scope, shown, captured } = scan();
  for (let i = 0; i < 3; i++) await look([42, 30, 86, 94]);
  assert.equal(captured.length, 1);
  await look(null);
  // What the scan does when the picture was still too dark.
  scope.capturingRef.current = false;
  shown.guidance = "Adjusting to the light. Hold still";
  await look(null);
  assert.equal(shown.guidance, "Please come back into frame");
});

const BLACK =
  "The picture is black. Open the lens cover, press the camera key, or turn on a light.";
async function looks(it, seconds, picture, box = null) {
  for (let i = 0; i < seconds * 4; i++) await it.look(box, picture);
  return it.shown.guidance;
}

test("a black picture says what to do about it, and stops saying it in the light", async () => {
  for (const covered of [{ luma: 0 }, { luma: 5, spread: 6 }]) {
    const it = scan();
    assert.equal(
      await looks(it, 2, covered),
      "Please come back into frame",
      "the camera may start"
    );
    assert.equal(await looks(it, 2, covered), BLACK);
    assert.equal(await looks(it, 0.25, { luma: 90, spread: 40 }), "Please come back into frame");
    assert.equal(await looks(it, 2, covered), "Please come back into frame", "counted from anew");
    assert.equal(await looks(it, 2, covered), BLACK);
    assert.equal(await looks(it, 0.25, { luma: 90 }, [42, 30, 86, 94]), "Hold still...");
  }
});

test("another camera is offered when there is one", async () => {
  const it = scan();
  it.scope.severalCamerasRef.current = true;
  assert.equal(
    await looks(it, 4, { luma: 0 }),
    "The picture is black. Open the lens cover, press the camera key, turn on a light, or choose another camera."
  );
});

test("a dark room is not a covered camera", async () => {
  for (const room of [
    { luma: 8, spread: 14 },
    { luma: 16, spread: 2 },
  ])
    assert.equal(await looks(scan(), 10, room), "Please come back into frame");
  const face = scan();
  assert.equal(await looks(face, 1, { luma: 3 }, [42, 30, 86, 94]), "Hold still...");
});

test("pixels that cannot be read change nothing", async () => {
  const it = scan();
  const refused = () => {
    throw new DOMException("tainted", "SecurityError");
  };
  it.scope.detectCanvasRef.current = {
    getContext: () => ({ drawImage() {}, getImageData: refused }),
  };
  assert.equal(await looks(it, 5, { luma: 0 }), "Please come back into frame");
  assert.equal(it.scope.detectionErrorsRef.current, 0);
});
