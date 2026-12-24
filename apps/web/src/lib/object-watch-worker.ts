/**
 * The object detector in a worker: loading it takes seconds on a slow
 * computer, and so does each look, and neither may hold up the editor.
 * Its other half is `object-watch-client.ts`.
 */
import { loadObjectDetector, objectMonitorFailure, type ObjectDetector } from "./object-watch.ts";

export type WorkerReply =
  | { type: "ready" }
  | { type: "failed"; message: string }
  | { type: "result"; id: number; result: Awaited<ReturnType<ObjectDetector["detect"]>> }
  | { type: "error"; id: number };

const reply = (message: WorkerReply) => self.postMessage(message);

// The detector draws each picture with WebGL. WebKit on Linux has none in a
// worker: say so before loading anything, and the page takes over at once.
const canDraw = () =>
  typeof OffscreenCanvas !== "undefined" && !!new OffscreenCanvas(1, 1).getContext("webgl2");

const detector = canDraw()
  ? loadObjectDetector()
  : Promise.reject(new Error("no WebGL in a worker"));
detector.then(
  () => reply({ type: "ready" }),
  (error) => reply({ type: "failed", message: objectMonitorFailure(error) })
);

self.onmessage = async (event: MessageEvent<{ id: number; frame: ImageData }>) => {
  const { id, frame } = event.data;
  try {
    const { detections } = await (await detector).detect(frame);
    reply({
      type: "result",
      id,
      result: {
        detections: detections.map(({ categories, boundingBox }) => ({
          boundingBox: boundingBox && { height: boundingBox.height },
          categories: categories?.map(({ categoryName, score }) => ({ categoryName, score })),
        })),
      },
    });
  } catch {
    reply({ type: "error", id });
  }
};
