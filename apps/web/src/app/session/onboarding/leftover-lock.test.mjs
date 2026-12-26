import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createLeftoverLock, scanWasRefused } from "./leftover-lock.ts";

const confirmed = { outcome: "confirmed", steps: [], restoreStatus: null };

function lock({ engaged, outcome = "confirmed", askMs } = {}) {
  const seen = { asked: 0, released: 0 };
  const giveBack = createLeftoverLock({
    isEngaged: async () => {
      seen.asked++;
      return engaged();
    },
    release: async () => {
      seen.released++;
      return { ...confirmed, outcome };
    },
    askMs,
  });
  return { seen, giveBack };
}

test("a normal start of setup only asks, and changes nothing", async () => {
  const f = lock({ engaged: () => false });
  assert.equal(await f.giveBack(), true);
  assert.deepEqual(f.seen, { asked: 1, released: 0 });
});

test("a lock that is on is given back before setup goes on", async () => {
  const f = lock({ engaged: () => true });
  assert.equal(await f.giveBack(), true);
  assert.equal(f.seen.released, 1);
});

for (const outcome of ["partial", "unknown"])
  test(`a release that is ${outcome} is not taken for one that worked`, async () => {
    assert.equal(await lock({ engaged: () => true, outcome }).giveBack(), false);
  });

test("no answer about the lock keeps nobody out", async () => {
  const failed = lock({
    engaged: () => {
      throw new Error("no bridge");
    },
  });
  assert.equal(await failed.giveBack(), true);
  const silent = lock({ engaged: () => new Promise(() => {}), askMs: 5 });
  assert.equal(await silent.giveBack(), true);
  assert.equal(failed.seen.released + silent.seen.released, 0);
});

test("a second mount waits for the release of the first one", async () => {
  let engaged = true;
  let finish;
  const order = [];
  const giveBack = createLeftoverLock({
    isEngaged: async () => engaged,
    // The flag goes first, the settings of the computer follow.
    release: () => {
      engaged = false;
      return new Promise((resolve) => {
        finish = () => {
          order.push("released");
          resolve(confirmed);
        };
      });
    },
  });
  const first = giveBack();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = giveBack().then(() => order.push("second mount goes on"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  finish();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["released", "second mount goes on"]);
  assert.equal(await giveBack(), true, "and it can be asked again later");
});

test("the refusal is known by the sentence of the native side", () => {
  const native = readFileSync(
    new URL("../../../../../desktop/src-tauri/src/lib.rs", import.meta.url),
    "utf8"
  );
  const [, sentence] = native.match(/Err\("(A secure session owns desktop controls;[^"]*)"/);
  assert.equal(scanWasRefused(sentence), true);
  assert.equal(scanWasRefused(new Error(sentence)), true);
  assert.equal(scanWasRefused(new Error("Device scan could not complete")), false);
});
