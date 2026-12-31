import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { provenKeyboard, rememberKeyboard } from "./keyboard-proof.ts";
import { CHECKING_ROWS, mergeScanRows, rowsAfterBrokenRescan } from "./readiness-rows.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const source = readFileSync(new URL("./use-device-readiness.ts", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "use-device-readiness.ts",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS
);
const home = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "useDeviceReadiness"
);
const scan = home.body.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "runIntegrityScan"
);
const again = home.body.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "rescan"
);
const telemetryScan = home.body.statements.find(
  (node) =>
    ts.isVariableStatement(node) &&
    node.declarationList.declarations[0].name.getText(ast) === "refreshTelemetry"
);
const lifecycle = home.body.statements.find(
  (node) =>
    ts.isExpressionStatement(node) &&
    ts.isCallExpression(node.expression) &&
    node.expression.expression.getText(ast) === "useEffect" &&
    node.expression.arguments[0].getText(ast).includes("void runIntegrityScan")
);
assert(
  scan && again && telemetryScan && lifecycle,
  "Test must exercise the actual Home scan and its lifecycle effect"
);
const program = ts.transpileModule(
  `${telemetryScan.getText(ast)}\n${scan.getText(ast)}\n${again.getText(ast)}\nconst effect = ${lifecycle.expression.arguments[0].getText(ast)};`,
  {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }
).outputText;
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function harness({
  label = "linux",
  os = label,
  camera,
  restorePending = false,
  microphoneGone,
} = {}) {
  const calls = [],
    applied = [],
    logs = [],
    evaluated = [],
    cameras = [];
  let readiness = CHECKING_ROWS;
  let policy;
  let verdictFails = false;
  const lastScannedAtRef = { current: null };
  let telemetry = { platform: null, lastScannedAt: null };
  let missing = null;
  const context = {
    setTelemetryQuery: (update) => {
      telemetry = update(telemetry);
    },
    lastScannedAtRef,
    scanGenerationRef: { current: 0 },
    rescanRef: { current: null },
    telemetryInFlightRef: { current: null },
    useCallback: (callback) => callback,
    withTelemetryTimeout: (request) => request,
    TELEMETRY_STALE_MS: 30_000,
    setReadinessReport: (report) => {
      if (report) applied.push(report);
    },
    setReadiness: (value) => {
      readiness = typeof value === "function" ? value(readiness) : value;
    },
    CHECKING_ROWS,
    mergeScanRows,
    rowsAfterBrokenRescan,
    testedMicrophoneGone: async () => Boolean(microphoneGone),
    provenKeyboard,
    rememberKeyboard,
    hasNativeBridge: () => true,
    nativeCheckFallback: () => "fail",
    setDevicePlatform() {},
    setCameraMissing: (value) => (missing = value),
    appendSecurityEvent: (event) => logs.push(event),
    cameraSession: { preferredVideoDevice: () => "usb-camera" },
    getBrowserMediaAvailability: async (deviceId) => {
      cameras.push(deviceId);
      return (await camera) ?? { cameraAvailable: true, microphoneAvailable: true };
    },
    getOrCreateDeviceId: () => "device",
    fetchOrganizerOverrides: async () => [],
    API_URL: "https://example.invalid",
    participantToken: () => "token",
    invoke: async (command) =>
      command === "get_platform"
        ? label && { label, os }
        : command === "get_full_telemetry"
          ? { platform: { os, version: "11" }, processes: { clean: true, found: [] } }
          : command === "get_lockdown_restore_status"
            ? { pending: restorePending, items: [] }
            : { os: label, display_server: "x11" },
    sessionPolicy: (profile) => (policy = { profile }),
    applyOrganizerOverrides: (policy) => policy,
    // The scan probes the network now (it used to pass `networkHost: undefined`
    // and then report the missing result as a failure), so the harness has to
    // supply the host helper the same way it supplies every other binding.
    getNetworkProbeHost: () => "canary.invalid",
    collectDeviceState: (options) =>
      new Promise((resolve, reject) =>
        calls.push({ options: { ...options, policy }, resolve, reject })
      ),
    evaluateSessionReadiness: async (options) => {
      evaluated.push(options);
      if (verdictFails) throw new Error("No verdict");
      return options.deviceState;
    },
    readinessFromReport: (report) => ({
      camera:
        report.camera_available === null ? "unavailable" : report.camera_available ? "ok" : "warn",
      mic: report.microphone_available === null ? "unavailable" : "ok",
      keyboard: "ok",
      restrictedApps: report.apps ?? "ok",
      reportId: report.id,
    }),
  };
  const keys = [...Object.keys(context), "readiness"];
  // Effect dependencies are component state; keep the same lexical bindings
  // across renders while deferred promises capture their own scan arguments.
  const scopedCreate = new Function(
    ...keys,
    `let ready = false; ${program}\nreturn { scan: runIntegrityScan, rescan, refreshTelemetry, start: (target, hydrated = true) => { ready = hydrated; return effect(); } };`
  );
  // As a render does: the rows of that moment.
  const create = () => scopedCreate(...Object.values(context), readiness);
  const { start, scan: manual } = create();
  return {
    cameraMissing: () => missing,
    ...{ start, manual, calls, applied, logs, evaluated, cameras, lastScannedAtRef },
    test: (rows) => {
      readiness = { ...readiness, ...rows };
    },
    rescan: () => create().rescan(),
    scanFromSettings: () => create().refreshTelemetry(true, "SETTINGS"),
    failVerdict: () => (verdictFails = true),
    readiness: () => readiness,
    telemetry: () => telemetry,
    lastScannedAt: () => lastScannedAtRef.current,
  };
}

