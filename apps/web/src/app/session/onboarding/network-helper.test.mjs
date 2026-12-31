import { PASS_PAUSE_MS } from "./setup-pace.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { ensureNetworkHelper, networkHelperFailureMessage } from "./network-helper.ts";

const BUSY = "Device checks are busy. Retry shortly.";
const settle = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

function harness(statuses, { os = "linux", installError, platformError, outdated = [] } = {}) {
  const calls = [],
    progress = [],
    controller = new AbortController();
  const invoke = async (command) => {
    calls.push(command);
    if (command === "get_platform") {
      if (platformError) throw platformError;
      return os === null ? null : { os };
    }
    if (command === "install_network_helper") {
      if (installError) throw installError;
      return null; // Tauri unit return is not the helper's status.
    }
    if (command === "network_helper_outdated") {
      const answer = outdated.shift() ?? false;
      if (answer instanceof Error) throw answer;
      return answer;
    }
    assert.equal(command, "network_helper_running");
    assert.ok(statuses.length, "Unexpected additional helper status probe");
    const status = statuses.shift();
    if (status instanceof Error || typeof status === "string") throw status;
    return status;
  };
  const options = {
    invoke,
    signal: controller.signal,
    onProgress: (value) => progress.push(value),
  };
  return { calls, progress, controller, invoke, options, run: () => ensureNetworkHelper(options) };
}

test("busy then ready retries without administrator installation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness([BUSY, true]),
    pending = h.run();
  await settle();
  assert.equal(h.calls.length, 2);
  t.mock.timers.tick(250);
  assert.equal(await pending, true);
  assert.deepEqual(h.calls, [
    "get_platform",
    "network_helper_running",
    "network_helper_running",
    "network_helper_outdated",
  ]);
  assert.equal(h.progress.at(-1).phase, "pass");
});

const installCount = (h) => h.calls.filter((call) => call === "install_network_helper").length;

test("an old helper on Linux is updated with one prompt that says why", async () => {
  const h = harness([true, true], { outdated: [true] });
  assert.equal(await h.run(), true);
  assert.equal(installCount(h), 1);
  const asked = h.progress.find((step) => step.phase === "installing").message;
  assert.match(asked, /newer network helper/);
  assert.match(asked, /cancel to keep the one you have/);
  assert.equal(h.progress.at(-1).phase, "pass");
});

for (const token of [
  "admin_auth_cancelled",
  "admin_auth_failed",
  "pkexec_not_available",
  "helper install failed (exit 1): No space left on device",
]) {
  test(`an update that ends with ${token} goes on with the old helper and asks once`, async () => {
    const h = harness([true, true, true], {
      outdated: [true, true],
      installError: new Error(token),
    });
    assert.equal(await h.run(), true);
    assert.equal(h.progress.at(-1).phase, "pass");
    assert.match(h.progress.at(-1).message, /not updated, and you can continue/);
    // Retry of the connection check, or the stage opened again.
    assert.equal(await h.run(), true);
    assert.equal(h.progress.at(-1).phase, "pass");
    assert.equal(installCount(h), 1);
  });
}

test("an update that broke the helper is a warning, not a pass", async () => {
  const h = harness([true, false], {
    outdated: [true],
    installError: new Error("helper_startup_timeout"),
  });
  assert.equal(await h.run(), false);
  assert.match(h.progress.at(-1).message, /did not become ready/);
});

test("nobody is asked for a password when the age of the helper is unknown", async () => {
  for (const answer of [new Error(BUSY), null, "yes"]) {
    const h = harness([true], { outdated: [answer] });
    assert.equal(await h.run(), true);
    assert.equal(installCount(h), 0);
    assert.equal(h.progress.at(-1).phase, "pass");
  }
});

test("macOS asks for no update: an old helper counts as missing there", async () => {
  const h = harness([true], { os: "macos", outdated: [true] });
  assert.equal(await h.run(), true);
  assert.deepEqual(h.calls, ["get_platform", "network_helper_running"]);
});

