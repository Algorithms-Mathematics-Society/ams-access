import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { classifyKeyboardOutcome } from "../../keyboard-outcome.ts";

const source = readFileSync(new URL("./Stage3_KeyboardLockdown.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "stage.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const effects = [];
let probe;
function visit(node) {
  if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect")
    effects.push(node.arguments[0].getText(ast));
  if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "runProbe")
    probe = node.initializer.arguments[0].getText(ast);
  ts.forEachChild(node, visit);
}
visit(ast);
const compile = (expression, bindings) =>
  new Function(
    ...Object.keys(bindings),
    `return ${
      ts.transpileModule(`(${expression})`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText
    }`
  )(...Object.values(bindings));
const drain = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
const denied = { active: false, platform: "macos", method: "accessibility_denied" };
const granted = { active: true, platform: "macos", method: "event_tap" };
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function harness(responses) {
  let now = 0,
    nextId = 0,
    calls = 0;
  const timers = new Map(),
    advances = [];
  const state = { denied: false, permission: "accessibility", outcome: null, phase: 0, elapsed: 0 };
  const setTimer = (callback, ms, interval = false) => {
    const id = ++nextId;
    timers.set(id, { callback, at: now + ms, ms, interval });
    return id;
  };
  const bindings = {
    accessibilityDenied: true,
    pollRound: 0,
    permissionGenerationRef: { current: 0 },
    generationRef: { current: 0 },
    pendingProbeRef: { current: null },
    KEYBOARD_PROBE_ENVELOPE_MS: 40_000,
    POLL_TIMEOUT_S: 60,
    classifyKeyboardOutcome,
    setPollElapsed: (value) => {
      state.elapsed = value;
    },
    setMissingPermission: (value) => {
      state.permission = value;
    },
    setAccessibilityDenied: (value) => {
      state.denied = value;
    },
    setOutcome: (value) => {
      state.outcome = value;
    },
    setPhase: (value) => {
      state.phase = value;
    },
    setInterval: (callback, ms) => setTimer(callback, ms, true),
    clearInterval: (id) => timers.delete(id),
    invoke: () => {
      calls++;
      return Promise.resolve(responses.shift());
    },
    withNullableTimeout: (promise, ms) =>
      new Promise((resolve) => {
        const id = setTimer(() => resolve(null), ms);
        promise.then(resolve, () => resolve(null)).finally(() => timers.delete(id));
      }),
    scheduleAdvance: (outcome) => {
      advances.push(outcome.shouldPass ? "pass" : "warn");
    },
    window: { addEventListener() {}, removeEventListener() {} },
    clearAdvance() {},
  };
  bindings.runProbe = compile(probe, bindings);
  const start = () => compile(effects[0], bindings)();
  const initial = () => compile(effects[1], bindings)();
  return {
    state,
    advances,
    start,
    initial,
    bindings,
    get calls() {
      return calls;
    },
    async tick(ms = 2000) {
      const end = now + ms;
      while (true) {
        const entry = [...timers]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry) break;
        const [id, timer] = entry;
        now = timer.at;
        if (timer.interval) timer.at += timer.ms;
        else timers.delete(id);
        timer.callback();
        await drain();
      }
      now = end;
      await drain();
    },
  };
}

for (const [name, result, expected] of [
  ["granted", granted, "pass"],
  ["unavailable", null, "warn"],
  ["inactive", { ...granted, active: false }, "warn"],
  ["unsupported", { ...granted, active: false, method: "unsupported" }, "warn"],
]) {
  test(`permission denial followed by ${name} settles with ${expected}`, async () => {
    const h = harness([denied, result]);
    const stopInitial = h.initial();
    await drain();
    assert.equal(h.state.denied, true);
    const stop = h.start();
    await h.tick();
    assert.equal(h.state.denied, false);
    assert.equal(h.state.phase, 4);
    assert.deepEqual(h.advances, [expected]);
    await h.tick(60_000);
    assert.equal(h.calls, 2, "settled outcomes stop polling");
    stop();
    stopInitial();
  });
}
test("another denied permission updates guidance without advancing", async () => {
  const h = harness([{ ...denied, method: "input_monitoring_denied" }]);
  h.state.denied = true;
  const stop = h.start();
  await h.tick();
  assert.equal(h.state.permission, "input_monitoring");
  assert.equal(h.state.denied, true);
  assert.deepEqual(h.advances, []);
  stop();
});
test("timed out probe records warning and never starts overlapping native work", async () => {
  const pending = deferred();
  const h = harness([pending.promise]);
  const stop = h.start();
  await h.tick(42_000);
  assert.equal(h.calls, 1);
  assert.deepEqual(h.advances, ["warn"]);
  pending.resolve(granted);
  await drain();
  assert.deepEqual(h.advances, ["warn"], "late grant cannot convert warning to pass");
  stop();
});
for (const stale of ["unmount", "generation"]) {
  test(`${stale} invalidates a pending permission result`, async () => {
    const pending = deferred();
    const h = harness([pending.promise]);
    const stop = h.start();
    await h.tick();
    if (stale === "unmount") stop();
    else h.bindings.permissionGenerationRef.current++;
    pending.resolve(granted);
    await drain();
    assert.deepEqual(h.advances, []);
    assert.equal(h.state.outcome, null);
    stop();
  });
}
test("permission polling is bounded and rechecks share pending native work", async () => {
  const pending = deferred();
  const h = harness([pending.promise]);
  const stop = h.start();
  await h.tick();
  stop();
  const again = h.start();
  await h.tick(2000);
  assert.equal(h.calls, 1);
  again();
  pending.resolve(denied);
  await drain();
  const bounded = harness(Array(40).fill(denied));
  const stopBounded = bounded.start();
  await bounded.tick(120_000);
  assert.equal(bounded.calls, 29);
  assert.deepEqual(bounded.advances, []);
  stopBounded();
});
