import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import {
  DETECT_THRESHOLD,
  DETECT_WIDTH,
  MIN_SCORE,
  drawForObjects,
  pixelsForObjects,
  sampleObjects,
  watchedObject,
} from "./object-watch.ts";

function fakeCanvas() {
  const drawn = [];
  return {
    width: 128,
    height: 128,
    getContext: () => ({
      drawImage: (_source, x, y, w, h) => drawn.push({ x, y, w, h }),
    }),
    drawn,
  };
}

test("the detector is fed at its own input width, not the presence canvas size", () => {
  // The bug this pins: `sampleObjects` was handed the 128x128 BlazeFace
  // canvas. EfficientDet-Lite0 resizes to 320x320, so a phone in someone's
  // hand arrived as roughly a dozen pixels and could not reach any score
  // threshold. Phone detection ran all paper and was incapable of a hit.
  const canvas = fakeCanvas();
  assert.equal(drawForObjects({ videoWidth: 640, videoHeight: 480 }, canvas), true);
  assert.equal(canvas.width, DETECT_WIDTH);
  assert.ok(DETECT_WIDTH > 128, "must exceed the presence canvas");
  assert.deepEqual(canvas.drawn, [{ x: 0, y: 0, w: 320, h: 240 }]);
});

test("the frame keeps the camera's aspect ratio", () => {
  // Squashing 16:9 into a square makes a stretched phone, which matches
  // nothing: the model letterboxes internally and expects true proportions.
  for (const [vw, vh, expected] of [
    [640, 480, 240],
    [1280, 720, 180],
    [640, 640, 320],
  ]) {
    const canvas = fakeCanvas();
    drawForObjects({ videoWidth: vw, videoHeight: vh }, canvas);
    assert.equal(canvas.height, expected, `${vw}x${vh}`);
  }
});

test("a camera with no frame yet is skipped rather than scored blank", () => {
  for (const video of [
    { videoWidth: 0, videoHeight: 0 },
    { videoWidth: 640, videoHeight: 0 },
    { videoWidth: 0, videoHeight: 480 },
  ]) {
    const canvas = fakeCanvas();
    assert.equal(drawForObjects(video, canvas), false);
    assert.deepEqual(canvas.drawn, [], "nothing drawn");
  }
});

test("a canvas without a 2d context reports failure instead of throwing", () => {
  const canvas = { width: 0, height: 0, getContext: () => null };
  assert.equal(drawForObjects({ videoWidth: 640, videoHeight: 480 }, canvas), false);
});

/** A canvas of one colour, with what was written back to it. */
function grey(value) {
  const written = [];
  const image = () => ({
    data: new Uint8ClampedArray([value, value, value, 255, value, value, value, 255]),
  });
  return {
    width: 2,
    height: 1,
    written,
    getContext: () => ({ getImageData: image, putImageData: (...it) => written.push(it) }),
  };
}

test("a dark picture is made brighter for the detector, and only for it", () => {
  const seen = (value) => {
    const canvas = grey(value);
    const { data } = pixelsForObjects(canvas);
    assert.equal(canvas.written.length, 0, "staff get their picture from this canvas");
    assert.equal(data[3], 255);
    return data[0];
  };
  assert.equal(seen(130), 130, "a normal picture stays as it is");
  assert.equal(seen(90), 90, "and so does one that is nearly normal");
  assert.equal(seen(50), 100);
  assert.equal(seen(25), 100);
  assert.equal(seen(5), 30, "at most six times");
  assert.equal(seen(0), 0);
});

test("a person counts when it is large enough to sit at this computer", async () => {
  const canvas = { width: 320, height: 240 };
  const look = async (score, height, categoryName = "person") =>
    (
      await sampleObjects(canvas, {
        detect: () => ({
          detections: [{ categories: [{ categoryName, score }], boundingBox: { height } }],
        }),
      })
    ).person;
  assert.equal(await look(0.4, 200), true);
  assert.equal(await look(0.39, 200), false, "too unsure");
  assert.equal(await look(0.9, 90), false, "a portrait on the wall");
  assert.equal(await look(0.9, 200, "teddy bear"), false);
  const bare = { detect: () => ({ detections: [{ categories: [{ categoryName: "person" }] }] }) };
  assert.equal((await sampleObjects(canvas, bare)).person, false);
});

