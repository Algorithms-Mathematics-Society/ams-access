import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ENTRY_RETRY_MS,
  HELD_PHOTOS,
  INTERVAL_MS,
  INTERVAL_PHOTO_QUALITY,
  INTERVAL_PHOTO_WIDTH,
  JITTER_MS,
  MIN_PLAUSIBLE_BYTES,
  PHOTO_QUALITY,
  PHOTO_WIDTH,
  base64Bytes,
  captureFrame,
  firstPhotoNumber,
  holdPhoto,
  isPlausiblePhoto,
  jitterOffset,
  scaledSize,
  sendEntryPhoto,
  sendHeldPhoto,
  stripDataUrl,
} from "./identity-photo.ts";

test("the data-URL prefix is stripped, and a bare payload is left alone", () => {
  assert.equal(stripDataUrl("data:image/jpeg;base64,AAECAw=="), "AAECAw==");
  assert.equal(stripDataUrl("AAECAw=="), "AAECAw==");
});

test("byte length is computed without decoding", () => {
  assert.equal(base64Bytes(""), 0);
  assert.equal(base64Bytes("AAECAw=="), 4);
  assert.equal(base64Bytes("AAEC"), 3);
  // A real payload arrives wrapped; newlines must not inflate the count.
  assert.equal(base64Bytes("AAEC\nAAEC"), 6);
});

test("a frame too small to be a face is rejected", () => {
  // A camera that opened but produced nothing encodes to a few hundred bytes
  // of flat colour. That must not reach an invigilator as evidence.
  assert.equal(isPlausiblePhoto("A".repeat(400)), false);
  assert.equal(isPlausiblePhoto("A".repeat(MIN_PLAUSIBLE_BYTES * 2)), true);
});

test("aspect ratio is preserved and the frame is never upscaled", () => {
  assert.deepEqual(scaledSize(1280, 720), { width: 640, height: 360 });
  // A 320px webcam keeps its own size rather than being blurred up to 640.
  assert.deepEqual(scaledSize(320, 240), { width: 320, height: 240 });
  assert.equal(scaledSize(1920, 1080).width, PHOTO_WIDTH);
});

test("a video with no metadata yet does not produce a zero-sized canvas", () => {
  const size = scaledSize(0, 0);
  assert.ok(size.width > 0 && size.height > 0);
});

test("no video means no photo, and no exception", () => {
  assert.equal(captureFrame(null), null);
});

test("a canvas the browser will not encode yields null rather than throwing", () => {
  const video = { videoWidth: 1280, videoHeight: 720 };
  const brokenCanvas = () => ({
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    toDataURL() {
      throw new Error("tainted canvas");
    },
  });
  assert.equal(captureFrame(video, brokenCanvas), null);
});

test("a context the browser refuses to give is not fatal", () => {
  const video = { videoWidth: 640, videoHeight: 480 };
  const noContext = () => ({ width: 0, height: 0, getContext: () => null });
  assert.equal(captureFrame(video, noContext), null);
});

test("a good frame comes back as bare base64 at the scaled size", () => {
  const video = { videoWidth: 1280, videoHeight: 720 };
  let drawn = null;
  const canvas = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage(_source, _x, _y, w, h) {
        drawn = { w, h };
      },
    }),
    toDataURL: () => `data:image/jpeg;base64,${"A".repeat(MIN_PLAUSIBLE_BYTES * 2)}`,
  };
  const out = captureFrame(video, () => canvas);
  assert.ok(out && !out.startsWith("data:"));
  assert.deepEqual(drawn, { w: 640, h: 360 });
  assert.equal(canvas.width, 640);
  assert.equal(canvas.height, 360);
});

test("an empty frame is dropped even though encoding succeeded", () => {
  const video = { videoWidth: 640, videoHeight: 480 };
  const blank = {
    width: 0,
    height: 0,
    getContext: () => ({ drawImage() {} }),
    // A black 640x480 JPEG really is this small.
    toDataURL: () => "data:image/jpeg;base64,AAECAw==",
  };
  assert.equal(
    captureFrame(video, () => blank),
    null
  );
});

test("the capture interval is short enough to catch a swap", () => {
  // Two minutes. Half an hour was a window a substitution fits inside
  // comfortably. Must stay in step with INTERVAL_MINUTES in amsaccess's
  // src/lib/invigilation-timeline.ts, or a strip with a real hole in it
  // reads as one continuous clean sitting.
  assert.equal(INTERVAL_MS, 2 * 60 * 1000);
  const twoHourPaper = Math.floor((2 * 60 * 60 * 1000) / INTERVAL_MS);
  assert.equal(twoHourPaper, 60);
});

test("an interval frame is cheaper than the portraits either side of it", () => {
  // Sixty frames per candidate across a hall, against two that an
  // invigilator actually studies beside a name.
  assert.ok(INTERVAL_PHOTO_WIDTH < PHOTO_WIDTH);
  assert.ok(INTERVAL_PHOTO_QUALITY < PHOTO_QUALITY);
});