test("persistent busy stops after three probes with a warning and no install", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness([new Error(BUSY), BUSY, BUSY]),
    pending = h.run();
  await settle();
  t.mock.timers.tick(250);
  await settle();
  t.mock.timers.tick(500);
  assert.equal(await pending, false);
  assert.equal(h.calls.filter((command) => command === "network_helper_running").length, 3);
  assert.ok(!h.calls.includes("install_network_helper"));
  assert.match(h.progress.at(-1).message, /still busy/);
});

for (const status of [
  new Error("IPC disconnected"),
  null,
  undefined,
  0,
  "unexpected error",
  { running: false },
]) {
  test(`failed or malformed status (${String(status)}) never authorizes installation`, async () => {
    const h = harness([status]);
    assert.equal(await h.run(), false);
    assert.deepEqual(h.calls, ["get_platform", "network_helper_running"]);
    assert.equal(h.progress.at(-1).phase, "warn");
  });
}

test("an explicit missing status installs once and verifies readiness", async () => {
  const h = harness([false, true], { os: "macos" });
  assert.equal(await h.run(), true);
  assert.deepEqual(h.calls, [
    "get_platform",
    "network_helper_running",
    "install_network_helper",
    "network_helper_running",
  ]);
});

test("a post-install busy response retries verification without reinstalling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness([false, BUSY, true]),
    pending = h.run();
  await settle();
  t.mock.timers.tick(250);
  assert.equal(await pending, true);
  assert.equal(h.calls.filter((command) => command === "install_network_helper").length, 1);
});

test("failed verification after installation remains a warning", async () => {
  const h = harness([false, new Error("bridge closed")]);
  assert.equal(await h.run(), false);
  assert.equal(h.progress.at(-1).phase, "warn");
  assert.equal(h.calls.filter((command) => command === "install_network_helper").length, 1);
});

test("cancelled administrator approval keeps its explanatory warning", async () => {
  const h = harness([false], { installError: new Error("admin_auth_cancelled") });
  assert.equal(await h.run(), false);
  assert.match(h.progress.at(-1).message, /approval was cancelled/);
  assert.equal(h.calls.filter((command) => command === "network_helper_running").length, 1);
});

for (const [token, expected] of [
  ["admin_auth_cancelled", /approval was cancelled/i],
  ["admin_auth_failed", /approval failed/i],
  ["helper_account_refused", /account may not use/i],
  ["pkexec_not_available", /authorization is unavailable/i],
  ["systemd_not_available", /service manager is unavailable/i],
  ["helper_binary_missing", /missing network helper files/i],
  ["helper_unit_missing", /missing network helper files/i],
  ["helper_startup_timeout", /did not become ready/i],
  ["network helper installation is already running", /still running/i],
]) {
  test(`helper failure ${token} has actionable guidance`, () => {
    assert.match(networkHelperFailureMessage(new Error(token)), expected);
  });
}

test("platform lookup failure cannot report the helper ready", async () => {
  for (const options of [
    { platformError: new Error("IPC disconnected") },
    { os: null },
    { os: "unknown" },
  ]) {
    const h = harness([], options);
    assert.equal(await h.run(), false);
    assert.deepEqual(h.calls, ["get_platform"]);
  }
});

test("Windows skips the Unix helper without invoking installer or status", async () => {
  const h = harness([], { os: "windows" });
  assert.equal(await h.run(), true);
  assert.deepEqual(h.calls, ["get_platform"]);
});

test("leaving during a retry cancels later probes, installation and progress", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness([BUSY, false]),
    pending = h.run();
  await settle();
  const progressCount = h.progress.length;
  h.controller.abort();
  assert.equal(await pending, false);
  t.mock.timers.tick(1000);
  assert.deepEqual(h.calls, ["get_platform", "network_helper_running"]);
  assert.equal(h.progress.length, progressCount);
});

test("leaving while a status probe is pending prevents a late false from installing", async () => {
  let resolve;
  const h = harness([
      new Promise((done) => {
        resolve = done;
      }),
    ]),
    pending = h.run();
  await settle();
  h.controller.abort();
  resolve(false);
  assert.equal(await pending, false);
  assert.ok(!h.calls.includes("install_network_helper"));
});

// Exercise the actual stage effect as well as the workflow: it must use the
// strict bridge, propagate warning status and cancel its advance callback.
const require = createRequire(import.meta.url),
  ts = require("typescript");
