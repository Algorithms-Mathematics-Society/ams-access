import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { voiceNoticeText } from "../../../lib/team-voice-presentation.ts";
const ui = readFileSync(
  new URL("./components/TeamVoiceControls.tsx", import.meta.url),
  "utf8"
).replaceAll("\r\n", "\n");
const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8").replaceAll(
  "\r\n",
  "\n"
);
test("Desktop adapter retains lifecycle boundaries and mandatory overlay priority", () => {
  assert.match(
    ui.replace(/\s+/g, " "),
    /!supportsTeamDesktopWebView\( Boolean\(window\.__TAURI__\), navigator.platform, navigator.userAgent \)/
  );
  assert.match(ui, /generation === authGeneration\(\).*token === participantToken\(\)/);
  assert.match(ui, /subscribeAuthChanges\(terminate\)/);
  assert.match(ui, /addEventListener\("pagehide", terminate\)/);
  assert.match(ui, /addEventListener\("beforeunload", terminate\)/);
  assert.match(ui, /if \(!available\) \{[\s\S]*?session.current\?\.stop\(\)/);
  assert.doesNotMatch(ui, /pollVoiceTeam/);
  assert.match(ui, /voiceProjectionDecision\(\{[\s\S]*?status: projection.status/);
  assert.match(ui, /decision === "keep"\) return;/);
  assert.match(ui, /inert=\{suspended/);
  assert.match(
    client.replace(/\s+/g, " "),
    /enabled=\{ entryReady && Boolean\(sessionId\) && !isDryRun && !bellRung && !sessionEnded && contestPhase !== "ended" \}/
  );
});

test("missing WebRTC blocks connection before session creation or microphone capture", async () => {
  // Execute the actual connect body, with the closed capability branch and spies
  // for resources that must never be acquired on unsupported WebViews.
  const body = ui
    .match(/async function connect\(\) \{([\s\S]*?)\n  \}\n\n  connectCurrent/)[1]
    .replaceAll("lifecycle!", "lifecycle");
  let sessions = 0;
  let microphones = 0;
  const messages = [];
  const run = new Function(
    "suspendedRef",
    "supportsRtc",
    "linuxNative",
    "nativeProbe",
    "connectPending",
    "current",
    "lifecycleAbort",
    "open",
    "setMessage",
    "createTeamVoiceSession",
    "acquireVoiceMicrophone",
    `return (async function () { ${body} })();`
  );
  await run(
    { current: false },
    false,
    false,
    { current: null },
    { current: false },
    { current: () => true },
    { current: {} },
    { current: true },
    (message) => messages.push(message),
    () => {
      sessions += 1;
    },
    () => {
      microphones += 1;
    }
  );
  assert.equal(sessions, 0);
  assert.equal(microphones, 0);
  assert.deepEqual(messages, [
    "Team voice is unavailable in this app. Ask your organizer for a supported app build or device.",
  ]);
  assert.match(
    ui,
    /const supportsRtc = linuxNative \? nativeSupported : typeof RTCPeerConnection === "function"/
  );
  assert.match(
    ui,
    /linuxNative \? await \(nativeProbe\.current \?\? probeLinuxVoice\(\)\) : supportsRtc/
  );

  assert.match(ui, /nativeVoice: linuxNative \? createLinuxVoiceBackend : undefined/);
  assert.match(ui, /!supportsRtc\s*\? capabilityNotice/);
  assert.match(ui, /isDisabled=\{!supportsRtc \|\| busy \|\| !voiceOpen \|\| suspended\}/);
  assert.match(
    ui,
    /Ask your organizer for a supported app build or device\. You can continue with team parts/
  );
  assert.match(ui, /isDisabled=\{!supportsRtc \|\| busy \|\| !voiceOpen \|\| suspended\}/);
});

test("Windows output enumeration failure leaves connected voice usable", async () => {
  const body = ui
    .match(/async function connect\(\) \{([\s\S]*?)\n  \}\n\n  connectCurrent/)[1]
    .replaceAll("lifecycle!", "lifecycle");
  const messages = [];
  const outputs = [];
  const inputs = [];
  const active = {
    async start() {},
    stop() {},
    getSnapshot: () => ({ status: "connected", muted: true }),
    subscribe: () => () => {},
  };
  const scope = {
    suspendedRef: { current: false },
    current: { current: () => true },
    lifecycleAbort: { current: { signal: {} } },
    open: { current: true },
    connectPending: { current: false },
    linuxNative: false,
    nativeProbe: { current: null },
    supportsRtc: true,
    setMessage: (value) => messages.push(value),
    setNativeSupported() {},
    autoJoin: { current: { take() {} } },
    unsubscribeSession: { current: null },
    session: { current: null },
    createTeamVoiceSession: () => active,
    contestUid: "contest",
    resolveApiBase: () => "https://api.test",
    participantToken: () => "token",
    acquireVoiceMicrophone() {},
    cameraSession: { current: () => null },
    createLinuxVoiceBackend() {},
    readVoiceCredentials() {},
    authHeaders() {},
    setSnapshot() {},
    setOutputs: (value) => outputs.push(value),
    setInputs: (value) => inputs.push(value),
    HTMLMediaElement: { prototype: { setSinkId() {} } },
    navigator: {
      mediaDevices: {
        async enumerateDevices() {
          throw new Error("denied");
        },
      },
    },
  };
  const connect = new Function(...Object.keys(scope), `return async function() { ${body} };`)(
    ...Object.values(scope)
  );
  await connect();
  assert.equal(scope.session.current, active);
  assert.equal(active.getSnapshot().status, "connected");
  assert.deepEqual(messages, [null]);
  assert.deepEqual(outputs, [[]]);
  // A refused enumeration clears both lists, so neither control offers a device
  // that was never confirmed; the call itself stays up on the system default.
  assert.deepEqual(inputs, [[]]);
  assert.equal(scope.connectPending.current, false);
  assert.match(ui, /snapshot\?\.error === "Allow audio playback to hear your team\."/);
  assert.match(ui, /report\(\s*\(voice\) => voice\.retryPlayback\(\)/);
});

test("team paper load never gates on a team status and fails closed without a label", () => {
  const flat = client.replace(/\s+/g, " ");
  assert.doesNotMatch(flat, /desktopTeamRoom && lobbyState\.status === "team"/);
  assert.match(flat, /const teamRoom = desktopTeamRoom && lobbyState\.status !== "solo";/);
  assert.match(flat, /if \(teamRoom && !teamOwnLabel\) return;/);
  assert.match(
    flat,
    /loadContestPaper\( contestId, teamRoom \? teamWorkspaceLabels\(lobbyState\) : undefined, options \)/
  );
  assert.match(
    flat,
    /labels\.flatMap\(\(label\) => paper\.questions\.filter\(\(question\) => question\.id === label\)\)/
  );
  assert.match(ui, /Team status is reconnecting\. Your work is safe\./);
});

test("unsupported native clients probe the round before any paper fetch and block team rounds", () => {
  const flat = client.replace(/\s+/g, " ");
  // Same native gate as desktopTeamRoom, inverted: Tauri required, team WebView rejected.
  assert.match(
    flat,
    /const nativeTeamUnsupported = entryReady && !isDryRun && typeof window !== "undefined" && Boolean\(window\.__TAURI__\) && !supportsTeamDesktopWebView\(Boolean\(window\.__TAURI__\), navigator\.platform, navigator\.userAgent\);/
  );
  // A result is honoured only for the contest and auth identity that probed.
  assert.match(
    flat,
    /teamProbe && teamProbe\.contestId === contestId && teamProbe\.generation === authGeneration\(\) && teamProbe\.token === participantToken\(\) \? teamProbe\.result : null/
  );
  // The probe effect: only for unsupported native clients, stopped on auth change
  // and unmount. Its retry loop (one request in flight, 8 s abort, bounded
  // backoff on "error", identity fence) is startTeamRoundProbeLoop, covered
  // behaviourally in team-lobby.test.mjs.
  const probe = flat.match(
    /useEffect\(\(\) => \{ if \(!nativeTeamUnsupported \|\| !contestId\) return;([\s\S]*?)\}, \[nativeTeamUnsupported, contestId, teamProbeRound\]\);/
  );
  assert.ok(probe, "probe effect present and keyed on the gate and contest");
  const body = probe[1];
  assert.match(body, /const stop = startTeamRoundProbeLoop\(\{/);
  assert.match(body, /round: teamProbeRound,/);
  assert.match(
    body,
    /probe: \(signal\) => probeTeamRound\(\{ apiBase: API_URL, contestUid: contestId, headers: authHeaders\(\), signal, \}\)/
  );
  assert.match(
    body,
    /isCurrent: \(\) => generation === authGeneration\(\) && token === participantToken\(\)/
  );
  assert.match(
    body,
    /onResult: \(result\) => setTeamProbe\(\{ contestId, generation, token, result \}\)/
  );
  assert.match(body, /setTimeout: \(fn, ms\) => setTimeout\(fn, ms\)/);
  assert.match(body, /clearTimeout: \(handle\) => clearTimeout\(handle\)/);
  assert.match(body, /random: Math\.random/);
  assert.match(body, /subscribeAuthChanges\(stop\)/);
  assert.match(body, /return \(\) => \{ unsubscribe\(\); stop\(\); \};/);
  assert.doesNotMatch(body, /setInterval/);

  // The paper load: the probe gate sits after the existing early returns and
  // before the first network call of the effect.
  const start = flat.indexOf("useEffect(() => { if (!entryReady || showTeamLobby) return;");
  assert.ok(start > 0);
  const end = flat.indexOf(
    "}, [ contestId, loadAttempt, entryReady, showTeamLobby, teamOwnLabel, nativeTeamUnsupported, teamProbeResult, entryReply, ]);",
    start
  );
  assert.ok(end > start, "load effect re-runs when the probe resolves");
  const load = flat.slice(start, end);
  const gate = load.indexOf(
    'if (nativeTeamUnsupported && teamProbeResult !== "solo" && teamProbeResult !== "defer") {'
  );
  assert.ok(gate > load.indexOf("if (teamRoom && !teamOwnLabel) return;"));
  assert.ok(gate < load.indexOf("getSession("));
  assert.ok(gate < load.indexOf("loadContestPaper("));
  assert.ok(gate < load.indexOf("redirectAfterRelease("));
  // A defer pass (a 401 or another definite refusal) reaches the session read,
  // but the paper fetch itself still requires "solo": the in-flight gate sits
  // after getSession, before the fetch.
  const paperGate = load.indexOf(
    'if (nativeTeamUnsupported && teamProbeResult !== "solo") { // The session is good'
  );
  assert.ok(paperGate > load.indexOf("await getSession("));
  assert.ok(paperGate < load.indexOf("await loadWholePaper("));
  assert.match(
    load.slice(paperGate, load.indexOf("await loadWholePaper(")),
    /setTeamProbe\(null\); setTeamProbeRound\(\(n\) => n \+ 1\);[\s\S]*?setLoading\(true\); return; \}/
  );
  assert.match(
    load,
    /if \(nativeTeamUnsupported && teamProbeResult !== "solo" && teamProbeResult !== "defer"\) \{ if \(teamProbeResult === "team"\) \{ setLoadError\( "This is a team round\. Team rounds need the AMS Access app on Windows, macOS or Linux\. Contact your organizer\." \); setLoadRetryable\(false\); setLoading\(false\); \} return; \}/
  );
});

test("reconnecting line only shows with a last good board (#312)", () => {
  // Evaluate the real projectionMessage expression from the component source.
  const expr = ui.match(/const projectionMessage =([\s\S]*?);\n/)[1];
  const run = (projection, team) =>
    new Function("projection", "team", `return (${expr});`)(projection, team);
  assert.equal(
    run({ status: "error", board: { id: "t" } }, { id: "t" }),
    "Team status is reconnecting. Your work is safe."
  );
  assert.equal(run({ status: "error", board: null }, null), "Team status is unavailable.");
  assert.equal(run({ status: "ok", board: null }, null), null);
  assert.equal(run({ status: "unpublished", board: null }, null), null);
});

test("mute shortcut captures before editor, consumes repeats and respects lifecycle guards", () => {
  const source = ui.match(/function muteShortcut\(event: KeyboardEvent\) \{([\s\S]*?)\n    \}/)[1];
  const handler = new Function(
    "session",
    "suspended",
    "current",
    "compact",
    "toolbarTarget",
    "lobbyTarget",
    `return function(event) { ${source} };`
  );
  assert.match(ui, /addEventListener\("keydown", muteShortcut, true\)/);
  assert.match(ui, /removeEventListener\("keydown", muteShortcut, true\)/);
  let muted = true;
  let mutePending = false;
  let toggles = 0;
  let status = "connected";
  const session = {
    current: {
      getSnapshot: () => ({ muted, status, mutePending }),
      setMuted: (value) => {
        muted = value;
        toggles++;
      },
    },
  };
  function dispatch(
    overrides = {},
    suspended = false,
    valid = true,
    active = session,
    visible = true
  ) {
    let prevented = false,
      stopped = false,
      editorCommands = 0;
    const event = {
      ctrlKey: true,
      shiftKey: true,
      altKey: false,
      metaKey: false,
      code: "KeyM",
      repeat: false,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {
        stopped = true;
      },
      ...overrides,
    };
    handler(active, suspended, { current: () => valid }, true, visible ? {} : null, null)(event);
    // A target editor receives only events not stopped by the window capture handler.
    if (!stopped) editorCommands++;
    return { prevented, stopped, editorCommands };
  }
  assert.deepEqual(dispatch(), { prevented: true, stopped: true, editorCommands: 0 });
  assert.equal(muted, false);
  assert.equal(toggles, 1);
  assert.deepEqual(dispatch({ repeat: true }), {
    prevented: true,
    stopped: true,
    editorCommands: 0,
  });
  assert.equal(toggles, 1);
  mutePending = true;
  assert.deepEqual(dispatch(), { prevented: true, stopped: true, editorCommands: 0 });
  assert.equal(toggles, 1);
  mutePending = false;
  // Layout-aware: AZERTY types M on the Semicolon key; non-Latin layouts fall back to KeyM.
  assert.equal(dispatch({ key: "M", code: "Semicolon" }).prevented, true);
  assert.equal(dispatch({ key: "Ь", code: "KeyM" }).prevented, true);
  assert.equal(toggles, 3);
  assert.equal(dispatch({}, false, true, session, false).prevented, false);
  assert.equal(toggles, 3, "a hidden microphone cannot be toggled by the shortcut");
  status = "connecting";
  assert.equal(dispatch().prevented, true);
  assert.equal(toggles, 3, "connecting must remain muted");
  status = "reconnecting";
  dispatch();
  assert.equal(toggles, 4);
  for (const args of [
    [{ altKey: true }],
    [{ metaKey: true }],
    [{ ctrlKey: false }],
    [{ shiftKey: false }],
    [{ code: "KeyN" }],
    [{ key: "?", code: "KeyM" }],
    [{}, true],
    [{}, false, false],
    [{}, false, true, { current: null }],
  ]) {
    assert.deepEqual(dispatch(...args), { prevented: false, stopped: false, editorCommands: 1 });
  }
  assert.equal(toggles, 4);
});

test("media warning suspends voice controls and shortcut", () => {
  const controls = client.match(/<TeamVoiceControls[\s\S]*?suspended=\{([\s\S]*?)\}\s*\/>/);
  assert.ok(controls);
  assert.equal(controls[1].trim(), "panelsSuspended");
  const covered = client.match(/const roomCovered =([\s\S]*?);/)[1];
  assert.match(covered, /showMediaToggleWarning/);
  assert.match(client, /const panelsSuspended = roomCovered \|\| submitConfirm;/);
});

test("reopening the voice window updates rendered Join state without another poll", () => {
  const body = ui.match(
    /useEffect\(\(\) => \{\n    const decision = voiceProjectionDecision([\s\S]*?)\n  \}, \[projection.status, team, enabled\]\);/
  );
  assert.ok(body);
  const renderStates = [];
  const resumeStates = [];
  const run = new Function(
    "voiceProjectionDecision",
    "enabled",
    "projection",
    "team",
    "open",
    "setVoiceOpen",
    "session",
    "resumeAfterPoll",
    "setResumePending",
    "unsubscribeSession",
    "setSnapshot",
    "autoJoin",
    "current",
    "connectCurrent",
    "const decision = voiceProjectionDecision" + body[1]
  );
  const open = { current: false };
  const resume = { current: false };
  const session = { current: null };
  const unsub = { current: null };
  for (const decision of ["open", "closed", "open"]) {
    run(
      () => decision,
      true,
      { status: "team" },
      { phase: { voice_open: decision === "open" } },
      open,
      (value) => renderStates.push(value),
      session,
      resume,
      (value) => resumeStates.push(value),
      unsub,
      () => {},
      { current: { take: () => false } },
      { current: () => true },
      {
        current: () => {
          throw new Error("must not automatically rejoin after intentional leave");
        },
      }
    );
  }
  assert.deepEqual(renderStates, [true, false, true]);
  assert.deepEqual(resumeStates, [false]);
  assert.equal(open.current, true);
  assert.match(ui, /connected \|\| busy \|\| resumePending/);
});

test("joining requires explicit confirmation and yields to mandatory overlays", () => {
  assert.doesNotMatch(ui, /autoJoin/);
  assert.match(ui, /else if \(resumeAfterPoll.current\)/);
  assert.match(ui, /onRequestJoin=\{\(\) => setConfirmJoin\(true\)\}/);
  const handler = ui.match(
    /label="Confirm join voice"[\s\S]*?onClick=\{\(\) => \{([\s\S]*?)\}\}/
  )[1];
  let connects = 0;
  const updates = [];
  const run = new Function("suspendedRef", "setConfirmJoin", "connect", handler);
  run(
    { current: true },
    (value) => updates.push(value),
    () => connects++
  );
  assert.equal(connects, 0);
  assert.deepEqual(updates, []);
  run(
    { current: false },
    (value) => updates.push(value),
    () => connects++
  );
  assert.equal(connects, 1);
  assert.deepEqual(updates, [false]);
  assert.match(ui, /if \(suspended\) setConfirmJoin\(false\)/);
  assert.match(ui, /!authorized\(\) \|\| !open.current \|\| suspendedRef.current/);
});

test("lobby join confirmation owns Escape only while active and yields when suspended", () => {
  const body = ui.match(
    /useEffect\(\(\) => \{\n    if \(!confirmJoin \|\| compact \|\| suspended\) return;([\s\S]*?)\n  \}, \[confirmJoin, compact, suspended\]\);/
  )[1];
  let listener;
  let released = 0;
  const updates = [];
  const suspendedRef = { current: false };
  const run = new Function(
    "acquireOrdinaryEscape",
    "window",
    "suspendedRef",
    "setConfirmJoin",
    body.replace(": KeyboardEvent", "")
  );
  const cleanup = run(
    () => () => released++,
    {
      addEventListener(_name, callback) {
        listener = callback;
      },
      removeEventListener() {
        listener = null;
      },
    },
    suspendedRef,
    (value) => updates.push(value)
  );
  let prevented = 0;
  const event = {
    key: "Escape",
    preventDefault() {
      prevented++;
    },
  };
  suspendedRef.current = true;
  listener(event);
  assert.deepEqual(updates, []);
  suspendedRef.current = false;
  listener(event);
  assert.deepEqual(updates, [false]);
  assert.equal(prevented, 1);
  cleanup();
  assert.equal(listener, null);
  assert.equal(released, 1);
});

test("Linux Join re-probes after a failed probe and explains the device problem", async () => {
  const body = ui
    .match(/async function connect\(\) \{([\s\S]*?)\n  \}\n\n  connectCurrent/)[1]
    .replaceAll("lifecycle!", "lifecycle");
  const messages = [];
  let probes = 0;
  const run = new Function(
    "suspendedRef",
    "supportsRtc",
    "linuxNative",
    "nativeProbe",
    "connectPending",
    "current",
    "lifecycleAbort",
    "open",
    "setMessage",
    "probeLinuxVoice",
    "voiceErrorAdvice",
    `return (async function () { ${body} })();`
  );
  await run(
    { current: false },
    true,
    true,
    { current: null },
    { current: false },
    { current: () => true },
    { current: {} },
    { current: true },
    (message) => messages.push(message),
    async () => {
      probes += 1;
      return "No microphone was found.";
    },
    (error) => `advice: ${error}`
  );
  assert.equal(probes, 1);
  assert.deepEqual(messages, ["advice: No microphone was found."]);
  // Only a successful check enables Join; failures expose the explicit retry.
  assert.match(
    ui,
    /if \(available !== true && nativeProbe\.current === probe\) nativeProbe\.current = null;/
  );
  assert.match(ui, /setNativeSupported\(available === true\)/);
  assert.match(
    ui,
    /\(!linuxNative \|\| snapshot\?\.inputLevel != null\) && \(\s*<Text aria-label="Microphone input level">/
  );
  assert.match(ui, /\{!linuxNative && snapshot\?\.inputLevel == null && \(/);
});

test("a device action that settles after Leave or a rejoin cannot rewrite the notice", async () => {
  const body = ui.match(/\n  function report\(([\s\S]*?)\n  \}\n/);
  assert.ok(body, "TeamVoiceControls reports device actions through report()");
  const source = body[0]
    .replace(/action: [^,]+,\n/, "action,\n")
    .replace(/failure: [^\n]+\n/, "failure\n")
    .replace("(error: unknown)", "(error)");
  const messages = [];
  const session = { current: null };
  const report = new Function("session", "setMessage", `${source}; return report;`)(
    session,
    (message) => messages.push(message)
  );
  const settle = () => new Promise((resolve) => setTimeout(resolve));
  const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    return { promise, resolve, reject };
  };

  // No session: nothing runs and nothing is reported.
  let ran = 0;
  report(
    () => (ran++, Promise.resolve()),
    () => "failed"
  );
  assert.equal(ran, 0);

  // The live session: success clears the complaint, failure states it.
  const first = {};
  session.current = first;
  report(
    (voice) => (assert.equal(voice, first), Promise.resolve()),
    () => "failed"
  );
  report(
    () => Promise.reject(new Error("no such device")),
    (error) => `failed: ${error.message}`
  );
  await settle();
  assert.deepEqual(messages, [null, "failed: no such device"]);

  // Leave while a switch is pending: "You left team voice" must survive both outcomes.
  messages.length = 0;
  const success = deferred();
  const failure = deferred();
  report(
    () => success.promise,
    () => "failed"
  );
  report(
    () => failure.promise,
    () => "failed"
  );
  session.current = null;
  success.resolve();
  failure.reject(new Error("late"));
  await settle();
  assert.deepEqual(messages, []);

  // A rejoin is a new session: the old session's result is not about it.
  const stale = deferred();
  session.current = first;
  report(
    () => stale.promise,
    () => "failed"
  );
  session.current = {};
  stale.reject(new Error("late"));
  await settle();
  assert.deepEqual(messages, []);

  // Every device action goes through it; none reports on its own.
  assert.doesNotMatch(ui, /\.then\(\(\) => setMessage\(null\)\)/);
  for (const action of ["retryPlayback()", "setInputDevice(", "setOutputDevice("])
    assert.ok(ui.includes(`(voice) => voice.${action}`), action);
});

test("the actual acquisition adapter requests the selected device and preserves shared proctor audio", async () => {
  const { acquireVoiceMicrophone } = await import("../../../lib/team-voice-api.ts");
  const expression = ui.match(/acquireMicrophone: ([\s\S]*?),\n      nativeVoice:/)[1];
  const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const streamBefore = globalThis.MediaStream;
  let stopped = 0,
    cloned = 0;
  const shared = {
    getAudioTracks: () => [
      {
        readyState: "live",
        stop: () => stopped++,
        clone: () => {
          cloned++;
          return { stop() {} };
        },
      },
    ],
  };
  const requests = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      platform: "Win32",
      mediaDevices: {
        getUserMedia: async (constraints) => {
          requests.push(constraints);
          return "selected";
        },
      },
    },
  });
  globalThis.MediaStream = class {
    constructor(tracks) {
      this.tracks = tracks;
    }
  };
  try {
    const acquire = new Function(
      "linuxNative",
      "acquireVoiceMicrophone",
      "cameraSession",
      `return (${expression});`
    )(false, acquireVoiceMicrophone, { current: () => shared });
    assert.equal(await acquire("usb-input-2"), "selected");
    assert.deepEqual(requests[0].audio.deviceId, { exact: "usb-input-2" });
    assert.equal(requests[0].video, false);
    assert.equal(cloned, 0);
    const ownedDefault = await acquire(undefined);
    ownedDefault.tracks[0].stop();
    assert.equal(cloned, 1);
    assert.equal(stopped, 0);
  } finally {
    if (navigatorBefore) Object.defineProperty(globalThis, "navigator", navigatorBefore);
    else delete globalThis.navigator;
    globalThis.MediaStream = streamBefore;
  }
});

/** Renders the voice check effects like React does: an effect re-runs only
 *  when a value in its dependency list changed, so a missing dependency fails. */
function probeEffectHarness({ initialToken = "first" } = {}) {
  const body = ui.match(/useEffect\(\(\) => \{\n    if \(!linuxNative[^]*?\n  \}, \[[^]*?\]\);/)[0];
  // Runs after the check effect: a check deferred by an overlay starts when it closes.
  const resume =
    ui.match(
      /useEffect\(\(\) => \{\n    if \(suspended \|\| !voiceCheckDeferred[^]*?\n  \}, \[suspended\]\);/
    )?.[0] ?? "";
  const pending = [],
    states = [];
  let generation = 1,
    token = initialToken,
    authRevision = 0,
    suspended = false,
    slots = [],
    slot = 0;
  const authListeners = new Set();
  const scope = {
    useEffect: (effect, deps) => {
      const index = slot++;
      const previous = slots[index];
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return;
      previous?.cleanup?.();
      slots[index] = { deps, cleanup: effect() };
    },
    linuxNative: true,
    enabled: true,
    contestUid: "contest",
    window: { __TAURI__: {} },
    authGeneration: () => generation,
    participantToken: () => token,
    nativeProbe: { current: null },
    retryVoiceCheck: { current: () => {} },
    suspendedRef: { current: false },
    voiceCheckRevision: { current: 0 },
    voiceCheckDeferred: { current: false },
    setNativeSupported: (value) => states.push(["supported", value]),
    setNativeCheck: (value) => states.push(["check", value]),
    probeLinuxVoice: () => new Promise((resolve) => pending.push(resolve)),
    subscribeAuthChanges: (listener) => {
      authListeners.add(listener);
      return () => authListeners.delete(listener);
    },
    setAuthRevision: (update) => {
      authRevision = typeof update === "function" ? update(authRevision) : update;
      render();
    },
  };
  function render() {
    slot = 0;
    const values = { ...scope, authRevision, suspended };
    new Function(...Object.keys(values), body + resume)(...Object.values(values));
  }
  const cleanupAll = () => {
    for (const entry of slots) entry?.cleanup?.();
    slots = [];
  };
  render();
  return {
    scope,
    pending,
    states,
    authListeners,
    render,
    cleanup: cleanupAll,
    setSuspended: (value) => {
      suspended = value;
      scope.suspendedRef.current = value;
      render();
    },
    signIn: () => {
      generation++;
      token = "signed-in";
      for (const listener of [...authListeners]) listener();
    },
    remount: () => {
      cleanupAll();
      render();
    },
    invalidate: () => {
      generation++;
      token = "second";
    },
    flush: async () => {
      for (let i = 0; i < 8; i++) await Promise.resolve();
    },
  };
}
test("Linux probe failure can be retried once at a time without joining or remounting", async () => {
  const h = probeEffectHarness();
  h.pending[0]("Audio service is unavailable.");
  await h.flush();
  assert.deepEqual(h.states.at(-1), ["check", "Audio service is unavailable."]);
  h.scope.retryVoiceCheck.current();
  h.scope.retryVoiceCheck.current();
  assert.equal(h.pending.length, 2);
  h.pending[1](true);
  await h.flush();
  assert.ok(h.states.some(([kind, value]) => kind === "supported" && value === true));
  assert.deepEqual(h.states.at(-1), ["check", null]);
  h.cleanup();
});
for (const invalidate of ["unmount", "auth", "suspend"])
  test(`Linux probe ignores ${invalidate} lifecycle`, async () => {
    const h = probeEffectHarness();
    if (invalidate === "unmount") h.cleanup();
    else if (invalidate === "auth") h.invalidate();
    else h.scope.suspendedRef.current = true;
    const count = h.states.length;
    h.scope.retryVoiceCheck.current();
    assert.equal(h.pending.length, 1);
    h.pending[0](true);
    await h.flush();
    if (invalidate !== "suspend") assert.equal(h.states.length, count);
    h.cleanup();
  });
test("Linux unsupported remains distinct from retryable failure", async () => {
  const h = probeEffectHarness();
  h.pending[0](false);
  await h.flush();
  assert.deepEqual(h.states.at(-1), ["check", false]);
  h.cleanup();
});

test("changing contest while a capability check is pending reuses one native request", async () => {
  const h = probeEffectHarness();
  h.remount();
  assert.equal(h.pending.length, 1);
  h.pending[0](true);
  await h.flush();
  assert.equal(
    h.states.filter(([kind, value]) => kind === "supported" && value === true).length,
    1
  );
  h.cleanup();
});

test("system audio routing guidance renders for Linux only without adding an action", async () => {
  const ts = await import("typescript");
  const expression = ui.match(
    /\{(linuxNative && \(\s*<Text>\s*Linux voice uses[^]*?<\/Text>\s*\))\}/
  )?.[1];
  assert.ok(
    expression,
    "Linux routing guidance must exist in the shared lobby and in-call controls"
  );
  const javascript = ts.transpileModule(`const render = () => (${expression});`, {
    compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const render = (linuxNative) =>
    new Function("linuxNative", "Text", "React", `${javascript}; return render();`)(
      linuxNative,
      "Text",
      { createElement: (type, props, ...children) => ({ type, props, children }) }
    );
  assert.equal(render(false), false);
  const node = render(true);
  assert.equal(node.type, "Text");
  assert.equal(node.props, null);
  assert.match(node.children.join(""), /system microphone and speakers/);
  assert.match(node.children.join(""), /In-app device selection is unavailable/);
  assert.doesNotMatch(node.children.join(""), /leave|exit|open settings/i);
});

test("the voice microphone picker offers only System default where named input is gated", () => {
  const expression = ui.match(/label="Microphone"[^]*?options=\{(\[[^]*?\])\}\n\s*onChange/)?.[1];
  assert.ok(expression, "Microphone selector options must exist");
  const inputs = [
    { deviceId: "default", label: "Default" },
    { deviceId: "built-in", label: "Built-in" },
    { deviceId: "usb-headset", label: "USB headset" },
  ];
  const options = (named) =>
    new Function("inputs", "namedVoiceInputSupported", `return (${expression});`)(
      inputs,
      () => named
    ).map((option) => option.value);
  assert.deepEqual(options(false), ["default"]);
  assert.deepEqual(options(true), ["default", "built-in", "usb-headset"]);
});

test("a Linux voice check status is shown once, in the announced header status", () => {
  const header = ui.match(/<Text role="status" aria-live="polite">\s*\{([^]*?)\}\s*<\/Text>/)?.[1];
  const footer = ui.match(/const footerNotice =([^]*?);\n/)?.[1];
  assert.ok(header, "header status must stay a polite live region");
  assert.ok(footer, "footer notice must be computed once");
  assert.match(ui, /\{footerNotice && <Text role="status">\{footerNotice\}<\/Text>\}/);
  const run = (expression, scope) =>
    new Function(...Object.keys(scope), `return (${expression});`)(...Object.values(scope));
  const base = {
    linuxNative: true,
    supportsRtc: false,
    snapshot: null,
    team: { phase: { voice_open: true } },
    message: null,
    messageState: { text: null, seen: null },
    projectionMessage: null,
    voiceStatusText: (status) => status,
    voiceErrorAdvice: (error) => (error ? `advice: ${error}` : null),
    voiceNoticeText,
  };
  for (const check of [
    "Voice check could not finish. Try again.",
    "Checking voice…",
    "No microphone was found.",
  ]) {
    const scope = { ...base, nativeCheck: check, capabilityNotice: check };
    assert.equal(run(header, scope), check);
    assert.equal(run(footer, scope), null, check);
  }
  const unsupported = {
    ...base,
    nativeCheck: false,
    capabilityNotice: "Voice unavailable in this app",
  };
  assert.match(run(footer, unsupported), /Ask your organizer/);
  const windows = { ...base, linuxNative: false, nativeCheck: false, capabilityNotice: "x" };
  assert.match(run(footer, windows), /Ask your organizer/);
  const supported = {
    ...base,
    supportsRtc: true,
    nativeCheck: null,
    message: "You left team voice.",
    messageState: { text: "You left team voice.", seen: null },
  };
  assert.equal(run(footer, supported), "You left team voice.");
  assert.equal(
    run(footer, { ...supported, message: null, messageState: { text: null, seen: null } }),
    null
  );
  // The newest relevant line wins: an engine error that appeared after the
  // action message replaces it; the one already showing when it was set does not.
  const output = "Audio output did not respond. Playback is paused; choose Retry audio output.";
  assert.equal(run(footer, { ...supported, snapshot: { error: output } }), output);
  assert.equal(
    run(footer, {
      ...supported,
      snapshot: { error: output },
      messageState: { text: "You left team voice.", seen: output },
    }),
    "You left team voice."
  );
});

test("a Linux voice check that started without a token runs when the token arrives", async () => {
  const h = probeEffectHarness({ initialToken: null });
  assert.equal(h.pending.length, 0);
  h.signIn();
  assert.equal(h.pending.length, 1, "the arriving token re-runs the check");
  h.pending[0](true);
  await h.flush();
  assert.deepEqual(h.states.at(-1), ["check", null]);
  assert.ok(h.states.some(([kind, value]) => kind === "supported" && value === true));
  h.cleanup();
  assert.equal(h.authListeners.size, 0, "unmount stops listening for auth changes");
});

test("an auth change mid-check cannot strand the check on Checking voice", async () => {
  const h = probeEffectHarness();
  h.signIn();
  // The in-flight native request is reused, not doubled.
  assert.equal(h.pending.length, 1);
  h.pending[0]("Voice check could not finish. Try again.");
  await h.flush();
  assert.deepEqual(h.states.at(-1), ["check", "Voice check could not finish. Try again."]);
  h.cleanup();
});

test("a voice check retry is refused while voice is suspended, in the handler too", async () => {
  const h = probeEffectHarness();
  h.pending[0]("Voice check could not finish. Try again.");
  await h.flush();
  const settled = h.states.length;
  h.scope.suspendedRef.current = true;
  h.scope.retryVoiceCheck.current();
  assert.equal(h.pending.length, 1, "no probe while suspended");
  assert.equal(h.states.length, settled, "the failed state stays put");
  h.scope.suspendedRef.current = false;
  h.scope.retryVoiceCheck.current();
  assert.equal(h.pending.length, 2, "retry works again once resumed");
  h.cleanup();

  const handler = ui.match(
    /label="Retry voice check"[^]*?onClick=\{(\(\) => [^]*?)\}\n\s*\/>/
  )?.[1];
  assert.ok(handler, "Retry voice check needs an onClick handler");
  let retries = 0;
  const suspendedRef = { current: true };
  const click = new Function("suspendedRef", "retryVoiceCheck", `return (${handler});`)(
    suspendedRef,
    { current: () => retries++ }
  );
  click();
  assert.equal(retries, 0, "the button handler refuses while suspended");
  suspendedRef.current = false;
  click();
  assert.equal(retries, 1);
});

test("the voice check effect re-runs for a sign-in change and for nothing else", async () => {
  const h = probeEffectHarness();
  h.pending[0]("Voice check could not finish. Try again.");
  await h.flush();
  const settled = h.states.length;
  // A render with the same dependencies leaves the check alone.
  h.render();
  assert.equal(h.pending.length, 1);
  assert.equal(h.states.length, settled);
  // A sign-in change is in the dependency list, so it checks again.
  h.signIn();
  assert.equal(h.pending.length, 2, "a sign-in change did not re-run the voice check");
  h.cleanup();
});

test("a sign-in change during an overlay checks voice only once the overlay closes", async () => {
  const h = probeEffectHarness();
  h.pending[0]("Voice check could not finish. Try again.");
  await h.flush();
  const settled = h.states.length;
  h.setSuspended(true);
  h.signIn();
  assert.equal(h.pending.length, 1, "a sign-in change started a probe while suspended");
  assert.equal(h.states.length, settled, "the status changed while suspended");
  h.setSuspended(false);
  assert.equal(h.pending.length, 2, "the deferred check did not run once resumed");
  assert.deepEqual(h.states.at(-1), ["check", "Checking voice…"]);
  h.pending[1](true);
  await h.flush();
  assert.deepEqual(h.states.at(-1), ["check", null]);
  // Closing the overlay again does not check again.
  h.setSuspended(true);
  h.setSuspended(false);
  assert.equal(h.pending.length, 2);
  h.cleanup();
});
