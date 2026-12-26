import { letGo } from "./let-go.ts";
import {
  loadObjectDetector,
  pixelsForObjects,
  type ObjectDetector,
  type ObjectInput,
  type ObjectResult,
} from "./object-watch.ts";
import type { WorkerReply } from "./object-watch-worker.ts";

/** Longer than a very slow computer needs; after it the page does the work. */
const LOAD_MS = 45_000;
const DETECT_MS = 20_000;

type WorkerLike = Pick<
  Worker,
  "postMessage" | "terminate" | "onmessage" | "onerror" | "onmessageerror"
>;

const startWorker = (): WorkerLike =>
  new Worker(new URL("./object-watch-worker.ts", import.meta.url));

/** The detector in a worker, or a rejection when this web engine cannot have it there. */
function detectorInWorker(start: () => WorkerLike): Promise<ObjectDetector> {
  return new Promise((ready, unusable) => {
    const worker = start();
    const waiting = new Map<
      number,
      { done(result: ObjectResult): void; fail(error: Error): void }
    >();
    let next = 0;
    let gone: Error | null = null;
    const stop = (reason: string) => {
      gone ??= new Error(reason);
      clearTimeout(timer);
      worker.terminate();
      unusable(gone);
      for (const { fail } of waiting.values()) fail(gone);
      waiting.clear();
    };
    const timer = setTimeout(() => stop("the detector did not start in time"), LOAD_MS);
    worker.onerror = () => stop("the detector stopped");
    worker.onmessageerror = () => stop("the detector could not answer");
    worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
      if (data.type === "failed") return stop(data.message);
      if (data.type === "error") return stop("the detector failed on a picture");
      if (data.type === "result") {
        waiting.get(data.id)?.done(data.result);
        waiting.delete(data.id);
        return;
      }
      clearTimeout(timer);
      ready({
        detect: (input) =>
          new Promise((resolve, reject) => {
            if (gone) return reject(gone);
            const frame = "data" in input ? input : pixelsForObjects(input);
            const id = next++;
            const late = setTimeout(() => stop("the detector did not answer"), DETECT_MS);
            waiting.set(id, {
              done: (result) => (clearTimeout(late), resolve(result)),
              fail: (error) => (clearTimeout(late), reject(error)),
            });
            worker.postMessage({ id, frame }, [frame.data.buffer]);
          }),
        close: () => stop("closed"),
      });
    };
  });
}

/** Phone detection ended in the middle of the exam and cannot be started again. */
export class ObjectMonitorLost extends Error {}

/**
 * The object detector away from the page's own thread. Where a worker cannot
 * run it, or stops, the page runs it itself, as it always did, so a look is
 * late at most and never missing. Rejects only when neither works.
 */
export async function loadBackgroundObjectDetector(
  start: () => WorkerLike = startWorker,
  loadHere: () => Promise<ObjectDetector> = loadObjectDetector
): Promise<ObjectDetector> {
  let onPage = false;
  const takeOver = () => {
    onPage = true;
    return loadHere();
  };
  let current = await detectorInWorker(start).catch(takeOver);
  let closed = false;
  return {
    async detect(input: ObjectInput) {
      try {
        return await current.detect(input);
      } catch (error) {
        if (closed || onPage) throw error;
        current = await takeOver().catch((reason) => {
          throw new ObjectMonitorLost(reason instanceof Error ? reason.message : String(reason));
        });
        if (closed) {
          letGo(current);
          throw error;
        }
        return current.detect(input);
      }
    },
    close() {
      closed = true;
      letGo(current);
    },
  };
}
