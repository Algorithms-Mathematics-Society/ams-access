import { roomSource } from "./room-source.mjs";
// The computer slept during the exam. It used to be sent as a request for help, by
// the page, with retries of its own. The desktop side has always recorded it as
// well, on the disk and with its own retries, so staff read it once from there.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { watchClockAfterSleep } from "../../../lib/server-clock-wake.ts";

const source = roomSource();
const start = source.indexOf(
  "  useEffect(() => {",
  source.indexOf("// The computer slept mid-exam")
);
const end = source.indexOf("  // A camera-less advisory", start);
assert.ok(start > 0 && end > start);
const code = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function harness({ armed = true, sessionId = "s1", listen } = {}) {
  const h = { beats: 0, told: [], released: 0, sittingOverRef: { current: false } };
  vm.runInNewContext(code, {
    sessionId,
    sittingOverRef: h.sittingOverRef,
    retryBeatRef: { current: () => void h.beats++ },
    nativeStreamArmed: () => armed,
    staffEvents: {
      single: (kind, severity, sentence, evidence) =>
        h.told.push([kind, severity, sentence, evidence.seconds]),
    },
    watchClockAfterSleep,
    useEffect: (effect) => (h.stop = effect()),
    listen: listen ?? (async (_name, handler) => ((h.event = handler), () => void h.released++)),
  });
  return h;
}
const WOKE = { kind: "system_woke", payload: { slept_secs: 90 } };
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise((done) => setImmediate(done));
};

/** Two clocks as on a computer that sleeps: only one of them goes on meanwhile. */
function sleeper(t) {
  const clock = { wall: 1_800_000_000_000, mono: 1000 };
  t.mock.method(Date, "now", () => clock.wall);
  t.mock.method(performance, "now", () => clock.mono);
  t.mock.timers.enable({ apis: ["setInterval"] });
  return {
    sleep: (ms) => (clock.wall += ms),
    async awake(seconds) {
      for (let i = 0; i < seconds; i++) {
        clock.wall += 1000;
        clock.mono += 1000;
        t.mock.timers.tick(1000);
        await settle();
      }
    },
  };
}

test("a wake that no desktop side tells is one request for the right time, within seconds", async (t) => {
  const computer = sleeper(t);
  const h = harness();
  await computer.awake(120);
  assert.equal(h.beats, 0, "nothing is asked while the clocks agree");
  computer.sleep(600_000);
  await computer.awake(5);
  assert.equal(h.beats, 1);
  await computer.awake(120);
  assert.equal(h.beats, 1);
  assert.deepEqual(h.told, [], "the page does not guess a sleep");
  h.sittingOverRef.current = true;
  computer.sleep(600_000);
  await computer.awake(30);
  assert.equal(h.beats, 1, "nothing after the exam");
  h.stop();
});

for (const first of ["the clocks", "the desktop side"])
  test(`a wake seen by both, ${first} first, is one request; the next wake is another`, async (t) => {
    const computer = sleeper(t);
    const h = harness();
    for (const beats of [1, 2]) {
      computer.sleep(90_000);
      if (first === "the clocks") await computer.awake(6);
      h.event(WOKE);
      await computer.awake(60);
      assert.equal(h.beats, beats);
    }
    h.stop();
  });

test("where the clocks do not show a sleep, every word of the desktop side counts", async (t) => {
  const computer = sleeper(t);
  const h = harness();
  h.event(WOKE);
  await computer.awake(10);
  h.event(WOKE);
  assert.equal(h.beats, 2);
  h.stop();
});

test("a wake asks for the right time and leaves the record to the desktop side", async () => {
  const h = harness();
  h.event({ kind: "other" });
  assert.equal(h.beats, 0);
  h.event(WOKE);
  assert.equal(h.beats, 1);
  assert.deepEqual(h.told, []);
  h.stop();
  await settle();
  assert.equal(h.released, 1);
});

test("where the desktop side cannot send its record, the page tells it", () => {
  const h = harness({ armed: false });
  h.event(WOKE);
  assert.deepEqual(h.told, [
    ["system_sleep", "warning", "The computer was asleep for 90s during the exam.", 90],
  ]);
  h.sittingOverRef.current = true;
  h.event(WOKE);
  assert.equal(h.told.length, 1, "nothing after the exam");
  h.stop();
});

test("the desktop side records a sleep on both systems that report one", () => {
  const rust = (path) =>
    readFileSync(new URL(`../../../../../../${path}`, import.meta.url), "utf8");
  const app = rust("apps/desktop/src-tauri/src/lib.rs");
  // Windows, after the wake; macOS, on the disk before the computer sleeps.
  const watch = rust("apps/desktop/src-tauri/src/windows_watch.rs");
  assert.match(watch, /Change::Slept \{ secs \} => \{[\s\S]{0,900}?"system_sleep",/);
  assert.match(app, /set_power_event_callback\([\s\S]{0,500}?record_watcher_event\(/);
  assert.match(rust("packages/platform-rs/src/macos/power.rs"), /"system_sleep"/);
});

test("no session, a listener that fails and one that comes late stop nothing", async () => {
  assert.equal(harness({ sessionId: null }).stop, undefined);
  harness({ listen: async () => Promise.reject(Error("no bridge")) }).stop();
  let resolve;
  let released = 0;
  const late = harness({ listen: () => new Promise((done) => (resolve = done)) });
  late.stop();
  resolve(() => released++);
  await settle();
  assert.equal(released, 1);
});

test("leaving the room is quiet when the desktop side cannot stop listening", async (t) => {
  const refused = [];
  const listener = (reason) => refused.push(reason);
  process.on("unhandledRejection", listener);
  t.after(() => process.off("unhandledRejection", listener));
  harness({ listen: async () => () => Promise.reject(Error("no bridge")) }).stop();
  await settle();
  assert.deepEqual(refused, []);
});
