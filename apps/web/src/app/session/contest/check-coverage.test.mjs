import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { createStaffEvents } from "../../../lib/staff-events.ts";
import { currentRun, setRun } from "./proctor-signal.ts";

const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(
  source.slice(
    source.indexOf("async function askNativeCoverage"),
    source.indexOf("/** Why there is no camera")
  ),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;

/** The page's own functions around one page: another page is another call. */
function page(world) {
  const told = [];
  const staffEvents = createStaffEvents({
    now: () => ({ ms: world.now, clock: "server" }),
    ready: () => true,
    checks: { camera: 5_000 },
    record: (event) => told.push(event),
  });
  const parts = new Function(
    "withTimeout",
    "staffEvents",
    "setRun",
    "currentRun",
    `${code}; return { askNativeCoverage, openCoverage, keepCoverage };`
  )((promise) => promise, staffEvents, setRun, currentRun);
  return { ...parts, staffEvents, told };
}
const core = (answer) => ({
  invoke: async (command) => {
    assert.equal(command, "get_check_coverage");
    return answer();
  },
});

test("the desktop side's numbers go into the page's one line", async () => {
  const world = { now: 1_800_000_000_000 };
  const it = page(world);
  it.openCoverage({ getItem: () => null }, "s1");
  world.now += 120_000;
  const native = await it.askNativeCoverage(
    core(() => [
      { check: "programs", ran: 118, of: 120, reason: null },
      { check: "windows_above", ran: 0, of: 120, reason: "not_supported" },
    ])
  );
  it.staffEvents.tick(native);
  assert.equal(it.told.length, 1);
  assert.equal(it.told[0].kind, "check_coverage");
  assert.match(it.told[0].evidence.checks, /programs:118\/120,windows_above:0\/120/);
});

test("before the exam, without the command and with a strange answer the page counts alone", async () => {
  const it = page({ now: 0 });
  const missing = () => {
    throw Error("Command get_check_coverage not found");
  };
  for (const answer of [() => [], () => null, () => ({}), missing])
    assert.deepEqual(await it.askNativeCoverage(core(answer)), []);
});

test("a page that loads again goes on counting for the same exam, and only for that", () => {
  const disk = new Map();
  const store = {
    getItem: (key) => disk.get(key) ?? null,
    setItem: (key, value) => disk.set(key, value),
  };
  const world = { now: 1_800_000_000_000 };
  const first = page(world);
  first.openCoverage(store, "s1");
  for (let i = 0; i < 12; i++) {
    world.now += 5_000;
    first.staffEvents.good("camera");
  }
  first.keepCoverage(store, "s1");
  const run = currentRun();
  const [ran] = first.staffEvents.totals().camera;
  assert.ok(ran >= 55_000);
  setRun("abcdef");
  const again = page(world);
  again.openCoverage(store, "s1");
  assert.equal(currentRun(), run);
  assert.equal(again.staffEvents.totals().camera[0], ran);
  // The same page, without loading again.
  first.openCoverage(store, "s2");
  assert.equal(first.staffEvents.totals().camera[0], 0);
  const other = page(world);
  other.openCoverage(store, "s2");
  assert.equal(other.staffEvents.totals().camera?.[0] ?? 0, 0);
});