const source = readFileSync(
  new URL("./components/stages/Stage11_NetworkValidation.tsx", import.meta.url),
  "utf8"
);
const ast = ts.createSourceFile(
  "Stage11.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const component = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "Stage11_NetworkValidation"
);
const effect = component.body.statements.find(
  (node) =>
    ts.isExpressionStatement(node) &&
    ts.isCallExpression(node.expression) &&
    node.expression.expression.getText(ast) === "useEffect"
);
assert(effect, "Must exercise the real stage effect");
const program = ts.transpileModule(
  `const effect = ${effect.expression.arguments[0].getText(ast)};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;

function stageHarness(h, pathWarnings = [], loginPage = false, firewall = null, clock = {}) {
  const phases = [],
    advances = [],
    shownWarnings = [],
    loginPages = [],
    shownFirewall = [],
    shownClock = [];
  const context = {
    window: { __TAURI__: {} },
    ensureNetworkHelper,
    invokeStrict: h.invoke,
    invoke: async (command) => {
      if (command === "get_network_path_warnings") return pathWarnings;
      if (command === "network_login_page") return loginPage;
      if (command === "get_firewall_warning") return firewall;
      if (command === "get_clock_warning") {
        assert(!clock.allowed, "staff permitted it already");
        return clock.says ?? null;
      }
      assert.equal(command, "check_network_stability", "Helper checks must use the strict bridge");
      return { reachable: true, latency_ms: 10, quality: "excellent" };
    },
    setPathWarnings: (value) => shownWarnings.push(value),
    setLoginPage: (value) => loginPages.push(value),
    API_URL: "https://api.example.invalid",
    setFirewall: (value) => shownFirewall.push(value),
    setClock: (value) => shownClock.push(value),
    clockAllowedRef: { current: clock.allowed ?? false },
    withNullableTimeout: (promise) => promise,
    getNetworkProbeHost: () => "example.invalid",
    isGatingRelaxed: () => false,
    setLatency: () => {},
    setQuality: () => {},
    setPhase: (value) => phases.push(value),
    setHelperPhase: () => {},
    setHelperMessage: () => {},
    completedRef: { current: false },
    PASS_PAUSE_MS,
    onPass: () => advances.push("pass"),
    onWarn: () => advances.push("warn"),
  };
  const start = new Function(...Object.keys(context), `${program}; return effect;`)(
    ...Object.values(context)
  );
  return { phases, advances, shownWarnings, loginPages, shownFirewall, shownClock, start };
}

test("a proxy or VPN warning is shown and holds the stage instead of auto-advancing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const proxy = "A system HTTP proxy is set.";
  const h = harness([true]),
    stage = stageHarness(h, [proxy]),
    cleanup = stage.start();
  await settle();
  assert.deepEqual(stage.phases, ["checking", "pass"]);
  assert.deepEqual(stage.shownWarnings.at(-1), [proxy]);
  t.mock.timers.tick(PASS_PAUSE_MS);
  assert.deepEqual(stage.advances, [], "the candidate continues by hand once they have read it");
  cleanup();
});

test("a Wi-Fi login page holds the stage, and an answer that never comes does not", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [answer, phase, advances] of [
    [true, "warn", []],
    [false, "pass", ["pass"]],
    [null, "pass", ["pass"]],
  ]) {
    const stage = stageHarness(harness([true]), [], answer),
      cleanup = stage.start();
    await settle();
    assert.deepEqual(stage.phases, ["checking", phase]);
    assert.equal(stage.loginPages.at(-1), answer === true);
    t.mock.timers.tick(PASS_PAUSE_MS);
    assert.deepEqual(stage.advances, advances);
    cleanup();
  }
});

test("a firewall that would not protect the contest is shown and holds the stage", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const off = "Windows Firewall is switched off.";
  const h = harness([true]),
    stage = stageHarness(h, [], false, off),
    cleanup = stage.start();
  await settle();
  assert.deepEqual(stage.phases, ["checking", "pass"], "it keeps nobody out");
  assert.deepEqual(stage.shownFirewall, [null, off]);
  t.mock.timers.tick(PASS_PAUSE_MS);
  assert.deepEqual(stage.advances, []);
  cleanup();
});

test("a wrong clock is shown while it can still be set, unless staff permitted it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const says = "The clock of this computer is 5 hours 30 minutes behind.";
  for (const [clock, shown, advances] of [
    [{ says }, says, []],
    [{ says, allowed: true }, null, ["pass"]],
    [{}, null, ["pass"]],
  ]) {
    const stage = stageHarness(harness([true]), [], false, null, clock),
      cleanup = stage.start();
    await settle();
    assert.deepEqual(stage.phases, ["checking", "pass"], "it keeps nobody out here");
    assert.deepEqual(stage.shownClock, [null, shown]);
    t.mock.timers.tick(PASS_PAUSE_MS);
    assert.deepEqual(stage.advances, advances);
    cleanup();
  }
});

test("actual onboarding effect warns on persistent busy without requesting installation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness([BUSY, BUSY, BUSY]),
    stage = stageHarness(h),
    cleanup = stage.start();
  await settle();
  t.mock.timers.tick(250);
  await settle();
  t.mock.timers.tick(500);
  await settle();
  assert.deepEqual(stage.phases, ["checking", "warn"]);
  t.mock.timers.tick(PASS_PAUSE_MS);
  assert.deepEqual(stage.advances, []);
  assert.ok(!h.calls.includes("install_network_helper"));
  cleanup();
});

test("actual stage cleanup cancels a pending advance", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness([true]),
    stage = stageHarness(h),
    cleanup = stage.start();
  await settle();
  assert.deepEqual(stage.phases, ["checking", "pass"]);
  cleanup();
  t.mock.timers.tick(PASS_PAUSE_MS);
  assert.deepEqual(stage.advances, []);
});

test("supported older WebKit signals need no throwIfAborted method", async () => {
  const h = harness([true]);
  Object.defineProperty(h.controller.signal, "throwIfAborted", { value: undefined });
  assert.equal(await h.run(), true);
});

// A-07. The helper check put no deadline on its native calls, and the stage
// shows only a spinner until it settles: a command that never answers, or an
// administrator prompt hidden behind the full-screen setup window, left Exit
// setup as the only way out. Every call is now bounded, and an unanswered
// call ends in the stage's existing warning with Retry and Continue.
for (const hung of ["get_platform", "network_helper_running", "install_network_helper"]) {
  test(`the helper check settles with a warning when ${hung} never answers`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const progress = [];
    const commands = [];
    let result;
    const invoke = (command) => {
      commands.push(command);
      if (command === hung) return new Promise(() => {});
      if (command === "get_platform") return Promise.resolve({ os: "linux" });
      if (command === "network_helper_running") return Promise.resolve(false);
      return Promise.resolve(null);
    };
    void ensureNetworkHelper({
      invoke,
      signal: new AbortController().signal,
      onProgress: (next) => progress.push(next),
    }).then((ready) => {
      result = ready;
    });
    for (let second = 0; second < 60 && result === undefined; second++) {
      t.mock.timers.tick(1000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    assert.equal(result, false, "still on its spinner after 60 s with no action offered");
    assert.equal(progress.at(-1).phase, "warn");
    assert.match(progress.at(-1).message, /continue with warning/i);
    if (hung === "install_network_helper") {
      assert.match(progress.at(-1).message, /approval/i, "says what is outstanding");
      assert.equal(commands.filter((c) => c === hung).length, 1, "the prompt is not re-issued");
    } else {
      assert.ok(!commands.includes("install_network_helper"), "an unknown status never installs");
    }
  });
}

test("a status answer that arrives after its deadline cannot start an installation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const commands = [];
  let answer;
  let result;
  void ensureNetworkHelper({
    invoke: (command) => {
      commands.push(command);
      if (command === "get_platform") return Promise.resolve({ os: "macos" });
      return new Promise((resolve) => {
        answer = resolve;
      });
    },
    signal: new AbortController().signal,
    onProgress() {},
  }).then((ready) => {
    result = ready;
  });
  for (let second = 0; second < 30 && result === undefined; second++) {
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
  assert.equal(result, false);
  answer(false);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.deepEqual(commands, ["get_platform", "network_helper_running"]);
});

test("a prompt answered in good time is unaffected and leaves no deadline behind", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let running = false;
  let approve;
  let result;
  const progress = [];
  void ensureNetworkHelper({
    invoke: (command) => {
      if (command === "get_platform") return Promise.resolve({ os: "linux" });
      if (command === "network_helper_running") return Promise.resolve(running);
      return new Promise((resolve) => {
        approve = () => {
          running = true;
          resolve(null);
        };
      });
    },
    signal: new AbortController().signal,
    onProgress: (next) => progress.push(next),
  }).then((ready) => {
    result = ready;
  });
  for (let i = 0; i < 20; i++) await Promise.resolve();
  t.mock.timers.tick(20_000);
  approve();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(result, true);
  t.mock.timers.tick(120_000);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(progress.at(-1).phase, "pass", "no late warning from a finished check");
});

test("the stage names the outstanding administrator prompt instead of a bare spinner", async () => {
  const { readFileSync } = await import("node:fs");
  const stage = readFileSync(
    new URL("./components/stages/Stage11_NetworkValidation.tsx", import.meta.url),
    "utf8"
  );
  assert.match(stage, /helperPhase === "installing" \? helperMessage : "Checking your connection"/);
});

// A-07 follow-up. The 30 s deadline includes the candidate's own password
// typing, so a slow answer is not "unanswered": the wording must stay true
// while the prompt may still be open. And Retry after the deadline must pick
// up that same installation (finished or still open), never start a second.
test("after the install deadline the wording says the prompt may still be open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const progress = [];
  let result;
  void ensureNetworkHelper({
    invoke: (command) =>
      command === "get_platform"
        ? Promise.resolve({ os: "macos" })
        : command === "network_helper_running"
          ? Promise.resolve(false)
          : new Promise(() => {}),
    signal: new AbortController().signal,
    onProgress: (next) => progress.push(next),
  }).then((ready) => {
    result = ready;
  });
  for (let second = 0; second < 60 && result === undefined; second++) {
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
  const { message } = progress.at(-1);
  assert.doesNotMatch(message, /has not been answered/);
  assert.match(message, /may still be open/);
  assert.match(message, /retry/i);
  assert.match(message, /continue with warning/i);
});

for (const answered of ["before Retry", "after Retry"]) {
  test(`a prompt answered late (${answered}) is picked up by Retry without a second install`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let running = false;
    let approve;
    const installs = [];
    const invoke = (command) => {
      if (command === "get_platform") return Promise.resolve({ os: "linux" });
      if (command === "network_helper_running") return Promise.resolve(running);
      if (command === "network_helper_outdated") return Promise.resolve(false);
      installs.push(command);
      return new Promise((resolve) => {
        approve = () => {
          running = true;
          resolve(null);
        };
      });
    };
    const check = () => {
      const out = { result: undefined, progress: [] };
      void ensureNetworkHelper({
        invoke,
        signal: new AbortController().signal,
        onProgress: (next) => out.progress.push(next),
      }).then((ready) => {
        out.result = ready;
      });
      return out;
    };
    const settle = async (out) => {
      for (let second = 0; second < 60 && out.result === undefined; second++) {
        t.mock.timers.tick(1000);
        for (let i = 0; i < 20; i++) await Promise.resolve();
      }
    };
    const first = check();
    await settle(first);
    assert.equal(first.result, false, "the deadline passed with the prompt still open");
    if (answered === "before Retry") approve();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const retry = check();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    if (answered === "after Retry") approve();
    await settle(retry);
    assert.equal(retry.result, true);
    assert.equal(retry.progress.at(-1).phase, "pass");
    assert.deepEqual(installs, ["install_network_helper"], "one administrator prompt, not two");
  });
}

test("every row of the connection check is there before the short pause ends", () => {
  const rows = readFileSync(
    new URL("./components/stages/Stage11_NetworkValidation.tsx", import.meta.url),
    "utf8"
  );
  assert.match(rows, /label="Server connection established"/);
  assert.doesNotMatch(rows, /\bdelay=/, "a row that comes later is never seen");
});
