import test from "node:test";
import assert from "node:assert/strict";
import { createDeviceRelease, releaseRestoreStatus } from "./release-device-controls.ts";

function fixture({
  fail,
  hang,
  status = { pending: false, items: [] },
  os = "macos",
  slow,
  stepMs = 5,
} = {}) {
  const calls = [];
  let resolveHang;
  const call = async (id) => {
    calls.push(id);
    if (id === slow) await new Promise((resolve) => setTimeout(resolve, 150));
    if (id === fail) throw Error("failed");
    if (id === hang)
      return new Promise((resolve) => {
        resolveHang = resolve;
      });
    if (id === "get_platform") return { os };
    if (id === "get_lockdown_restore_status") return status;
  };
  const bridge = {
    core: { invoke: call },
    window: {
      getCurrentWindow: () =>
        Object.fromEntries(
          ["setFullscreen", "setSimpleFullscreen", "setAlwaysOnTop", "setDecorations"].map((id) => [
            id,
            () => call(id),
          ])
        ),
    },
  };
  return {
    calls,
    bridge,
    release: createDeviceRelease(() => bridge, stepMs),
    settle: () => resolveHang?.(),
  };
}

test("release verifies desktop and all independent commands", async () => {
  const f = fixture();
  const result = await f.release();
  assert.equal(result.outcome, "confirmed");
  assert.deepEqual(f.calls, [
    "get_platform",
    "setFullscreen",
    "setSimpleFullscreen",
    "setAlwaysOnTop",
    "setDecorations",
    "unlock_desktop",
    "disable_keyboard_intercept",
    "disable_network_lockdown",
    "get_lockdown_restore_status",
  ]);
  assert.equal(releaseRestoreStatus(result), null);
});

test("slow keyboard and network restore beyond the base step limit still confirm", async () => {
  // Base limit 20 ms, each takes 150 ms (scaled stand-in for 7.5 s vs 1 s).
  for (const slow of ["unlock_desktop", "disable_keyboard_intercept", "disable_network_lockdown"]) {
    const f = fixture({ slow, stepMs: 20 });
    assert.equal((await f.release()).outcome, "confirmed", slow);
  }
  // Other steps keep the base limit and still report unknown.
  const g = fixture({ slow: "setDecorations", stepMs: 20 });
  assert.equal((await g.release()).outcome, "unknown");
});

// unlock_desktop does the restore, and disable_keyboard_intercept waits for it.
// The waits asked for are compared, not the time that passed: a busy computer
// must not fail this.
test("a desktop restore that never answers uses up the keyboard's wait as well", async (t) => {
  const asked = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (work, ms) => {
    asked.push(ms);
    return real(work, ms);
  });
  const f = fixture({ hang: "unlock_desktop", stepMs: 10 });
  const invoke = f.bridge.core.invoke;
  f.bridge.core.invoke = (id) =>
    id === "disable_keyboard_intercept" ? new Promise(() => {}) : invoke(id);
  assert.equal((await f.release()).outcome, "unknown");
  const longest = asked.indexOf(220);
  assert.ok(longest > 0, `waits: ${asked}`);
  assert.deepEqual(asked.slice(longest, longest + 3), [220, 10, 120]);
  assert.ok(f.calls.includes("disable_network_lockdown"));
  f.settle();
});

test("every failure preserves independent release and identifies uncertainty", async () => {
  for (const fail of [
    "get_platform",
    "setFullscreen",
    "setSimpleFullscreen",
    "setAlwaysOnTop",
    "setDecorations",
    "unlock_desktop",
    "disable_keyboard_intercept",
    "disable_network_lockdown",
    "get_lockdown_restore_status",
  ]) {
    const f = fixture({ fail });
    const result = await f.release();
    assert.notEqual(result.outcome, "confirmed", fail);
    assert.ok(f.calls.includes("disable_network_lockdown"), fail);
    assert.ok(f.calls.includes("get_lockdown_restore_status"), fail);
    assert.equal(releaseRestoreStatus(result).pending, true, fail);
  }
});

test("a healthy desktop query cannot erase a network failure", async () => {
  const result = await fixture({ fail: "disable_network_lockdown" }).release();
  assert.equal(result.outcome, "partial");
  assert.match(releaseRestoreStatus(result).items[0].label, /Network restrictions/);
});

