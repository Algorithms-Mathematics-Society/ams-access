import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { fetchOrganizerOverrides, strictContestPolicy } from "@ams/api-client";
import { contestPolicy } from "./effective-policy.ts";
import { refreshEntryValue } from "./entry-attempt.ts";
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

/** The real hook and the real request, over a server that `answer` plays. */
function watch(t, { stopped = true, checks = ["camera"], answer }) {
  const server = { answer, asked: 0 };
  t.mock.method(globalThis, "fetch", async () => {
    server.asked++;
    return server.answer();
  });
  let tick = null;
  let stop;
  const got = [];
  const output = {};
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
        react: { useRef: (current) => ({ current }), useEffect: (run) => (stop = run()) },
        "@ams/api-client": { fetchOrganizerOverrides },
        "@/lib/candidate-auth": { participantToken: () => "token" },
        "./support": { API_URL: "https://fixture.invalid", getOrCreateDeviceId: () => "d" },
      })[name],
    output,
    { location: { search: "?contestId=c1" } },
    (callback) => (tick = callback),
    () => (tick = null)
  );
  output.useWaiverWatch(stopped, checks, (grants) => got.push(grants.map((g) => g.check_kind)));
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

/** The real camera step with its state given, and what it waits for. */
function cameraStep(state, policy) {
  const source = read("./components/stages/Stage7_CameraInit.tsx");
  const names = [...source.matchAll(/const \[(\w+), \w+\] = useState/g)].map((match) => match[1]);
  let index = 0;
  let waitsFor = null;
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
    "@/lib/camera-selection": { isSavedCameraUnavailable: () => false },
    "../../readiness-action": { readinessAction },
    "../../use-waiver-watch": {
      useWaiverWatch: (stopped, checks) => (waitsFor = stopped ? checks : null),
    },
  };
  const output = {};
  new Function("require", "exports", compile(source))(
    (name) => bindings[name] ?? new Proxy({}, { get: (_, key) => key }),
    output
  );
  const text = JSON.stringify(
    output.Stage7_CameraInit({ policy, platform: "windows", overrideActive: true })
  );
  return { text, waitsFor };
}

test("a camera that does not work waits for staff, and says so", () => {
  const failed = { phase: "fail", error: "The camera could not be read." };
  const strict = strictContestPolicy("windows");
  const stopped = cameraStep(failed, strict);
  assert.deepEqual(stopped.waitsFor, ["camera"]);
  assert.match(stopped.text, /ask your invigilator\. They can permit it, and you continue here/);
  assert.doesNotMatch(stopped.text, /Continue with/);

  const permitted = cameraStep(failed, contestPolicy("windows", null, [grant("camera")], SOON - 1));
  assert.equal(permitted.waitsFor, null);
  assert.match(permitted.text, /Continue with organizer approval/);
  assert.doesNotMatch(permitted.text, /ask your invigilator/);

  assert.equal(cameraStep({ phase: "checking" }, strict).waitsFor, null);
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
