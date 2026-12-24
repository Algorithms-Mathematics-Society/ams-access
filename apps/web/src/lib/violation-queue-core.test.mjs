import test from "node:test";
import assert from "node:assert/strict";

import {
  ViolationQueue,
  isPermanentFailure,
  MAX_PENDING,
  STORAGE_FULL_KIND,
  storageKey,
} from "./violation-queue-core.ts";

/** A Map-backed store that can be made to fail, like a full quota. */
class FakeStore {
  constructor() {
    this.map = new Map();
    this.failWrites = false;
  }
  getItem(k) {
    return this.map.has(k) ? this.map.get(k) : null;
  }
  setItem(k, v) {
    if (this.failWrites) throw new Error("QuotaExceededError");
    this.map.set(k, v);
  }
}

class ApiError extends Error {
  constructor(status) {
    super(`status ${status}`);
    this.status = status;
  }
}

function setup(send = async () => ({})) {
  const store = new FakeStore();
  return { store, queue: new ViolationQueue(store, send, "s1") };
}

function stored(store) {
  return JSON.parse(store.getItem(storageKey("s1")) ?? "[]");
}

// ── durability ────────────────────────────────────────────────────────────

test("an event is persisted before any delivery is attempted", () => {
  const { store, queue } = setup();
  queue.enqueue({ kind: "vm_detected", severity: "critical" });

  assert.equal(queue.pendingCount(), 1);
  assert.equal(stored(store)[0].kind, "vm_detected");
});

test("enqueue stamps occurred_at so detection time is not lost in the queue", () => {
  const { store, queue } = setup();
  queue.enqueue({ kind: "focus_lost" });

  const at = stored(store)[0].occurred_at;
  assert.ok(at, "must carry a client timestamp");
  assert.ok(!Number.isNaN(Date.parse(at)));
});

test("an explicit occurred_at is preserved rather than overwritten", () => {
  const { store, queue } = setup();
  queue.enqueue({ kind: "focus_lost", occurred_at: "2026-01-01T00:00:00.000Z" });

  assert.equal(stored(store)[0].occurred_at, "2026-01-01T00:00:00.000Z");
});

// ── delivery ──────────────────────────────────────────────────────────────

test("a successful flush delivers and clears the queue", async () => {
  const sent = [];
  const { queue } = setup(async (batch) => sent.push(...batch));

  queue.enqueue({ kind: "vm_detected" });
  queue.enqueue({ kind: "focus_lost" });

  assert.equal(await queue.flush(), 2);
  assert.equal(queue.pendingCount(), 0);
  assert.deepEqual(
    sent.map((e) => e.kind),
    ["vm_detected", "focus_lost"]
  );
});

test("events stay queued when the network is down", async () => {
  const { queue } = setup(async () => {
    throw new Error("offline");
  });
  queue.enqueue({ kind: "network_lost" });

  assert.equal(await queue.flush(), 0);
  assert.equal(queue.pendingCount(), 1, "a failed delivery must not lose the event");
});

test("a queued event goes out once the network returns", async () => {
  let online = false;
  const sent = [];
  const { queue } = setup(async (batch) => {
    if (!online) throw new Error("offline");
    sent.push(...batch);
  });

  queue.enqueue({ kind: "screen_share_detected" });
  await queue.flush();
  assert.equal(queue.pendingCount(), 1);

  online = true;
  assert.equal(await queue.flush(), 1);
  assert.equal(queue.pendingCount(), 0);
  assert.equal(sent[0].kind, "screen_share_detected");
});

test("a 5xx keeps the events, the server may recover", async () => {
  const { queue } = setup(async () => {
    throw new ApiError(500);
  });
  queue.enqueue({ kind: "vm_detected" });

  await queue.flush();
  assert.equal(queue.pendingCount(), 1);
});

test("a 429 keeps the events, it means slow down, not give up", async () => {
  const { queue } = setup(async () => {
    throw new ApiError(429);
  });
  queue.enqueue({ kind: "vm_detected" });

  await queue.flush();
  assert.equal(queue.pendingCount(), 1);
});

test("a permanently rejected batch is dropped so it cannot block the queue", async () => {
  // A malformed event retried forever would stop every later violation from
  // ever being reported, the queue deadlocks behind one bad record.
  const { queue } = setup(async () => {
    throw new ApiError(422);
  });
  queue.enqueue({ kind: "malformed" });

  await queue.flush();
  assert.equal(queue.pendingCount(), 0, "the poison batch must not block later events");
});

// ── concurrency ───────────────────────────────────────────────────────────

test("events enqueued during a flush are not lost", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  const { store, queue } = setup(async () => gate);
  queue.enqueue({ kind: "first" });

  const inFlight = queue.flush();
  // A detector fires while the request is outstanding.
  queue.enqueue({ kind: "during" });
  release();
  await inFlight;

  assert.equal(queue.pendingCount(), 1, "the event added mid-flight must survive");
  assert.equal(stored(store)[0].kind, "during");
});