test("absent and malformed verification are never confirmed", async () => {
  for (const status of [null, {}, { pending: false }, { pending: false, items: [null] }]) {
    assert.equal((await fixture({ status }).release()).outcome, "unknown");
  }
});

test("each hanging command is bounded and retries retain actual native ownership", async () => {
  for (const hang of [
    "get_platform",
    "setFullscreen",
    "setSimpleFullscreen",
    "setAlwaysOnTop",
    "setDecorations",
    "unlock_desktop",
    "disable_keyboard_intercept",
    "disable_network_lockdown",
    "get_lockdown_restore_status",
  ]) {
    const f = fixture({ hang });
    const first = f.release();
    assert.equal(f.release(), first);
    const result = await first;
    assert.equal(result.outcome, "unknown", hang);
    const count = f.calls.length;
    assert.equal(await f.release(), result);
    assert.equal(f.calls.length, count, "timeout must not cancel native ownership");
    f.settle();
    await new Promise((resolve) => setImmediate(resolve));
    assert.notEqual(f.release(), first);
    // Settle the retry too: no leftover test timers or pending native work.
    await new Promise((resolve) => setTimeout(resolve, 10));
    f.settle();
  }
});

test("desktop pending restoration is preserved", async () => {
  const status = { pending: true, items: [{ label: "Gestures", fix_command: "test" }] };
  const result = await fixture({ status }).release();
  assert.equal(result.outcome, "partial");
  assert.deepEqual(releaseRestoreStatus(result).items, status.items);
});

test("simple fullscreen is attempted only for macOS or an unknown platform", async () => {
  for (const os of ["linux", "windows"]) {
    const f = fixture({ os });
    assert.equal((await f.release()).outcome, "confirmed");
    assert.ok(!f.calls.includes("setSimpleFullscreen"));
  }
});

test("browser presentation is explicitly not native restoration", async () => {
  assert.equal((await createDeviceRelease(() => undefined)()).outcome, "browser");
});

test("home navigation is single-flight and uncertainty selects recovery", async () => {
  const { readFileSync } = await import("node:fs");
  const ts = await import("typescript");
  const source = readFileSync(new URL("./exit-to-home.ts", import.meta.url), "utf8")
    .replace(/^import .*;$/m, "")
    .replace("export function", "function");
  const compiled = ts.default.transpileModule(source, {
    compilerOptions: { target: ts.default.ScriptTarget.ES2022, module: ts.default.ModuleKind.None },
  }).outputText;
  for (const outcome of ["confirmed", "browser", "partial", "unknown"]) {
    let settle;
    const release = new Promise((resolve) => {
      settle = resolve;
    });
    const exit = new Function("releaseDeviceControls", `${compiled}; return exitToHome;`)(
      () => release
    );
    const paths = [];
    const router = { push: (path) => paths.push(path) };
    const first = exit(router, "/login");
    assert.equal(exit(router, "/login"), first);
    assert.deepEqual(paths, []);
    settle({ outcome });
    await first;
    assert.deepEqual(paths, [
      outcome === "confirmed" || outcome === "browser" ? "/login" : "/home?restore=pending",
    ]);
  }
});

test("Settings opens where the notice about the computer's settings is, only while it has one", async () => {
  const { opensOnRestoreNotice, releaseDeviceControls } =
    await import("./release-device-controls.ts");
  const visit = (search, bridge) => {
    globalThis.window = { location: { search }, __TAURI__: bridge };
    return opensOnRestoreNotice();
  };
  try {
    assert.equal(visit(""), false, "a usual visit");
    assert.equal(visit("?restore=pending"), true, "the exam was left with settings still changed");
    // Home itself released a lock that was left on, and something stayed.
    const kept = fixture({ fail: "unlock_desktop" });
    visit("", kept.bridge);
    await releaseDeviceControls();
    assert.equal(visit(""), true);
    await new Promise(setImmediate); // the first release is over
    // Try again worked: the address still says pending, the notice is gone.
    const freed = fixture();
    visit("?restore=pending", freed.bridge);
    await releaseDeviceControls();
    assert.equal(visit("?restore=pending"), false);
  } finally {
    delete globalThis.window;
  }
});