test("only watched classes are reported, and only above the threshold", () => {
  assert.equal(watchedObject({ detections: [] }).label, null);
  assert.equal(
    watchedObject({
      detections: [{ categories: [{ categoryName: "laptop", score: 0.99 }] }],
    }).label,
    null,
    "a laptop is the exam machine"
  );
  assert.equal(
    watchedObject({
      detections: [{ categories: [{ categoryName: "cell phone", score: 0.31 }] }],
    }).label,
    null,
    "a low score is a guess"
  );
  const hit = watchedObject({
    detections: [
      { categories: [{ categoryName: "cell phone", score: 0.62 }] },
      { categories: [{ categoryName: "Cell Phone", score: 0.88 }] },
    ],
  });
  assert.equal(hit.label, "cell phone", "matched case-insensitively");
  assert.equal(hit.score, 0.88, "the highest-scoring box wins");
});

test("malformed detector output does not throw", () => {
  assert.equal(watchedObject({ detections: [{}] }).label, null);
  assert.equal(watchedObject({ detections: [{ categories: [{}] }] }).label, null);
  assert.equal(watchedObject({}).label, null);
});

test("the detector keeps near misses so a non-flag can be told apart from a dead model", async () => {
  // Built with scoreThreshold: MIN_SCORE, MediaPipe dropped everything
  // weaker before this file saw it, so "scored the phone 0.31" and "never
  // loaded" were the same silence. They want opposite fixes.
  assert.ok(DETECT_THRESHOLD < MIN_SCORE, "detector must be looser than the acting threshold");

  const detector = {
    detect: () => ({
      detections: [
        { categories: [{ categoryName: "laptop", score: 0.71 }] },
        { categories: [{ categoryName: "cell phone", score: 0.28 }] },
      ],
    }),
  };
  const frame = await sampleObjects({}, detector);
  assert.equal(frame.found, null, "0.28 is below MIN_SCORE, so nothing is flagged");
  assert.deepEqual(
    frame.candidates.map((c) => c.label),
    ["laptop", "cell phone"],
    "but the near miss is still visible, best score first"
  );
});

test("a webcam-grade phone score is flagged now that the bar is not a stock-photo bar", async () => {
  const detector = {
    detect: () => ({ detections: [{ categories: [{ categoryName: "cell phone", score: 0.42 }] }] }),
  };
  assert.equal((await sampleObjects({}, detector)).found?.label, "cell phone");
  assert.ok(MIN_SCORE <= 0.42, "0.42 is a realistic handheld-phone score on int8 Lite0");
});

test("an empty candidate list is distinguishable from a quiet one", async () => {
  const detector = { detect: () => ({ detections: [] }) };
  const frame = await sampleObjects({}, detector);
  assert.equal(frame.found, null);
  assert.deepEqual(frame.candidates, []);
});

const canvasWith = (context) =>
  class {
    getContext() {
      return context;
    }
  };

/** As MediaPipe does it: without a canvas of ours it takes an OffscreenCanvas,
 * loads without WebGL too, and only the look throws. */
function loadIn(engine) {
  const vision = {
    FilesetResolver: { isSimdSupported: async () => true, forVisionTasks: async () => ({}) },
    ObjectDetector: {
      createFromOptions: async (_files, { canvas = new engine.OffscreenCanvas(1, 1) }) => ({
        detect() {
          if (!canvas.getContext("webgl2")) throw new TypeError("GLctx is undefined");
          return { detections: [] };
        },
        close() {},
      }),
    },
  };
  const source = readFileSync(new URL("./object-watch.ts", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(code, { exports, require: () => vision, ...engine });
  return exports.loadObjectDetector();
}

test("on the page the detector draws where the Linux engine has WebGL", async () => {
  const PageCanvas = canvasWith({});
  const detector = await loadIn({
    OffscreenCanvas: canvasWith(null),
    document: { createElement: () => new PageCanvas() },
  });
  assert.equal((await detector.detect({ data: [] })).detections.length, 0);
});

test("in a worker the detector takes the canvas of the worker", async () => {
  const detector = await loadIn({ OffscreenCanvas: canvasWith({}) });
  assert.equal((await detector.detect({ data: [] })).detections.length, 0);
});
