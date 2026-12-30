import assert from "node:assert/strict";
import test from "node:test";
import { createAckSender } from "./ack-sender.ts";

const MINUTE = 60_000;

/** A page with a heartbeat each minute; `answers` says what the server makes of a report. */
function page(t, answer, { random = 0, unsent = ["a"] } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  let open = 0;
  const asked = [];
  const left = new Set(unsent);
  const sender = createAckSender({
    send: async (uid) => {
      assert.equal(++open, 1, "one at a time");
      asked.push([uid, clock / MINUTE]);
      const said = await answer(uid);
      open -= 1;
      return said;
    },
    unsent: () => [...left],
    onStored: (uid) => left.delete(uid),
    now: () => clock,
    random: () => random,
  });
  return {
    asked,
    left,
    sender,
    async minutes(count, reached = true) {
      for (let second = 0; second < count * 60; second++) {
        if (reached && second % 60 === 0) sender.serverReached();
        clock += 1_000;
        t.mock.timers.tick(1_000);
        for (let i = 0; i < 6; i++) await Promise.resolve();
      }
    },
  };
}
const settle = () => new Promise(setImmediate);

test("a clear no is not asked again", async (t) => {
  const p = page(t, async () => "refused");
  p.sender.read("a");
  await p.minutes(60);
  assert.deepEqual(p.asked, [["a", 0]]);
  assert.deepEqual([...p.left], ["a"], "and it is not taken for stored");
});

test("a busy server is asked less and less often", async (t) => {
  const p = page(t, async () => "later");
  p.sender.read("a");
  await p.minutes(60);
  const times = p.asked.map(([, at]) => Math.floor(at));
  const pauses = times.slice(1).map((at, i) => at - times[i]);
  assert.deepEqual(pauses.slice(0, 3), [1, 2, 4]);
  assert(
    pauses.slice(3).every((pause) => pause >= 8 && pause <= 9),
    String(pauses)
  );
});

test("after an outage each page waits its own time", async (t) => {
  let up = false;
  const sentAt = [];
  for (const random of [0.1, 0.5, 0.9]) {
    up = false;
    const p = page(t, async () => (up ? "stored" : "later"), { random });
    p.sender.read("a");
    await settle();
    await p.minutes(30, false);
    assert.equal(p.asked.length, 1, "nothing goes out while nobody answers");
    up = true;
    await p.minutes(3);
    assert.equal(p.asked.length, 2, "stored, and never told again");
    sentAt.push(p.asked[1][1] - 30);
    t.mock.timers.reset();
  }
  assert.deepEqual(
    sentAt.map((at) => Math.round(at * 10)),
    [1, 5, 9]
  );
});

test("several go one after the other, and one that is refused does not hold the rest", async (t) => {
  const p = page(t, async (uid) => (uid === "b" ? "refused" : "stored"), {
    unsent: ["a", "b", "c"],
  });
  p.sender.read("c");
  p.sender.read("a");
  await p.minutes(5);
  assert.deepEqual(
    p.asked.map(([uid]) => uid),
    ["c", "a", "b"]
  );
});

test("the page is left: nothing more is sent", async (t) => {
  const p = page(t, async () => "later", { random: 0.5 });
  p.sender.serverReached();
  p.sender.stop();
  await p.minutes(5, false);
  assert.deepEqual(p.asked, []);
});
