import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { fetchOrganizerOverrides, strictContestPolicy } from "@ams/api-client";
import { CLIENT_VERSION, request } from "../../../lib/proctor-api.ts";
import { contestPolicy } from "./effective-policy.ts";
import { refreshEntryValue } from "./entry-attempt.ts";
import { displayObservation, screenHint } from "./display-check.ts";
import { readinessAction } from "./readiness-action.ts";

// What staff permit reaches a candidate who is stopped in setup, and a question
// to the server that gets no answer is not the answer "nothing is permitted".
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const compile = (source) =>
  ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
const page = read("./page.tsx");

const SOON = Date.now() + 60 * 60_000;
const grant = (check_kind) => ({ check_kind, expires_at_ms: SOON });
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const flush = () => new Promise((resolve) => setImmediate(resolve));

const NO_CAMERA = { check: "camera", reason: "camera_unavailable", detail: "camera missing" };

/** The report to staff, with the real request. A new page starts with none sent. */
function newPage() {
  const output = {};
  new Function("require", "exports", "navigator", compile(read("./stopped-report.ts")))(
    (name) =>
      ({
        "@/lib/proctor-api": { CLIENT_VERSION, request },
        "./support": { getOrCreateDeviceId: () => "d" },
      })[name],
    output,
    { platform: "Win32" }
  );
  return output;
}

/** The real hook and the real request, over a server that `answer` plays. */
function watch(t, { stopped = true, checks = ["camera"], answer, report = null, ...more }) {
  const server = { answer, asked: 0, reports: [], takeReport: more.takeReport };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/participant/contests/c1/readiness-reports")) {
      server.reports.push(JSON.parse(init.body));
      return server.takeReport?.() ?? json({ status: "recorded" }, 202);
    }
    server.asked++;
    return server.answer();
  });
  let tick = null;
  let stop;
  const got = [];
  const output = {};
  const page = more.page ?? newPage();
  new Function(
    "require",
    "exports",
    "window",
    "setInterval",
    "clearInterval",
    compile(read("./use-waiver-watch.ts"))
  )(
    (name) =>
      ({
        react: { useRef: (current) => ({ current }), useEffect: (run) => (stop = run() ?? stop) },
        "./stopped-report": page,
        "@ams/api-client": { fetchOrganizerOverrides },
        "@/lib/candidate-auth": { participantToken: () => "token" },
        "./support": { API_URL: "https://fixture.invalid", getOrCreateDeviceId: () => "d" },
      })[name],
    output,
    { location: { search: "?contestId=c1" } },
    (callback) => (tick = callback),
    () => (tick = null)
  );
  output.useWaiverWatch(
    stopped,
    checks,
    (grants) => got.push(grants.map((g) => g.check_kind)),
    report
  );
  return { server, got, tick: () => tick?.(), stop: () => stop() };
}

test("a check that stops the candidate opens as soon as staff permit it", async (t) => {
  const w = watch(t, { answer: () => json({ detail: "busy" }, 503) });
  await w.tick();
  w.server.answer = () => json([]);
  await w.tick();
  w.server.answer = () => json([grant("external_display")]);
  await w.tick();
  assert.deepEqual(w.got, [], "no answer, nothing permitted, another check permitted");
  w.server.answer = () => json([grant("external_display"), grant("camera")]);
  await w.tick();
  assert.deepEqual(w.got, [["external_display", "camera"]]);
  w.server.answer = async () => {
    w.stop();
    return json([grant("camera")]);
  };
  await w.tick();
  assert.equal(w.got.length, 1, "the candidate went on meanwhile");
});

test("a check that stops nobody asks nothing", (t) => {
  const w = watch(t, { stopped: false, answer: () => json([]) });
  w.tick();
  assert.equal(w.server.asked, 0);
});

test("a check that stops the candidate is on the console, where staff can permit it", async (t) => {
  const page = newPage();
  const w = watch(t, { answer: () => json([]), report: NO_CAMERA, page });
  assert.equal(w.server.reports.length, 1, "at once, not after ten seconds");
  const [{ report, ...sent }] = w.server.reports;
  assert.deepEqual(sent, {
    contest_uid: "c1",
    device_fingerprint: "d",
    passed: false,
    failed_checks: ["camera"],
    unsupported_checks: [],
    os_name: "windows",
    app_version: CLIENT_VERSION,
  });
  assert.equal(report.decision, "blocked");
  assert.deepEqual(
    report.checks.map(({ kind, outcome, detail }) => [kind, outcome, detail]),
    [["camera", "fail", "camera missing"]]
  );
  await flush();
  await w.tick();
  await w.tick();
  assert.equal(
    watch(t, { answer: () => json([]), report: NO_CAMERA, page }).server.reports.length,
    0
  );
  assert.equal(w.server.reports.length, 1, "the same reason again is no news");

  const busy = { ...NO_CAMERA, detail: "camera busy" };
  assert.equal(watch(t, { answer: () => json([]), report: busy, page }).server.reports.length, 1);
  page.forgetStoppedReports();
  const later = watch(t, { answer: () => json([]), report: NO_CAMERA, page });
  assert.equal(later.server.reports.length, 1, "setup from the start tells it again");
});

