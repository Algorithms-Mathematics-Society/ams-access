/**
 * Spotting a phone in frame.
 *
 * MediaPipe's object detector over the COCO label set, which carries a
 * `cell phone` class. Loaded lazily and only when the exam is running, next
 * to the BlazeFace presence check that already owns the camera.
 *
 * **Advisory, and only ever advisory.** At the resolution a webcam gives, a
 * dark rectangle is a phone, a wallet, a calculator case or a closed book.
 * This produces a flag and a thumbnail for a human to look at. Nothing here
 * decides anything about a candidate.
 *
 * It is now also surfaced to them, as a banner saying the frame will be
 * flagged. That is a deliberate reversal: this file used to argue that
 * telling someone "we think that is a phone" would wreck their sitting, and
 * the quieter reading is that a candidate who has left a phone on the desk
 * by accident would much rather be told while they can still move it than
 * find out from a flag afterwards. It stays a toast, never a block.
 *
 * Offline by construction: the model and the wasm runtime ship in `public/`
 * and are served from the app bundle. The exam machine's CSP and network
 * lockdown permit nothing else, so a fetch to a CDN would simply fail.
 */

/** The COCO classes worth flagging. Deliberately short. */
const WATCHED = new Set(["cell phone"]);

/**
 * Below this, it is a guess rather than a detection.
 *
 * 0.5 was borrowed from the MediaPipe sample pages, which score tidy stock
 * photographs. This runs on a webcam in a bedroom: EfficientDet-Lite0 is
 * already the smallest model in the family, the int8 build is quantised on
 * top of that, and a phone held at arm's length under a ceiling light lands
 * well under half. The cost of being slightly generous is a human glancing
 * at a thumbnail of a wallet, which is the job an invigilator already has.
 */
export const MIN_SCORE = 0.35;

/**
 * What the detector itself is told to discard.
 *
 * Deliberately below `MIN_SCORE`. The detector used to be built with
 * `scoreThreshold: MIN_SCORE`, which meant everything weaker was dropped
 * inside MediaPipe before this file ever saw it -- so "the model scored the
 * phone 0.38" and "the model never loaded" produced exactly the same
 * silence, and neither could be told apart from a room with no phone in it.
 * Keeping the near misses is what makes the threshold tunable from evidence
 * rather than from guessing.
 */
export const DETECT_THRESHOLD = 0.2;

/**
 * The width this detector is fed at.
 *
 * EfficientDet-Lite0 resizes its input to 320x320 internally. It was being
 * handed the BlazeFace canvas, which is 128x128 -- a phone in someone's hand
 * survives that as roughly a dozen pixels, which cannot reach `MIN_SCORE`
 * for any class, so the detector ran for the whole paper and found nothing
 * it was ever capable of finding. Feeding it a frame at its own input width
 * is the difference between "no phones were seen" and "phones could not
 * have been seen".
 *
 * Drawn at the video's aspect ratio rather than squashed into a square: the
 * model letterboxes internally, and a stretched phone matches nothing.
 */
export const DETECT_WIDTH = 320;

/**
 * Draw a video frame into `canvas` at detector resolution.
 *
 * Returns false when the video has no frame yet, so the caller can skip the
 * sample rather than score an empty canvas.
 */
export function drawForObjects(video: HTMLVideoElement, canvas: HTMLCanvasElement): boolean {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return false;
  const w = DETECT_WIDTH;
  const h = Math.max(1, Math.round((DETECT_WIDTH * vh) / vw));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;
  ctx.drawImage(video, 0, 0, w, h);
  return true;
}

/** Dark pictures are brought to this mean brightness (of 255), at most six times. */
const BRIGHT_MEAN = 100;
const BRIGHT_MOST = 6;

/**
 * The pixels of `canvas` as the detector gets them: a dark picture is made
 * brighter. The canvas stays as the camera saw it, because staff get their
 * picture from it. Not for the face detector: it finds fewer faces that way,
 * the noise of the camera grows with the light.
 */
export function pixelsForObjects(canvas: HTMLCanvasElement): ImageData {
  const image = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  const { data } = image;
  let sum = 0;
  for (let i = 0; i < data.length; i += 4)
    sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  const times = Math.min(BRIGHT_MOST, BRIGHT_MEAN / Math.max(1, sum / (data.length / 4)));
  if (times <= 1.2) return image;
  for (let i = 0; i < data.length; i += 4) {
    data[i] *= times;
    data[i + 1] *= times;
    data[i + 2] *= times;
  }
  return image;
}