test("Home stays informational and rejects stale automatic/manual readiness reports", async () => {
  const h = harness();
  assert.equal(h.start(null, false), undefined);
  await settle();
  assert.equal(h.calls.length, 0);
  let cleanup = h.start(null);
  await settle();
  assert.equal(h.calls[0].options.policy.profile, "internal_pilot");
  cleanup();
  const strict = h.manual(undefined, "contest");
  await settle();
  assert.equal(h.calls[1].options.policy.profile, "strict_contest");
  cleanup();
  cleanup = h.start(null);
  await settle();
  assert.equal(h.calls[2].options.policy.profile, "internal_pilot");
  h.calls[1].resolve({ id: "stale-strict", decision: "blocked" });
  h.calls[0].resolve({ id: "stale-baseline", decision: "allowed" });
  await strict;
  await settle();
  assert.equal(h.applied.length, 0);
  assert.equal(h.readiness().camera, "checking");
  h.calls[2].resolve({ id: "fresh-baseline", decision: "allowed" });
  await settle();
  assert.deepEqual(
    h.applied.map((report) => report.id),
    ["fresh-baseline"]
  );
  assert.equal(h.readiness().camera, "ok");
  assert.equal(h.readiness().reportId, "fresh-baseline");
  cleanup();
});

const answered = { cameraAvailable: true, microphoneAvailable: null };

test("the other checks are shown while the camera has not answered", async () => {
  let answer;
  const h = harness({ camera: new Promise((resolve) => (answer = resolve)) });
  const cleanup = h.start(null);
  await settle();
  assert.equal(h.calls.length, 1, "the native scan does not wait for the camera");
  h.calls[0].resolve({ id: "scan", decision: "allowed" });
  await settle();
  assert.equal(h.readiness().keyboard, "ok");
  assert.equal(h.readiness().camera, "checking");
  // Its report comes along, so that the rows say "Must fix" and not "Warning".
  assert.deepEqual(
    h.applied.map((report) => report.camera_available),
    [null]
  );
  answer(answered);
  await settle();
  assert.equal(h.readiness().camera, "ok");
  assert.equal(h.applied.length, 2);
  assert.equal(h.applied[1].camera_available, true);
  assert.equal(h.calls.length, 1, "scanned once");
  assert.ok(!h.logs.some((line) => /scan failed/.test(line)));
  cleanup();
});

test("a scan by a guide while the camera opens is newer than the first scan", async () => {
  let answer;
  const h = harness({ camera: new Promise((resolve) => (answer = resolve)) });
  const cleanup = h.start(null);
  await settle();
  h.calls[0].resolve({ id: "scan", decision: "allowed", apps: "warn" });
  await settle();
  assert.equal(h.readiness().restrictedApps, "warn");
  // The student closed the app and pressed "Run scan again".
  h.test({ restrictedApps: "ok", network: "ok" });
  h.lastScannedAtRef.current = 1;
  answer(answered);
  await settle();
  assert.deepEqual([h.readiness().restrictedApps, h.readiness().camera], ["ok", "ok"]);
  cleanup();
});