test("overlapping flushes do not send the same events twice", async () => {
  let calls = 0;
  const { queue } = setup(async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 10));
  });
  queue.enqueue({ kind: "vm_detected" });

  await Promise.all([queue.flush(), queue.flush(), queue.flush()]);

  assert.equal(calls, 1, "concurrent flushes must collapse into one");
});

// ── limits and hostile storage ────────────────────────────────────────────

test("the queue is capped, dropping oldest first", () => {
  const { store, queue } = setup();
  for (let i = 0; i < MAX_PENDING + 100; i += 1) queue.enqueue({ kind: `event-${i}` });

  assert.equal(queue.pendingCount(), MAX_PENDING, "an unbounded queue could exhaust storage");

  const rows = stored(store);
  assert.equal(rows.at(-1).kind, `event-${MAX_PENDING + 99}`, "keep the most recent");
  assert.equal(rows[0].kind, "event-100", "drop the oldest");
});

test("a batch larger than the cap is delivered across several flushes", async () => {
  const batches = [];
  const { queue } = setup(async (batch) => batches.push(batch.length));
  for (let i = 0; i < 450; i += 1) queue.enqueue({ kind: `e${i}` });

  await queue.flush();
  await queue.flush();
  await queue.flush();

  assert.deepEqual(batches, [200, 200, 50]);
  assert.equal(queue.pendingCount(), 0);
});

test("each session reads and flushes only its own events", async () => {
  const store = new FakeStore();
  const sent = [];
  const practice = new ViolationQueue(store, async (events) => sent.push(...events), "practice");
  const exam = new ViolationQueue(store, async (events) => sent.push(...events), "exam");
  practice.enqueue({ kind: "focus_lost" });

  assert.equal(exam.pendingCount(), 0);
  assert.equal(await exam.flush(), 0);
  assert.deepEqual(sent, []);
  assert.equal(practice.pendingCount(), 1);
});

test("the stored key starts with ams_ so sign-out clears it", () => {
  assert.ok(storageKey("s1").startsWith("ams_"));
});

test("corrupt storage does not wedge the queue permanently", () => {
  const { store, queue } = setup();
  store.map.set(storageKey("s1"), "{not json");

  assert.equal(queue.pendingCount(), 0);
  queue.enqueue({ kind: "recovered" });
  assert.equal(queue.pendingCount(), 1);
});

test("a non-array in storage is treated as empty rather than trusted", () => {
  const { store, queue } = setup();
  store.map.set(storageKey("s1"), '{"kind":"not-an-array"}');
  assert.equal(queue.pendingCount(), 0);
});

test("a storage write failure does not throw into the detector", () => {
  const { store, queue } = setup();
  store.failWrites = true;

  // Called from inside a violation handler; throwing here would take down
  // whatever detected the violation.
  assert.doesNotThrow(() => queue.enqueue({ kind: "vm_detected" }));
});

test("flushing an empty queue touches no network", async () => {
  let called = false;
  const { queue } = setup(async () => {
    called = true;
  });

  assert.equal(await queue.flush(), 0);
  assert.equal(called, false);
});

// ── a full device ─────────────────────────────────────────────────────────

/** Takes at most `room` characters, as a full disk does: a shorter list fits. */
class SmallStore extends FakeStore {
  room = Infinity;
  setItem(k, v) {
    if (v.length > this.room) throw new Error("QuotaExceededError");
    super.setItem(k, v);
  }
  removeItem(k) {
    this.map.delete(k);
  }
  fill() {
    this.room = Math.max(2, this.getItem(storageKey("s1"))?.length ?? 2);
  }
}
function fullDevice(sent = [], window = new SmallStore()) {
  const disk = new SmallStore();
  const open = () =>
    new ViolationQueue(
      disk,
      async (batch) => sent.push(...batch.map((e) => e.kind)),
      "s1",
      undefined,
      () => window
    );
  return { disk, window, sent, open, queue: open() };
}
const kinds = (queue) => queue.read().map((event) => event.kind);

test("events a full disk refuses are sent once and in order, with one note", async () => {
  for (const window of [new SmallStore(), null]) {
    const d = fullDevice([], window);
    d.queue.enqueue({ kind: "a" });
    d.disk.fill();
    d.queue.enqueue({ kind: "b" });
    d.queue.enqueue({ kind: "c" });
    assert.deepEqual(kinds(d.queue), ["a", "b", STORAGE_FULL_KIND, "c"]);
    await d.queue.flush();
    assert.deepEqual(d.sent, ["a", "b", STORAGE_FULL_KIND, "c"]);
    assert.deepEqual(stored(d.disk), []);
    await d.queue.flush();
    assert.equal(d.sent.length, 4);
    d.queue.enqueue({ kind: "d" });
    await d.queue.flush();
    assert.deepEqual(d.sent.slice(4), ["d"], "the note is not repeated");
  }
});

