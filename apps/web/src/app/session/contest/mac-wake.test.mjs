import { roomSource } from "./room-source.mjs";
// The computer slept during the exam. It used to be sent as a request for help, by
// the page, with retries of its own. The desktop side has always recorded it as
// well, on the disk and with its own retries, so staff read it once from there.
import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";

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
    useEffect: (effect) => (h.stop = effect()),
    listen: listen ?? (async (_name, handler) => ((h.event = handler), () => void h.released++)),
  });
  return h;
}
const WOKE = { kind: "system_woke", payload: { slept_secs: 90 } };
const settle = () => new Promise((done) => setImmediate(done));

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
