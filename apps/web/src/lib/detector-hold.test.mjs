import test from "node:test";
import assert from "node:assert/strict";
import { createDetectorHold } from "./detector-hold.ts";

const settle = () => new Promise((done) => setImmediate(done));

test("the detector is loaded once, shared, and freed once", async () => {
  let loads = 0;
  const freed = [];
  const hold = createDetectorHold(
    async () => ++loads,
    (d) => freed.push(d)
  );
  assert.deepEqual(await Promise.all([hold.get(), hold.get()]), [1, 1]);
  hold.drop();
  hold.drop();
  await settle();
  assert.deepEqual(freed, [1]);
  assert.equal(await hold.get(), 2);
});

test("a detector dropped while it loads is freed when it arrives", async () => {
  let arrive;
  const freed = [];
  const hold = createDetectorHold(
    () => new Promise((r) => (arrive = r)),
    (d) => freed.push(d)
  );
  const waiting = hold.get();
  hold.drop();
  assert.deepEqual(freed, []);
  arrive("late");
  await waiting;
  await settle();
  assert.deepEqual(freed, ["late"]);
});

test("a failed load is told to the caller and tried again at the next ask", async () => {
  let loads = 0;
  const hold = createDetectorHold(
    async () => {
      if (++loads === 1) throw new Error("no");
      return "ok";
    },
    () => {}
  );
  await assert.rejects(hold.get(), /no/);
  hold.drop();
  assert.equal(await hold.get(), "ok");
});