test("a camera that answered first is judged once, together with the rest", async () => {
  const h = harness();
  const cleanup = h.start(null);
  await settle();
  h.calls[0].resolve({ id: "scan", decision: "allowed" });
  await settle();
  assert.equal(h.evaluated.length, 1);
  cleanup();
});

test("Home tests the camera that was chosen in Settings", async () => {
  const h = harness();
  const cleanup = h.start(null);
  await settle();
  assert.deepEqual(h.cameras, ["usb-camera"]);
  cleanup();
});

for (const label of ["macos", "windows_msix"])
  test(`${label}: the camera is answered before the native scan starts`, async () => {
    let answer;
    const h = harness({ label, camera: new Promise((resolve) => (answer = resolve)) });
    const cleanup = h.start(null);
    await settle();
    assert.equal(h.calls.length, 0);
    answer(answered);
    await settle();
    assert.equal(h.calls.length, 1);
    cleanup();
  });

test("a system that does not say its name: the camera is answered first", async () => {
  let answer;
  const h = harness({ label: null, camera: new Promise((resolve) => (answer = resolve)) });
  const cleanup = h.start(null);
  await settle();
  assert.equal(h.calls.length, 0);
  answer(answered);
  await settle();
  assert.equal(h.calls.length, 1);
  cleanup();
});

test("a scan from Settings keeps what the first scan learned about this system", async () => {
  const h = harness({ label: "windows_no_firewall", os: "windows" });
  const cleanup = h.start(null);
  await settle();
  await h.scanFromSettings();
  // Without the label the guide would send an ordinary student to an administrator.
  assert.deepEqual(h.telemetry().platform, {
    label: "windows_no_firewall",
    os: "windows",
    version: "11",
  });
  cleanup();
});

test("a scan that broke off still says what the camera answered", async () => {
  let answer;
  const h = harness({ camera: new Promise((resolve) => (answer = resolve)) });
  const cleanup = h.start(null);
  await settle();
  h.calls[0].reject(new Error("Device scan could not complete"));
  await settle();
  answer(answered);
  await settle();
  assert.deepEqual(
    [h.readiness().camera, h.readiness().keyboard, h.readiness().network],
    ["ok", "fail", "unavailable"]
  );
  cleanup();
});

test("the scan keeps whether there is no camera at all", async () => {
  for (const [camera, missing] of [
    [{ ...answered, cameraAvailable: false, cameraMissing: true }, true],
    [{ ...answered, cameraAvailable: false }, false],
    [answered, false],
  ]) {
    const h = harness({ camera: Promise.resolve(camera) });
    const cleanup = h.start(null);
    await settle();
    assert.equal(h.cameraMissing(), missing);
    cleanup();
  }
});

test("a test in Settings during the scan is newer than the scan", async () => {
  const h = harness({ camera: Promise.resolve({ ...answered, cameraAvailable: false }) });
  const cleanup = h.start(null);
  await settle();
  // The telemetry scan of Settings fills the keyboard row with a guess.
  h.test({ camera: "ok", mic: "ok", keyboard: "fail" });
  h.calls[0].resolve({ id: "scan", decision: "allowed" });
  await settle();
  assert.deepEqual(
    [h.readiness().camera, h.readiness().mic, h.readiness().keyboard],
    ["ok", "ok", "ok"]
  );
  cleanup();
});

test("Home's scan tells the guide which system this is", async () => {
  const h = harness();
  const cleanup = h.start(null);
  await settle();
  assert.deepEqual(h.telemetry().platform, { label: "linux", os: "linux" });
  assert.equal(h.telemetry().lastScannedAt, null, "that alone is no device scan");
  cleanup();
});

async function scanned(options = {}) {
  const h = harness(options);
  const cleanup = h.start(null);
  await settle();
  h.calls[0].resolve({ id: "first", decision: "allowed" });
  await settle();
  h.test({ keyboard: "warn", mic: "ok" });
  return { h, cleanup };
}

test("a rescan measures everything again and keeps the rows meanwhile", async () => {
  const { h, cleanup } = await scanned();
  const answer = h.rescan();
  await settle();
  assert.equal(h.calls.length, 2, "the native device scan ran again");
  assert.equal(h.calls[1].options.activateKeyboard, true);
  assert.equal(h.readiness().keyboard, "warn", "nothing goes back to Checking");
  h.calls[1].resolve({ id: "second", decision: "allowed" });
  assert.equal((await answer).keyboard, "ok");
  assert.equal(h.readiness().keyboard, "ok");
  assert.equal(h.readiness().mic, "ok", "a tested microphone is not forgotten");
  assert.equal(h.applied.at(-1).id, "second");
  cleanup();
});