/** A canvas on the page, its pixels (from `pixelsForObjects`) in a worker. */
export type ObjectInput = HTMLCanvasElement | ImageData;
export type ObjectResult = {
  detections: Array<{
    categories?: Array<{ categoryName?: string; score?: number }>;
    boundingBox?: { height: number };
  }>;
};
export type ObjectDetector = {
  detect: (input: ObjectInput) => ObjectResult | Promise<ObjectResult>;
  close?: () => void;
};

export type ObjectSample = {
  /** The watched label with the highest score, or null. */
  label: string | null;
  score: number;
};

const NO_SIMD =
  "this web engine has no WebAssembly SIMD (macOS before 13.3), nothing the candidate can change";

/** Why there is no phone detection, in one line for the staff. */
export function objectMonitorFailure(error: unknown): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return text.trim().split("\n")[0].slice(0, 200) || "unknown error";
}

/**
 * Load the detector on this thread, or throw. The exam takes it from
 * `object-watch-client.ts`, which prefers a worker.
 *
 * The caller treats a throw as "this machine cannot do object detection"
 * and stops asking -- an old laptop that cannot spare the cycles must not
 * retry every few seconds for two hours.
 */
export async function loadObjectDetector(): Promise<ObjectDetector> {
  const vision = await import("@mediapipe/tasks-vision");
  // Only the SIMD build is shipped (see scripts/setup-mediapipe.mjs).
  if (!(await vision.FilesetResolver.isSimdSupported())) throw new Error(NO_SIMD);
  const files = await vision.FilesetResolver.forVisionTasks("/mediapipe/wasm");
  const detector = await vision.ObjectDetector.createFromOptions(files, {
    // It draws each picture with WebGL. Left alone it takes an OffscreenCanvas,
    // which has no WebGL in WebKitGTK: it loads, and then every look throws. A
    // canvas of the page has it. In a worker there is no page to take one from.
    canvas: typeof document === "undefined" ? undefined : document.createElement("canvas"),
    baseOptions: {
      modelAssetPath: "/mediapipe/efficientdet_lite0.tflite",
      delegate: "CPU",
    },
    runningMode: "IMAGE",
    scoreThreshold: DETECT_THRESHOLD,
    maxResults: 8,
  });
  return {
    detect: (input) =>
      detector.detect("data" in input ? input : pixelsForObjects(input)) as ObjectResult,
    close: () => detector.close(),
  };
}

/** From this score, and this share of the picture's height, somebody is there.
 * The height keeps a portrait on the wall from sitting the exam. */
const PERSON_SCORE = 0.4;
const PERSON_HEIGHT = 0.4;

function personIn(result: ObjectResult, height: number): boolean {
  return (result.detections ?? []).some(
    ({ categories, boundingBox }) =>
      (boundingBox?.height ?? 0) >= PERSON_HEIGHT * height &&
      categories?.some(
        ({ categoryName, score }) => categoryName === "person" && (score ?? 0) >= PERSON_SCORE
      )
  );
}

/** The highest-scoring watched object in one frame. */
export function watchedObject(result: ObjectResult): ObjectSample {
  let best: ObjectSample = { label: null, score: 0 };
  for (const detection of result.detections ?? []) {
    for (const category of detection.categories ?? []) {
      const name = (category.categoryName ?? "").toLowerCase();
      const score = category.score ?? 0;
      if (!WATCHED.has(name)) continue;
      if (score >= MIN_SCORE && score > best.score) best = { label: name, score };
    }
  }
  return best;
}

/** One frame's worth of detector output. */
export type ObjectFrame = {
  /** The watched object worth acting on, or null. */
  found: ObjectSample | null;
  /**
   * Everything the detector saw at all, best first, watched or not.
   *
   * Carried purely so a failure to flag can be diagnosed: "laptop 0.71,
   * person 0.64" says the model is working and the phone simply did not
   * score, which is a different problem from an empty list.
   */
  candidates: ObjectSample[];
  /** Somebody is in the picture, whether or not the face can be seen. */
  person: boolean;
};

/**
 * Sample one frame.
 *
 * `found` is null when nothing watched cleared `MIN_SCORE`, so the caller
 * acts on the interesting case rather than a steady stream of "no phone".
 */
export async function sampleObjects(
  canvas: HTMLCanvasElement,
  detector: ObjectDetector
): Promise<ObjectFrame> {
  const result = await detector.detect(canvas);
  const candidates: ObjectSample[] = [];
  for (const detection of result.detections ?? []) {
    for (const category of detection.categories ?? []) {
      const label = (category.categoryName ?? "").toLowerCase();
      if (label) candidates.push({ label, score: category.score ?? 0 });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = watchedObject(result);
  return {
    found: best.label ? best : null,
    candidates: candidates.slice(0, 6),
    person: personIn(result, canvas.height),
  };
}
