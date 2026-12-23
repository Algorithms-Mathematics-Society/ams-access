import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cancelWaitingUpdate, enterSetup, onSetupOpen } from "./setup-open.ts";

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
function bridge(answer = () => Promise.resolve()) {
  const calls = [];
  return {
    calls,
    core: {
      invoke(command, args) {
        calls.push(args ? `${command}:${args.open}` : command);
        return answer(command, args);
      },
    },
  };
}

test("setup cancels a waiting update first, then says it is open, then closed once", async () => {
  const b = bridge();
  const leave = enterSetup(b);
  await flush();
  assert.deepEqual(b.calls, ["update_cancel", "set_setup_open:true"]);
  leave();
  leave();
  await flush();
  assert.deepEqual(b.calls.slice(2), ["set_setup_open:false"]);
});

test("setup goes on when the commands fail, throw or do not exist", async () => {
  const failing = bridge(() => Promise.reject(new Error("command not found")));
  enterSetup(failing)();
  await flush();
  assert.deepEqual(failing.calls, ["update_cancel", "set_setup_open:true", "set_setup_open:false"]);
  const throwing = bridge(() => {
    throw new Error("no bridge");
  });
  assert.doesNotThrow(() => enterSetup(throwing)());
  await flush();
  assert.doesNotThrow(() => enterSetup(undefined)());
});

test("a command that never answers delays nothing, and closing still arrives", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const b = bridge(() => new Promise(() => {}));
  const leave = enterSetup(b); // Returns at once.
  await flush();
  leave();
  await flush();
  assert.deepEqual(b.calls, ["update_cancel", "set_setup_open:true"]);
  t.mock.timers.tick(2_000);
  await flush();
  assert.deepEqual(b.calls.at(-1), "set_setup_open:false");
  t.mock.timers.tick(2_000);
  await flush();
});

test("closed never overtakes open, whatever the native side does with order", async () => {
  const pending = [];
  const b = bridge((command) =>
    command === "set_setup_open" ? new Promise((r) => pending.push(r)) : Promise.resolve()
  );
  enterSetup(b)();
  enterSetup(b);
  await flush();
  const flags = () => b.calls.filter((call) => call.startsWith("set_setup_open"));
  assert.deepEqual(flags(), ["set_setup_open:true"]);
  for (let i = 0; i < 3; i++) {
    pending.shift()();
    await flush();
  }
  assert.deepEqual(flags(), ["set_setup_open:true", "set_setup_open:false", "set_setup_open:true"]);
});

test("the updater hears about it before any command is sent", () => {
  const b = bridge();
  let heard = null;
  const stop = onSetupOpen(() => (heard = b.calls.length));
  cancelWaitingUpdate(b);
  assert.equal(heard, 0);
  assert.deepEqual(b.calls, ["update_cancel"]);
  heard = null;
  stop();
  cancelWaitingUpdate(b);
  assert.equal(heard, null);
});

// The page is too large to run here. What matters is that it asks first of
// all, loads this without waiting, and undoes it in the same effect, which
// React also runs when the page is left by an error.
test("the setup page opens and closes it in its first effect", () => {
  const page = readFileSync(new URL("../app/session/onboarding/page.tsx", import.meta.url), "utf8");
  const body = page.slice(page.indexOf("export default function OnboardingPage"));
  const effect = body.slice(body.indexOf("useEffect("), body.indexOf("}, []);"));
  assert.match(effect, /import\("@\/lib\/setup-open"\)/);
  assert.match(effect, /enterSetup\(window\.__TAURI__\)/);
  assert.match(effect, /\.catch\(/);
  assert.match(effect, /return \(\) =>/);
  assert.doesNotMatch(effect, /await/);
});

test("Home cancels a waiting update on both ways into setup", () => {
  const home = readFileSync(new URL("../app/home/page.tsx", import.meta.url), "utf8");
  const ways = home.match(/router\.push\([`"]\/session\/onboarding/g);
  assert.equal(ways.length, 2);
  assert.equal(
    home.match(/cancelWaitingUpdate\(\);\s*router\.push\([`"]\/session\/onboarding/g).length,
    2
  );
});