test("a rescan with a slow camera shows no half result", async () => {
  let answer;
  const cameras = [Promise.resolve(answered), new Promise((resolve) => (answer = resolve))];
  const { h, cleanup } = await scanned({
    camera: { then: (...on) => cameras.shift().then(...on) },
  });
  const rows = h.rescan();
  await settle();
  h.calls[1].resolve({ id: "second", decision: "allowed" });
  await settle();
  assert.equal(h.readiness().keyboard, "warn", "not yet judged");
  assert.equal(h.applied.length, 1);
  answer(answered);
  assert.equal((await rows).keyboard, "ok");
  assert.deepEqual(
    h.applied.map((report) => report.camera_available),
    [true, true]
  );
  cleanup();
});

test("after a rescan that broke off no old result is green, and what was found stays", async () => {
  const { h, cleanup } = await scanned();
  assert.deepEqual([h.readiness().restrictedApps, h.readiness().mic], ["ok", "ok"]);
  const answer = h.rescan();
  await settle();
  h.calls[1].reject(new Error("Device scan could not complete"));
  assert.equal(await answer, null);
  const { camera, mic, keyboard, restrictedApps } = h.readiness();
  assert.deepEqual([keyboard, restrictedApps, mic], ["warn", "unavailable", "unavailable"]);
  assert.equal(camera, "ok", "the camera has answered just now");
  assert.equal(h.applied.length, 1);
  cleanup();
});

test("what Settings or a guide measured during a rescan that broke off is not old", async () => {
  const { h, cleanup } = await scanned();
  h.test({ network: "ok", mic: "fail" });
  const answer = h.rescan();
  await settle();
  h.test({ mic: "ok" });
  h.lastScannedAtRef.current = 1;
  h.calls[1].reject(new Error("Device scan could not complete"));
  await answer;
  const { network, restrictedApps, mic } = h.readiness();
  assert.deepEqual([network, restrictedApps, mic], ["ok", "ok", "ok"]);
  cleanup();
});

test("a rescan whose verdict failed does not call its own facts newer", async () => {
  const { h, cleanup } = await scanned();
  const answer = h.rescan();
  await settle();
  h.failVerdict();
  const restricted_processes = { clean: false, found: ["obs"] };
  h.calls[1].resolve({ restricted_processes, network: { reachable: true } });
  assert.equal(await answer, null);
  assert.equal(h.readiness().restrictedApps, "unavailable");
  cleanup();
});

test("a tested microphone that is no longer there is not green after a rescan", async () => {
  const { h, cleanup } = await scanned({ microphoneGone: true });
  const answer = h.rescan();
  await settle();
  h.calls[1].resolve({ id: "second", decision: "allowed" });
  await answer;
  assert.deepEqual([h.readiness().mic, h.readiness().keyboard], ["unavailable", "ok"]);
  // Not a result of its own: a failed test in Settings stays a failed test.
  h.test({ mic: "fail" });
  const again = h.rescan();
  await settle();
  h.calls[2].resolve({ id: "third", decision: "allowed" });
  await again;
  assert.equal(h.readiness().mic, "fail");
  cleanup();
});

test("a rescan that a recovery ended early is repeated as a rescan", async () => {
  const { h, cleanup } = await scanned();
  const answer = h.rescan();
  await settle();
  h.calls[1].reject("Device probe was superseded by desktop entry or recovery.");
  await settle();
  assert.equal(h.calls.length, 3);
  assert.equal(h.readiness().keyboard, "warn");
  h.calls[2].resolve({ id: "third", decision: "allowed" });
  assert.equal((await answer).keyboard, "ok");
  cleanup();
});

test("pressing again joins the rescan that runs, and the next one is new", async () => {
  const { h, cleanup } = await scanned();
  const answers = [h.rescan(), h.rescan(), h.rescan()];
  await settle();
  assert.equal(h.calls.length, 2, "one more native scan, not three");
  h.calls[1].resolve({ id: "second", decision: "allowed" });
  for (const rows of await Promise.all(answers)) assert.equal(rows.keyboard, "ok");
  void h.rescan();
  await settle();
  assert.equal(h.calls.length, 3);
  cleanup();
});

