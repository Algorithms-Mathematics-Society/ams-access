import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { CHECKING_ROWS, mergeScanRows } from "./readiness-rows.ts";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const source = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "page.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const home = ast.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "HomePage"
);
const scan = home.body.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "runIntegrityScan"
);
const lifecycle = home.body.statements.find(
  (node) =>
    ts.isExpressionStatement(node) &&
    ts.isCallExpression(node.expression) &&
    node.expression.expression.getText(ast) === "useEffect" &&
    node.expression.arguments[0].getText(ast).includes("void runIntegrityScan")
);
assert(scan && lifecycle, "Test must exercise the actual Home scan and its lifecycle effect");
const program = ts.transpileModule(
  `${scan.getText(ast)}\nconst effect = ${lifecycle.expression.arguments[0].getText(ast)};`,
  {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }
).outputText;
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function harness({ label = "linux", camera } = {}) {
  const calls = [],
    applied = [],
    logs = [],
    evaluated = [];
  let readiness = CHECKING_ROWS;
  let policy;
  const lastScannedAtRef = { current: null };
  let telemetry = { platform: null, lastScannedAt: null };
  const context = {
    setTelemetryQuery: (update) => {
      telemetry = update(telemetry);
    },
    lastScannedAtRef,
    scanGenerationRef: { current: 0 },
    setReadinessReport: (report) => {
      if (report) applied.push(report);
    },
    setReadiness: (value) => {
      readiness = typeof value === "function" ? value(readiness) : value;
    },
    CHECKING_ROWS,
    mergeScanRows,
    hasNativeBridge: () => true,
    nativeCheckFallback: () => "fail",
    setDevicePlatform() {},
    appendSecurityEvent: (event) => logs.push(event),
    getBrowserMediaAvailability: async () =>
      (await camera) ?? { cameraAvailable: true, microphoneAvailable: true },
    getOrCreateDeviceId: () => "device",
    fetchOrganizerOverrides: async () => [],
    API_URL: "https://example.invalid",
    participantToken: () => "token",
    invoke: async (command) =>
      command === "get_platform" ? { label, os: label } : { os: label, display_server: "x11" },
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
  const keys = Object.keys(context);
  // Effect dependencies are component state; keep the same lexical bindings
  // across renders while deferred promises capture their own scan arguments.
  const scopedCreate = new Function(
    ...keys,
    `let identityHydrated = false; ${program}\nreturn { scan: runIntegrityScan, start: (target, hydrated = true) => { identityHydrated = hydrated; return effect(); } };`
  );
  const { start, scan: manual } = scopedCreate(...Object.values(context));
  return {
    ...{ start, manual, calls, applied, logs, evaluated, lastScannedAtRef },
    test: (rows) => {
      readiness = { ...readiness, ...rows };
    },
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