test("when the disk has room again it holds the whole list, and nothing is sent twice", async () => {
  const d = fullDevice();
  d.queue.enqueue({ kind: "a" });
  d.disk.fill();
  d.queue.enqueue({ kind: "b" });
  d.disk.room = Infinity;
  d.queue.enqueue({ kind: "c" });
  assert.deepEqual(
    stored(d.disk).map((event) => event.kind),
    ["a", "b", STORAGE_FULL_KIND, "c"]
  );
  assert.equal(d.window.getItem(storageKey("s1")), null);
  await d.open().flush();
  await d.queue.flush();
  assert.deepEqual(d.sent, ["a", "b", STORAGE_FULL_KIND, "c"]);
});

test("a reload on a full device keeps the events and does not repeat the note", async () => {
  const d = fullDevice();
  d.queue.enqueue({ kind: "a" });
  d.disk.fill();
  d.queue.enqueue({ kind: "b" });
  const reloaded = d.open();
  reloaded.enqueue({ kind: "c" });
  assert.deepEqual(kinds(reloaded), ["a", "b", STORAGE_FULL_KIND, "c"]);
  await reloaded.flush();
  assert.deepEqual(d.sent, ["a", "b", STORAGE_FULL_KIND, "c"]);
  assert.equal(d.open().pendingCount(), 0);
});

test("sent events leave the disk even while the rest does not fit on it", async () => {
  const d = fullDevice();
  d.queue.enqueue({ kind: "a" });
  d.disk.fill();
  for (let i = 0; i < 300; i += 1) d.queue.enqueue({ kind: `e${i}` });
  await d.queue.flush();
  assert.equal(d.sent.length, 200);
  assert.deepEqual(stored(d.disk), [], "a restart must not send them again");
  await d.queue.flush();
  assert.equal(d.sent.length, 302);
  assert.equal(new Set(d.sent).size, 302);
});

test("a disk that takes no write at all does not make the queue send twice", async () => {
  const d = fullDevice();
  d.queue.enqueue({ kind: "a" });
  d.disk.room = -1;
  await d.queue.flush();
  await d.queue.flush();
  assert.deepEqual(d.sent, ["a"]);
  d.queue.enqueue({ kind: "b" });
  await d.queue.flush();
  assert.deepEqual(d.sent, ["a", "b", STORAGE_FULL_KIND]);
});

test("on a full device the limit holds and drops the oldest first", () => {
  const d = fullDevice();
  d.queue.enqueue({ kind: "first" });
  d.disk.fill();
  for (let i = 0; i < MAX_PENDING + 10; i += 1) d.queue.enqueue({ kind: `e${i}` });
  assert.equal(d.queue.pendingCount(), MAX_PENDING);
  assert.equal(kinds(d.queue).at(-1), `e${MAX_PENDING + 9}`);
  assert.equal(kinds(d.queue)[0], "e10");
  assert.deepEqual(stored(d.disk), [], "what was dropped leaves the disk too");
});

test("events dropped by the limit during a send do not take unsent ones with them", async () => {
  const sent = [];
  let release;
  const { queue } = setup((batch) => {
    sent.push(...batch.map((event) => event.kind));
    return new Promise((done) => (release = done));
  });
  for (let i = 0; i < MAX_PENDING; i += 1) queue.enqueue({ kind: `e${i}` });
  const sending = queue.flush();
  for (let i = 0; i < 50; i += 1) queue.enqueue({ kind: `late${i}` });
  release();
  await sending;
  assert.equal(sent.at(-1), "e199");
  assert.equal(kinds(queue)[0], "e200");
  assert.equal(queue.pendingCount(), MAX_PENDING - 150);
});

// ── failure classification ────────────────────────────────────────────────

test("only 4xx-except-429 is treated as permanent", () => {
  assert.equal(isPermanentFailure(new ApiError(400)), true);
  assert.equal(isPermanentFailure(new ApiError(422)), true);
  assert.equal(isPermanentFailure(new ApiError(429)), false);
  assert.equal(isPermanentFailure(new ApiError(401)), false);
  assert.equal(isPermanentFailure(new ApiError(500)), false);
  assert.equal(isPermanentFailure(new ApiError(503)), false);
});

test("an error with no status is retryable", () => {
  // A network failure has no HTTP status at all, and losing events to one is
  // exactly the case this queue exists to prevent.
  assert.equal(isPermanentFailure(new Error("fetch failed")), false);
  assert.equal(isPermanentFailure(null), false);
  assert.equal(isPermanentFailure(undefined), false);
});