test("a rescan before the first result is a first scan: no row stays at Checking", async () => {
  const h = harness();
  const cleanup = h.start(null);
  await settle();
  const answer = h.rescan();
  await settle();
  h.calls[1].reject(new Error("Device scan could not complete"));
  assert.equal(await answer, null);
  assert.ok(!Object.values(h.readiness()).includes("checking"));
  cleanup();
});

test("leaving Home drops a rescan", async () => {
  const { h, cleanup } = await scanned();
  const answer = h.rescan();
  await settle();
  cleanup();
  h.calls[1].resolve({ id: "late", decision: "allowed" });
  assert.equal(await answer, null);
  assert.equal(h.applied.length, 1);
});

test("the guide checks again what it is about, and Home offers it without a guide", () => {
  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  assert.match(page, /if \(key === "restrictedApps" \|\| key === "network"\)/);
  assert.match(page, /const rows = await rescan\(\);/);
  assert.match(page, /onCheckAgain=\{rescan\}/);
});

test("Linux: Home switches the desktop's shortcuts once, and again where it matters", async (t) => {
  t.after(() => rememberKeyboard("linux", null));
  const active = { active: true, method: "gsettings/wayland", platform: "linux" };
  const visit = async (options, keyboard = active) => {
    const h = harness(options);
    const cleanup = h.start(null);
    await settle();
    const { activateKeyboard } = h.calls[0].options;
    h.calls[0].resolve({
      id: "scan",
      decision: "allowed",
      keyboard: activateKeyboard ? keyboard : null,
    });
    await settle();
    const judged = h.evaluated.at(-1).deviceState.keyboard;
    cleanup();
    return [activateKeyboard, judged];
  };
  assert.deepEqual(await visit(), [true, active]);
  assert.deepEqual(await visit(), [false, active], "the second visit uses the first result");
  assert.deepEqual(await visit({ restorePending: true }), [true, active], "it also puts back");
  const none = { ...active, active: false };
  assert.deepEqual(await visit({ restorePending: true }, none), [true, none]);
  assert.deepEqual(await visit(), [true, active], "a failure is never remembered");
  assert.equal((await visit({ label: "windows" }))[0], true);
  assert.equal((await visit({ label: "macos" }))[0], true);
});

test("Settings and Device use what Home's scan measured", async () => {
  const h = harness();
  const cleanup = h.start(null);
  await settle();
  const restricted_processes = { clean: false, found: ["obs"] };
  const network = { reachable: true, quality: "good", latency_ms: 40, jitter_ms: 2 };
  h.calls[0].resolve({ id: "scan", decision: "allowed", restricted_processes, network });
  await settle();
  const seen = h.telemetry();
  assert.deepEqual([seen.processes, seen.network], [restricted_processes, network]);
  assert.equal(seen.env.display_server, "x11");
  assert.equal(seen.lastScannedAt, h.lastScannedAt(), "fresh for refreshTelemetry as well");
  assert.ok(Date.now() - seen.lastScannedAt < 5000);
  cleanup();
});

test("a scan without programs or network leaves the scan to Settings", async () => {
  const h = harness();
  const cleanup = h.start(null);
  await settle();
  h.calls[0].resolve({ id: "scan", decision: "allowed", restricted_processes: null });
  await settle();
  assert.equal(h.lastScannedAt(), null);
  cleanup();
});

test("a new Home scan invalidates an outstanding manual rescan", async () => {
  const h = harness();
  let cleanup = h.start("first");
  await settle();
  const manual = h.manual(undefined, "first");
  await settle();
  cleanup();
  cleanup = h.start("second");
  await settle();
  h.calls[0].resolve({ id: "old-automatic", decision: "allowed" });
  h.calls[1].resolve({ id: "old-manual", decision: "allowed" });
  await manual;
  await settle();
  assert.equal(h.applied.length, 0);
  h.calls[2].resolve({ id: "second-contest", decision: "blocked" });
  await settle();
  assert.deepEqual(
    h.applied.map((report) => report.id),
    ["second-contest"]
  );
  assert.equal(h.evaluated.at(-1).contestId, null);
  assert.equal(h.calls[2].options.policy.profile, "internal_pilot");
  cleanup();
});