test("a report that does not arrive holds nobody up and is tried a few times only", async (t) => {
  const settle = async () => {
    for (let i = 0; i < 5; i++) await flush();
  };
  const w = watch(t, {
    answer: () => json([grant("camera")]),
    report: NO_CAMERA,
    takeReport: () => json({ detail: "busy" }, 503),
  });
  for (let i = 0; i < 8; i++) {
    await settle();
    await w.tick();
  }
  assert.equal(w.got.length, 8, "the question for a permission goes on");
  assert.equal(w.server.reports.length, 4);

  const refused = watch(t, {
    answer: () => json([]),
    report: NO_CAMERA,
    takeReport: () => json({ detail: "contest not found" }, 404),
  });
  await settle();
  await refused.tick();
  assert.equal(refused.server.reports.length, 1, "a refusal stays one");

  let taken = false;
  const offline = watch(t, {
    answer: () => json([]),
    report: NO_CAMERA,
    takeReport: () => {
      if (!taken) throw new TypeError("Failed to fetch");
    },
  });
  await settle();
  taken = true;
  await offline.tick();
  await settle();
  await offline.tick();
  assert.equal(offline.server.reports.length, 2, "arrived at the second try");
});

test("nothing is reported while the candidate can go on, or can still solve it alone", (t) => {
  const none = (options) => watch(t, { answer: () => json([]), ...options }).server.reports;
  assert.equal(none({ stopped: false, report: NO_CAMERA }).length, 0);
  assert.equal(none({ report: null }).length, 0);
});

/** The real camera step with its state given, and what it waits for. */
const cameraStep = (state, policy) => step("Stage7_CameraInit", state, policy);
function step(stage, state, policy) {
  const source = read(`./components/stages/${stage}.tsx`);
  const names = [...source.matchAll(/const \[(\w+), \w+\] = useState/g)].map((match) => match[1]);
  let index = 0;
  let waitsFor = null;
  let tells = null;
  const bindings = {
    react: {
      useState: (initial) => {
        const name = names[index++];
        return [
          name in state ? state[name] : typeof initial === "function" ? initial() : initial,
          () => {},
        ];
      },
      useRef: (current) => ({ current }),
      useCallback: (run) => run,
      useEffect() {},
    },
    "react/jsx-runtime": {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: "Fragment",
    },
    "@/lib/theme": { useTheme: () => ({ theme: "light" }) },
    "@/lib/camera-session": { cameraSession: { preferredVideoDevice: () => null } },
    "@/lib/use-camera-devices": {
      useCameraDevices: () => ({ state: { devices: [], status: "empty" }, refresh() {} }),
    },
    "@/lib/camera-selection": {
      isSavedCameraUnavailable: () => false,
      isWantedCameraListed: () => null,
    },
    "../../readiness-action": { readinessAction },
    "../../display-check": { displayObservation, screenHint },
    "../../use-waiver-watch": {
      useWaiverWatch: (stopped, checks, _use, report) => {
        waitsFor = stopped ? checks : null;
        tells = report;
      },
    },
  };
  const output = {};
  new Function("require", "exports", compile(source))(
    (name) => bindings[name] ?? new Proxy({}, { get: (_, key) => key }),
    output
  );
  const text = JSON.stringify(output[stage]({ policy, platform: "windows", overrideActive: true }));
  return { text, waitsFor, tells };
}

test("a camera that does not work waits for staff, and says so", () => {
  const failed = { phase: "fail", error: "The camera could not be read." };
  const strict = strictContestPolicy("windows");
  const stopped = cameraStep(failed, strict);
  assert.deepEqual(stopped.waitsFor, ["camera"]);
  const missing = cameraStep({ ...failed, errorCode: "missing" }, strict);
  assert.equal(missing.tells.check, "camera");
  assert.equal(missing.tells.detail, "camera unavailable (missing)");
  assert.match(stopped.text, /ask your invigilator\. They can permit it, and you continue here/);
  assert.doesNotMatch(stopped.text, /Continue with/);

  const permitted = cameraStep(failed, contestPolicy("windows", null, [grant("camera")], SOON - 1));
  assert.equal(permitted.waitsFor, null);
  assert.match(permitted.text, /Continue with organizer approval/);
  assert.doesNotMatch(permitted.text, /ask your invigilator/);

  assert.equal(cameraStep({ phase: "checking" }, strict).waitsFor, null);
});

