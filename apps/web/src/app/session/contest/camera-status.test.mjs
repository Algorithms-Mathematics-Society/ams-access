import { roomSource } from "./room-source.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { footerCameraStatus } from "./camera-status.ts";

test("turning the camera off overrides a previously healthy preview", () => {
  assert.equal(footerCameraStatus(true, true, null), "on");
  assert.equal(footerCameraStatus(false, true, null), "off");
  assert.equal(footerCameraStatus(true, true, null), "on");
});

test("a disabled camera never shows on or starting", () => {
  for (const healthy of [true, false]) {
    for (const error of [null, "Camera disconnected"]) {
      assert.equal(footerCameraStatus(false, healthy, error), "off");
    }
  }
});

test("an enabled camera reports health, startup and errors", () => {
  assert.equal(footerCameraStatus(true, false, null), "starting");
  assert.equal(footerCameraStatus(true, true, null), "on");
  assert.equal(footerCameraStatus(true, true, "Camera disconnected"), "off");
  assert.equal(footerCameraStatus(true, false, "Camera permission denied"), "off");
});

test("a camera that staff permitted to be missing is neither off nor starting", () => {
  for (const enabled of [true, false])
    for (const error of [null, "No camera was found"])
      assert.equal(footerCameraStatus(enabled, false, error, true), "permitted");
});

test("the permission shows only where the camera does not work, and never while it opens", () => {
  const start = clientSource.indexOf("  const withoutCamera = ");
  const without = new Function(
    "cameraWaived",
    "cameraHealthy",
    "cameraEnabled",
    "cameraError",
    "cameraFailed",
    `${clientSource.slice(start, clientSource.indexOf("const cameraWatched", start))}; return cameraNotNeeded;`
  );
  assert.equal(without(true, false, true, "No camera was found", true), true);
  assert.equal(without(true, false, true, null, true), true);
  assert.equal(without(true, false, false, null, false), true);
  assert.equal(without(true, false, true, null, false), false, "it still opens");
  assert.equal(without(true, true, true, null, false), false);
  assert.equal(without(false, false, true, "No camera was found", true), false, "no permission");
});

test("a camera that need not be there does not ask for action, a program still does", () => {
  const [, given] = clientSource.match(/<FooterTrustStrip\s+proctoringOk=\{([^}]+)\}/);
  const ok = new Function("proctoringOk", "cameraNotNeeded", "blockedApps", `return ${given};`);
  assert.equal(ok(false, true, []), true);
  assert.equal(ok(false, true, ["AnyDesk"]), false);
  assert.equal(ok(false, false, []), false);
  assert.equal(ok(true, false, []), true);
});

test("tile and footer say it in the same neutral words", () => {
  const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
  assert.match(
    read("./components/CameraTile.tsx"),
    /!cameraEnabled \|\| cameraNotNeeded\s*\? "neutral"/
  );
  const footer = read("./components/FooterTrustStrip.tsx");
  assert.match(footer, /cameraStatus === "permitted"\s*\? WITHOUT_CAMERA_LABEL/);
  assert.match(clientSource, /cameraNotNeeded\s*\? WITHOUT_CAMERA_LABEL/);
});