test("jitter is bounded and centred on zero", () => {
  assert.equal(
    jitterOffset(() => 0),
    -JITTER_MS
  );
  assert.equal(
    jitterOffset(() => 1),
    JITTER_MS
  );
  assert.equal(
    jitterOffset(() => 0.5),
    0
  );
});

const entryPhoto = () => ({ session: "s", number: 0, tries: 0, sent: false });
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("an entry photo that did not arrive is taken again, until it has", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const answers = [false, false, true];
  const entry = entryPhoto();
  sendEntryPhoto(entry, async () => answers.shift());
  await settle();
  assert.equal(answers.length, 2, "the first one goes out at once");
  for (const pause of ENTRY_RETRY_MS) {
    t.mock.timers.tick(pause);
    await settle();
  }
  assert.deepEqual([entry.sent, entry.tries, answers.length], [true, 3, 0]);
});

test("the entry photo is tried four times at most, also when the camera comes back", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let sent = 0;
  const send = async () => (sent++, false);
  const entry = entryPhoto();
  const stop = sendEntryPhoto(entry, send);
  await settle();
  stop();
  t.mock.timers.tick(100_000);
  await settle();
  assert.equal(sent, 1, "nothing is taken after the stop");
  for (let round = 0; round < 3; round++) {
    sendEntryPhoto(entry, send);
    await settle();
    for (const pause of ENTRY_RETRY_MS) {
      t.mock.timers.tick(pause);
      await settle();
    }
  }
  assert.equal(sent, ENTRY_RETRY_MS.length + 1);
});

test("a photo that arrives after the stop is not sent again", async () => {
  const entry = entryPhoto();
  let arrive;
  let sent = 0;
  const stop = sendEntryPhoto(entry, () => (sent++, new Promise((resolve) => (arrive = resolve))));
  stop();
  arrive(true);
  await settle();
  sendEntryPhoto(entry, async () => (sent++, true));
  await settle();
  assert.equal(sent, 1);
});

test("a camera that is off uses up no try, and the photo comes when it is on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let on = false;
  const entry = entryPhoto();
  sendEntryPhoto(entry, async () => (on ? true : null));
  await settle();
  for (let look = 0; look < 20; look++) {
    t.mock.timers.tick(ENTRY_RETRY_MS[0]);
    await settle();
  }
  assert.deepEqual([entry.sent, entry.tries], [false, 0]);
  on = true;
  t.mock.timers.tick(ENTRY_RETRY_MS[0]);
  await settle();
  assert.deepEqual([entry.sent, entry.tries], [true, 1]);
});

test("a later sitting never takes the number of an earlier frame", () => {
  const start = "2026-12-24T07:48:04.639849Z";
  const at = (seconds) => firstPhotoNumber(start, Date.parse(start) + seconds * 1_000);
  assert.equal(at(3), 0);
  assert.equal(firstPhotoNumber(null, Date.now()), 0);
  assert.equal(at(-60), 0, "a clock that is behind");
  // The most frames a sitting can send: the entry, one each interval, the exit.
  const shortest = (INTERVAL_MS - JITTER_MS) / 1_000;
  for (const minutes of [2, 5, 45, 180, 1_400]) {
    const last = Math.floor((minutes * 60) / shortest) + 1;
    assert.ok(at(minutes * 60) > last, `${minutes} minutes`);
  }
  assert.ok(at(30 * 86_400) + 900 <= 9_999, "the server's limit");
});

const waiting = (...numbers) => numbers.map((number) => ({ session: "s", number, image: "i" }));

test("photos that wait stay few and cover the whole time without a connection", () => {
  const held = [];
  for (let number = 1; number <= 60; number++) holdPhoto(held, waiting(number)[0]);
  const numbers = held.map((photo) => photo.number);
  assert.equal(numbers.length, HELD_PHOTOS);
  assert.deepEqual([numbers[0], numbers.at(-1)], [1, 60], "the first and the last stay");
  const gaps = numbers.slice(1).map((number, at) => number - numbers[at]);
  assert.ok(Math.max(...gaps) <= 30, `no half of the time without a photo: ${numbers}`);
});

test("a photo that waits is gone only when it arrived", async () => {
  const held = waiting(1, 2);
  assert.equal(await sendHeldPhoto(held, async () => false), false);
  assert.deepEqual(held, waiting(1, 2));
  const sent = [];
  while (await sendHeldPhoto(held, async (photo) => sent.push(photo.number) > 0));
  assert.deepEqual([sent, held], [[1, 2], []]);
});

test("a photo dropped while it was being sent takes no other with it", async () => {
  const held = waiting(1, 2, 3);
  await sendHeldPhoto(held, async () => !!held.splice(0, 1));
  assert.deepEqual(held, waiting(2, 3));
});