test("a second screen that stops the candidate is reported with what the scan said", () => {
  const strict = strictContestPolicy("windows");
  const two = { done: true, monitors: [{ name: "A" }, { name: "B" }], observation: "failure" };
  const found = step("Stage2_MonitorDetection", two, strict);
  assert.deepEqual(found.waitsFor, ["external_display"]);
  assert.deepEqual(found.tells, {
    check: "external_display",
    reason: "external_display_detected",
    detail: "2 screens detected",
  });
  const unknown = { done: true, monitors: null, scanIndeterminate: true };
  const silent = step("Stage2_MonitorDetection", unknown, strict);
  assert.deepEqual(silent.waitsFor, ["external_display"]);
  assert.equal(silent.tells.reason, "external_display_indeterminate");
  assert.equal(step("Stage2_MonitorDetection", two, strictContestPolicy("linux")).waitsFor, null);
});

test("a permitted display is not told to be unplugged, nor sent to the invigilator again", () => {
  const permitted = contestPolicy("windows", null, [grant("external_display")], SOON - 1);
  for (const state of [
    { done: true, monitors: [{ name: "A" }, { name: "B" }], observation: "failure" },
    { done: true, monitors: null, scanIndeterminate: true },
  ]) {
    const { text } = step("Stage2_MonitorDetection", state, permitted);
    assert.match(text, /Organizer override active: extra display permitted/);
    assert.match(text, /Continue with organizer approval/);
    assert.doesNotMatch(text, /please disconnect|ask your invigilator/);
  }
});

test("each step of setup that can be permitted hands the permission to the page", () => {
  for (const stage of ["Stage2_MonitorDetection", "Stage5_RestrictedApps", "Stage7_CameraInit"]) {
    const use = page.slice(page.indexOf(`<${stage}\n`));
    assert.match(use.slice(0, use.indexOf("/>")), /onOverridesChanged=\{setOverrides\}/, stage);
  }
});

test("W-5: the last look at the gate keeps a permission when the server gives no answer", async (t) => {
  let reply = () => json({ detail: "busy" }, 503);
  t.mock.method(globalThis, "fetch", async () => reply());
  const look = (known) =>
    refreshEntryValue(known, async () => ({
      status: "completed",
      value: await fetchOrganizerOverrides("https://fixture.invalid", "c1", "d", "token"),
    }));
  const known = [grant("external_display")];
  assert.equal(await look(known), known);
  assert.equal(await look(null), null, "never answered is not `nothing is permitted`");
  reply = () => json([]);
  assert.deepEqual(await look(known), [], "taken back by staff");
  reply = () => json([grant("camera")]);
  assert.deepEqual(await look(null), [grant("camera")]);
});

test("W-5: setup asks for the permissions until there is an answer", async () => {
  const from = page.indexOf("  // Fetch organizer overrides early");
  const effect = compile(
    page.slice(from, page.indexOf("  useEffect(() => {\n    if (setupAccessReady && isTest", from))
  );
  const answers = [null, null, [grant("camera")]];
  const timers = [];
  let overrides = null;
  let stop;
  const scope = {
    contestId: "c1",
    setupAccessReady: true,
    useEffect: (run) => (stop = run()),
    fetchOrganizerOverrides: async () => answers.shift(),
    API_URL: "",
    getOrCreateDeviceId: () => "d",
    participantToken: () => "token",
    setOverrides: (next) => (overrides = next(overrides)),
    jitteredDelayMs: (tries, { baseMs }) => baseMs * 2 ** tries,
    setTimeout: (run, ms) => timers.push({ run, ms }),
    clearTimeout() {},
  };
  new Function(...Object.keys(scope), effect)(...Object.values(scope));
  await flush();
  assert.equal(overrides, null);
  timers[0].run();
  await flush();
  assert.ok(timers[1].ms > timers[0].ms, "less often each time");
  timers[1].run();
  await flush();
  assert.deepEqual(overrides, [grant("camera")]);
  assert.equal(timers.length, 2, "then no more");
  stop();
});
