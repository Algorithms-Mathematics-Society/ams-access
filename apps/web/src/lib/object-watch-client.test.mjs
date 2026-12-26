import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { loadBackgroundObjectDetector, ObjectMonitorLost } from "./object-watch-client.ts";

const settle = () => new Promise(setImmediate);
const PHONE = { detections: [{ categories: [{ categoryName: "cell phone", score: 0.8 }] }] };
const frame = () => ({ data: new Uint8ClampedArray(4) });

function fakeWorker() {
  const worker = {
    posted: [],
    terminated: 0,
    postMessage: (message, transfer) => worker.posted.push({ ...message, transfer }),
    terminate: () => worker.terminated++,
    say: (data) => worker.onmessage({ data }),
  };
  return worker;
}
function page() {
  const here = { loads: 0, looks: 0, closed: 0, broken: false };
  here.load = async () => {
    here.loads++;
    if (here.broken) throw new Error("no wasm here either");
    return { detect: () => (here.looks++, PHONE), close: () => here.closed++ };
  };
  return here;
}

test("the worker does the work and the page loads nothing", async () => {
  const worker = fakeWorker();
  const here = page();
  const loading = loadBackgroundObjectDetector(() => worker, here.load);
  worker.say({ type: "ready" });
  const detector = await loading;
  const picture = frame();
  const [first, second] = [detector.detect(picture), detector.detect(frame())];
  assert.deepEqual(worker.posted[0].transfer, [picture.data.buffer]);
  worker.say({ type: "result", id: 1, result: { detections: [] } });
  worker.say({ type: "result", id: 0, result: PHONE });
  assert.deepEqual(await first, PHONE);
  assert.deepEqual((await second).detections, []);
  detector.close();
  assert.equal(worker.terminated, 1);
  assert.equal(here.loads, 0);
});

test("a computer that cannot use the worker gets the detector on the page", async () => {
  const starts = {
    "no worker at all": () => {
      throw new Error("SecurityError");
    },
    "the detector refuses": () => {
      const worker = fakeWorker();
      setImmediate(() => worker.say({ type: "failed", message: "no document" }));
      return worker;
    },
    "the file does not load": () => {
      const worker = fakeWorker();
      setImmediate(() => worker.onerror());
      return worker;
    },
  };
  for (const [name, start] of Object.entries(starts)) {
    const here = page();
    const detector = await loadBackgroundObjectDetector(start, here.load);
    assert.deepEqual(await detector.detect(frame()), PHONE, name);
    assert.equal(here.loads, 1);
  }
});

test("a worker that never answers is replaced in time, also in the middle of the exam", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const silent = fakeWorker();
    const here = page();
    const loading = loadBackgroundObjectDetector(() => silent, here.load);
    mock.timers.tick(45_000);
    await (await loading).detect(frame());
    assert.equal(silent.terminated, 1);
    assert.equal(here.looks, 1);

    const worker = fakeWorker();
    const later = page();
    const starting = loadBackgroundObjectDetector(() => worker, later.load);
    worker.say({ type: "ready" });
    const detector = await starting;
    const look = detector.detect(frame());
    mock.timers.tick(20_000);
    assert.deepEqual(await look, PHONE, "the same look is answered by the page");
    await detector.detect(frame());
    assert.equal(later.loads, 1);
    assert.equal(later.looks, 2);
  } finally {
    mock.timers.reset();
  }
});

test("when neither works the staff hear of it once", async () => {
  const broken = page();
  broken.broken = true;
  await assert.rejects(
    loadBackgroundObjectDetector(() => {
      throw new Error("SecurityError");
    }, broken.load),
    /no wasm here either/
  );
  const worker = fakeWorker();
  const loading = loadBackgroundObjectDetector(() => worker, broken.load);
  worker.say({ type: "ready" });
  const detector = await loading;
  const look = detector.detect(frame());
  worker.onerror();
  await assert.rejects(look, ObjectMonitorLost);
});

test("a detector closed while the page takes over is closed too", async () => {
  const worker = fakeWorker();
  const here = page();
  const loading = loadBackgroundObjectDetector(() => worker, here.load);
  worker.say({ type: "ready" });
  const detector = await loading;
  const look = detector.detect(frame());
  worker.onerror();
  detector.close();
  await look.catch(() => {});
  await settle();
  assert.equal(here.closed, here.loads);
});

test("a detector that fails while it is closed leaves the page alone", async () => {
  // The exam closes it in the clean-up of an effect: whatever is thrown there
  // takes the whole page down. MediaPipe has thrown on Linux at that place.
  const detector = await loadBackgroundObjectDetector(
    () => {
      throw new Error("no worker");
    },
    async () => ({
      detect: () => PHONE,
      close: () => {
        throw new WebAssembly.RuntimeError("call_indirect to a null table entry");
      },
    })
  );
  detector.close();
});

test("a detector that comes when nobody waits any more is closed and never used", async () => {
  const worker = fakeWorker();
  let arrive;
  const here = { looks: 0, closed: 0 };
  const loading = loadBackgroundObjectDetector(
    () => worker,
    () => new Promise((done) => (arrive = done))
  );
  worker.say({ type: "ready" });
  const detector = await loading;
  const look = detector.detect(frame());
  worker.onerror();
  await settle();
  detector.close();
  arrive({ detect: () => (here.looks++, PHONE), close: () => here.closed++ });
  await assert.rejects(look);
  assert.deepEqual(here, { looks: 0, closed: 1 });
});