// Execute the real media handlers with React updates intentionally uncommitted.
import { readFileSync } from "node:fs";
import ts from "typescript";
import vm from "node:vm";
const clientSource = roomSource();
function mediaHarness(userAgent = "Mac") {
  const start = clientSource.indexOf("  function applyMediaToggle(");
  const end = clientSource.indexOf("\n  useEffect(() => {", start);
  const audio = { enabled: false, readyState: "live" };
  const video = { enabled: true };
  const logs = [];
  const audioTracks = [audio];
  const notices = [];
  const reopens = [];
  const context = {
    micOpeningRef: { current: false },
    micResumeRef: { current: false },
    setMicUnavailable: (value) => notices.push(value),
    cameraSession: {
      reopenAudio() {
        let resolve;
        const promise = new Promise((done) => (resolve = done));
        reopens.push(resolve);
        return promise;
      },
    },
    cameraEnabledRef: { current: true },
    micEnabledRef: { current: false },
    pendingMediaToggleRef: { current: null },
    hasToggledMediaRef: { current: false },
    cameraStreamRef: {
      current: {
        getVideoTracks: () => [video],
        getAudioTracks: () => [...audioTracks],
        addTrack: (track) => audioTracks.push(track),
        removeTrack: (track) => audioTracks.splice(audioTracks.indexOf(track), 1),
      },
    },
    navigator: { userAgent },
    setCameraEnabled() {},
    switchCamera: (stream, on) => stream.getVideoTracks().forEach((t) => (t.enabled = on)),
    setMicEnabled() {},
    setPresenceStatus() {},
    setShowMediaToggleWarning() {},
    useCallback: (fn) => fn,
    useRef: (current) => ({ current }),
    useEffect() {},
    logMediaToggle: (...args) => logs.push(args),
  };
  vm.runInNewContext(
    ts.transpileModule(clientSource.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText +
      ";globalThis.cancel = cancelMediaToggle; globalThis.sync = syncMicTrack; globalThis.settleRef = settleMicRequestRef",
    context
  );
  return { context, logs, audio, video, audioTracks, notices, reopens };
}
test("same-target microphone burst produces one track transition and audit", () => {
  const h = mediaHarness();
  for (let n = 0; n < 100; n++) h.context.handleToggleMedia("mic", true);
  assert.equal(h.audio.enabled, true);
  assert.equal(h.logs.length, 1);
  h.context.handleToggleMedia("mic", false);
  for (let n = 0; n < 100; n++) h.context.confirmMediaToggle();
  assert.equal(h.audio.enabled, false);
  assert.equal(h.logs.length, 2);
  // A fresh deliberate activation is not blocked by a time-based cooldown.
  h.context.handleToggleMedia("mic", true);
  h.context.handleToggleMedia("mic", false);
  assert.equal(h.audio.enabled, false);
  assert.equal(h.logs.length, 4);
});
test("pending confirmation cannot be overwritten and cancel cannot later apply it", () => {
  const h = mediaHarness();
  h.context.handleToggleMedia("camera", false);
  h.context.handleToggleMedia("mic", true);
  h.context.cancel();
  h.context.confirmMediaToggle();
  assert.equal(h.video.enabled, true);
  assert.equal(h.audio.enabled, false);
  assert.equal(h.logs.length, 0);
  h.context.handleToggleMedia("camera", false);
  h.context.confirmMediaToggle();
  h.context.confirmMediaToggle();
  assert.equal(h.video.enabled, false);
  assert.equal(h.logs.length, 1);
});
const settleMedia = () => new Promise((resolve) => setTimeout(resolve, 0));
test("an unavailable microphone is never claimed or audited as on, on any platform", async () => {
  for (const userAgent of ["Mac", "X11; Linux x86_64", "Windows NT 10.0"]) {
    const h = mediaHarness(userAgent);
    h.context.handleToggleMedia("mic", false);
    assert.equal(
      h.context.pendingMediaToggleRef.current,
      null,
      "no warning for an unchanged device"
    );
    h.audio.readyState = "ended";
    h.context.handleToggleMedia("mic", true);
    assert.equal(h.context.micEnabledRef.current, false, userAgent);
    assert.equal(h.audio.enabled, false, userAgent);
    assert.equal(h.reopens.length, 1, "it asks for a working microphone instead");
    h.reopens[0](null);
    await settleMedia();
    assert.equal(h.context.micEnabledRef.current, false, userAgent);
    assert.equal(h.logs.length, 0, userAgent);
    assert.equal(h.notices.at(-1), true, "the candidate is told it is unavailable");
    // Told to try again: the retry is a fresh request, not a dead control.
    h.context.handleToggleMedia("mic", true);
    assert.equal(h.reopens.length, 2);
  }
});
test("enabling reacquires a lost microphone and reports on only once it is live", async () => {
  const h = mediaHarness("X11; Linux x86_64");
  h.audio.readyState = "ended";
  for (let n = 0; n < 20; n++) h.context.handleToggleMedia("mic", true);
  assert.equal(h.reopens.length, 1, "a burst shares one request");
  assert.equal(h.logs.length, 0, "nothing is audited while it is not on");
  const replacement = { enabled: false, readyState: "live" };
  h.reopens[0](replacement);
  await settleMedia();
  assert.equal(h.context.micEnabledRef.current, true);
  assert.equal(replacement.enabled, true);
  assert.deepEqual(h.audioTracks, [replacement], "the ended track leaves the stream");
  assert.deepEqual(h.logs, [["mic", true]]);
  assert.equal(h.notices.at(-1), false);
});
test("a stream with no microphone at all goes through the same request", async () => {
  const h = mediaHarness("Windows NT 10.0");
  h.audioTracks.length = 0;
  h.context.handleToggleMedia("mic", true);
  assert.equal(h.context.micEnabledRef.current, false);
  h.context.cameraStreamRef.current = null;
  h.reopens[0]({ enabled: false, readyState: "live" });
  await settleMedia();
  assert.equal(h.context.micEnabledRef.current, false, "no bound stream, no claim");
  assert.equal(h.logs.length, 0);
});
test("losing the microphone while on turns it off with an audit entry and restores it on reconnect", () => {
  const h = mediaHarness("X11; Linux x86_64");
  h.context.handleToggleMedia("mic", true);
  h.audio.readyState = "ended";
  h.context.sync(null);
  assert.equal(h.context.micEnabledRef.current, false, "never on without a live track");
  assert.equal(h.logs.length, 2);
  assert.deepEqual(h.logs[1].slice(0, 2), ["mic", false]);
  assert.match(h.logs[1][2], /disconnected/, "the audit entry does not blame the contestant");
  assert.equal(h.notices.at(-1), true);
  const replacement = { enabled: false, readyState: "live" };
  h.context.sync(replacement);
  assert.equal(h.context.micEnabledRef.current, true);
  assert.equal(replacement.enabled, true);
  assert.deepEqual(h.audioTracks, [replacement]);
  assert.deepEqual(h.logs[2].slice(0, 2), ["mic", true]);
  assert.match(h.logs[2][2], /reconnected/);
  assert.equal(h.notices.at(-1), false);
  // The restore is spent: a later replacement cannot switch on a muted microphone.
  h.context.handleToggleMedia("mic", false);
  h.context.confirmMediaToggle();
  const third = { enabled: true, readyState: "live" };
  replacement.readyState = "ended";
  h.context.sync(null);
  h.context.sync(third);
  assert.equal(third.enabled, false);
  assert.equal(h.context.micEnabledRef.current, false);
  assert.equal(h.logs.length, 4);
});
test("a retry that fails while the device is still gone keeps the restore armed", async () => {
  const h = mediaHarness("X11; Linux x86_64");
  h.context.handleToggleMedia("mic", true);
  h.audio.readyState = "ended";
  h.context.sync(null);
  // In the lost state the control reads off, so a click can only mean "try again".
  h.context.handleToggleMedia("mic", true);
  h.reopens[0](null);
  await settleMedia();
  assert.equal(h.context.micEnabledRef.current, false);
  assert.equal(h.notices.at(-1), true, "still unavailable");
  assert.equal(h.logs.length, 2, "a failed retry is not a transition");
  const replacement = { enabled: false, readyState: "live" };
  h.context.sync(replacement);
  assert.equal(h.context.micEnabledRef.current, true, "it was on when it was lost");
  assert.equal(replacement.enabled, true);
  assert.equal(h.logs.length, 3);
  assert.match(h.logs[2][2], /reconnected/);
  assert.equal(h.notices.at(-1), false);
});
test("a retry that succeeds in the lost state audits the return exactly once", async () => {
  const h = mediaHarness("Windows NT 10.0");
  h.context.handleToggleMedia("mic", true);
  h.audio.readyState = "ended";
  h.context.sync(null);
  h.context.handleToggleMedia("mic", true);
  const replacement = { enabled: false, readyState: "live" };
  // The session announces the adopted track before the request resolves.
  h.context.sync(replacement);
  h.reopens[0](replacement);
  await settleMedia();
  assert.equal(h.context.micEnabledRef.current, true);
  assert.deepEqual(
    h.logs.map(([, enabled]) => enabled),
    [true, false, true]
  );
});
test("a turn-off confirmed after the device was lost cancels the restore", () => {
  const h = mediaHarness("Mac");
  h.context.handleToggleMedia("mic", true);
  h.context.handleToggleMedia("mic", false);
  assert.ok(h.context.pendingMediaToggleRef.current, "the first turn-off asks for confirmation");
  h.audio.readyState = "ended";
  h.context.sync(null);
  h.context.confirmMediaToggle();
  assert.equal(h.logs.length, 2, "already off: the deliberate choice adds no second entry");
  const replacement = { enabled: true, readyState: "live" };
  h.context.sync(replacement);
  assert.equal(h.context.micEnabledRef.current, false, "the contestant chose off");
  assert.equal(replacement.enabled, false);
  assert.equal(h.logs.length, 2);
  assert.equal(h.notices.at(-1), false, "the microphone is back, and off");
});
test("a microphone request settles through the latest render, not the one that was clicked", async () => {
  const h = mediaHarness("X11; Linux x86_64");
  h.audio.readyState = "ended";
  h.context.handleToggleMedia("mic", true);
  // A later render replaces the handler (new session id, new audit closure).
  const settled = [];
  h.context.settleRef.current = (track) => settled.push(track);
  const replacement = { enabled: false, readyState: "live" };
  h.reopens[0](replacement);
  await settleMedia();
  assert.deepEqual(settled, [replacement]);
  assert.equal(h.logs.length, 0, "the click-time closure audits nothing");
});
test("a microphone that returns while no stream is bound is restored when the stream binds", () => {
  const h = mediaHarness("X11; Linux x86_64");
  h.context.handleToggleMedia("mic", true);
  h.audio.readyState = "ended";
  h.context.sync(null);
  const bound = h.context.cameraStreamRef.current;
  h.context.cameraStreamRef.current = null;
  const replacement = { enabled: false, readyState: "live" };
  h.context.sync(replacement);
  assert.equal(h.context.micEnabledRef.current, false, "nothing to attach it to yet");
  assert.equal(h.notices.at(-1), true);
  assert.equal(h.logs.length, 2);
  // What the camera effect does once it has a stream again.
  h.context.cameraStreamRef.current = bound;
  h.context.sync(replacement);
  h.context.sync(replacement);
  assert.equal(h.context.micEnabledRef.current, true);
  assert.equal(replacement.enabled, true);
  assert.equal(h.notices.at(-1), false);
  assert.equal(h.logs.length, 3, "one entry for the one transition");
});
test("a flapping microphone audits each real transition once, however noisy the events", () => {
  const h = mediaHarness("X11; Linux x86_64");
  h.context.handleToggleMedia("mic", true);
  let current = h.audio;
  for (let flap = 0; flap < 6; flap++) {
    current.readyState = "ended";
    // The session may repeat itself; a repeat is not a transition.
    for (let n = 0; n < 3; n++) h.context.sync(null);
    current = { enabled: false, readyState: "live" };
    for (let n = 0; n < 3; n++) h.context.sync(current);
  }
  assert.deepEqual(
    h.logs.map(([, enabled]) => enabled),
    [true, ...Array.from({ length: 6 }, () => [false, true]).flat()],
    "nothing dropped, nothing doubled"
  );
  assert.equal(h.context.micEnabledRef.current, true);
  assert.deepEqual(h.audioTracks, [current], "ended tracks do not pile up in the stream");
});
test("a microphone that was off stays off, unaudited, through a disconnect and reconnect", () => {
  const h = mediaHarness("Mac");
  h.audio.readyState = "ended";
  h.context.sync(null);
  const replacement = { enabled: true, readyState: "live" };
  h.context.sync(replacement);
  assert.equal(replacement.enabled, false, "mute intent survives the new track");
  assert.equal(h.context.micEnabledRef.current, false);
  assert.equal(h.logs.length, 0);
});
test("the contest room follows the session microphone and records each switch", () => {
  assert.match(clientSource, /cameraSession\.subscribeAudio\(/);
  assert.doesNotMatch(clientSource, /hasLiveAudio && \/Mac\/i/, "the guard is not macOS only");
  const log = clientSource.slice(
    clientSource.indexOf("  function logMediaToggle("),
    clientSource.indexOf("  function applyMediaToggle(")
  );
  assert.match(log, /staffEvents\.bad\("camera", "switched_off"/);
  assert.match(log, /staffEvents\.single\(\s*"media_toggle"/);
  assert.doesNotMatch(log, /incidents/, "a switch is no request for help");
});

const tileCode = ts.transpileModule(
  readFileSync(new URL("./components/CameraTile.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }
).outputText;
test("camera and normal mic consume native multiclicks and held activation keys", () => {
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    require(name) {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "react") return { useEffect() {}, useState: (value) => [value, () => {}] };
      return new Proxy({}, { get: (_, key) => key });
    },
  };
  vm.runInNewContext(tileCode, context);
  const calls = [];
  const render = (micEnabled) =>
    context.exports.CameraTile({
      cameraVideoRef: { current: null },
      cameraEnabled: true,
      micEnabled,
      handleToggleMedia: (...args) => calls.push(args),
    });
  function find(node, label) {
    if (Array.isArray(node)) return node.map((n) => find(n, label)).find(Boolean);
    if (!node || typeof node !== "object") return undefined;
    return node.props?.label === label ? node : find(node.props?.children, label);
  }
  const mic = find(render(false), "Turn microphone on");
  mic.props.onClick({ detail: 1 });
  const changed = find(render(true), "Turn microphone off");
  changed.props.onClick({ detail: 2 });
  changed.props.onClick({ detail: 3 });
  assert.equal(
    calls.length,
    1,
    "multi-click sequence must not undo first activation after rerender"
  );
  changed.props.onClick({ detail: 1 });
  changed.props.onClick({ detail: 0 });
  assert.equal(calls.length, 3, "fresh mouse and accessibility clicks remain accepted");
  for (const button of [mic, find(render(false), "Turn camera off")]) {
    for (const key of ["Enter", " "]) {
      let prevented = false;
      button.props.onKeyDown({
        key,
        repeat: true,
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
    }
  }
});

test("the tile says when the microphone is unavailable, and only while it is off", () => {
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    require(name) {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "react") return { useEffect() {}, useState: (value) => [value, () => {}] };
      return new Proxy({}, { get: (_, key) => key });
    },
  };
  vm.runInNewContext(tileCode, context);
  const flat = (node, out = []) => {
    if (Array.isArray(node)) node.forEach((n) => flat(n, out));
    else if (node && typeof node === "object") {
      out.push(node);
      flat(node.props?.children, out);
    }
    return out;
  };
  const render = (props) =>
    flat(
      context.exports.CameraTile({
        cameraVideoRef: { current: null },
        cameraEnabled: true,
        handleToggleMedia() {},
        ...props,
      })
    );
  // One short line in the pill, like "Camera issue"; the full wording is
  // still there for a screen reader and is not read twice.
  const notice = (nodes) => {
    const seen = nodes.find((n) => n.props?.children === "Mic issue");
    const spoken = nodes.find((n) => n.props?.children === "Microphone unavailable");
    assert.equal(Boolean(seen), Boolean(spoken), "visible and spoken notices travel together");
    if (!seen) return false;
    assert.equal(seen.props["aria-hidden"], "true");
    assert.equal(spoken.type, "VisuallyHidden");
    return true;
  };
  const tip = (nodes) => nodes.find((n) => /microphone/.test(n.props?.label ?? "")).props.tooltip;

  const lost = render({ micEnabled: false, micUnavailable: true });
  assert.equal(notice(lost), true);
  assert.match(tip(lost), /^Microphone unavailable\. .*try again\.$/);
  // The click retries, so the accessible name must not promise "on".
  assert.ok(lost.some((n) => n.props?.label === "Retry microphone"));
  assert.match(tip(lost), /click to try again\.$/);
  const off = render({ micEnabled: false });
  assert.equal(notice(off), false);
  assert.match(tip(off), /^Microphone off/);
  const on = render({ micEnabled: true, micUnavailable: true });
  assert.equal(notice(on), false);
  assert.match(tip(on), /^Microphone on/);
});

test("the contest room wires its microphone state into the one camera tile", () => {
  const file = ts.createSourceFile("client.tsx", clientSource, ts.ScriptTarget.Latest, true, 4);
  const tiles = [];
  const setters = [];
  (function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(file) === "CameraTile")
      tiles.push(node);
    if (ts.isCallExpression(node) && node.expression.getText(file) === "setMicUnavailable")
      setters.push(node.arguments[0].getText(file));
    ts.forEachChild(node, visit);
  })(file);
  assert.equal(tiles.length, 1);
  const passed = Object.fromEntries(
    tiles[0].attributes.properties
      .filter(ts.isJsxAttribute)
      .map((prop) => [prop.name.getText(file), prop.initializer?.expression?.getText(file)])
  );
  assert.equal(passed.micUnavailable, "micUnavailable", "the notice is driven by real state");
  assert.equal(passed.micEnabled, "micEnabled");
  assert.equal(passed.handleToggleMedia, "toggleMedia");
  assert.match(clientSource, /const toggleMedia = useStableCallback\(handleToggleMedia\)/);
  assert.ok(setters.includes("true") && setters.includes("false"), "the state is set and cleared");
  assert.match(clientSource, /const \[micUnavailable, setMicUnavailable\] = useState\(false\)/);
});
