// Runs the real processDetection of the face scan with one detector answer.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as position from "../../face-position.ts";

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
  const shown = {};
  const ref = (current) => ({ current });
  let box = null;
  const detector = {
    estimateFaces: async () =>
      box ? [{ topLeft: box.slice(0, 2), bottomRight: box.slice(2), landmarks: [] }] : [],
  };
  const captured = [];
  const scope = {
    ...position,
    detectorRef: ref(detector),
    detectCanvasRef: ref({ getContext: () => ({ drawImage() {} }) }),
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
    async look(next) {
      box = next;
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
