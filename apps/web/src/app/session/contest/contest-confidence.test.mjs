import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {
  connectionDraftAssurance,
  draftStatus,
  sameSource,
  submissionComparison,
  requestFinish,
  finishReceiptView,
} from "./contest-confidence.ts";
import { createLastSave } from "./draft-workspace.ts";
import { finalDraftText, knownOnServer } from "./settled-drafts.ts";
const current = { source: "answer", language: "cpp" };

test("connection reassurance confirms only a successful local save, without promising upload", () => {
  const message = connectionDraftAssurance(true);
  assert.match(message, /draft is saved on this device/i);
  assert.match(message, /trying to reconnect/i);
  assert.match(message, /submit your solution.*before the contest ends/i);
  assert.doesNotMatch(message, /automatically.*(sync|upload)|synced|saved.*server/i);
});

test("connection reassurance warns when any local draft write failed", () => {
  const message = connectionDraftAssurance(false);
  assert.match(message, /could not be saved on this device/i);
  assert.match(message, /keep this app open/i);
  assert.doesNotMatch(message, /draft is saved|will be synced|will be uploaded/i);
});
test("after the end of the contest nobody is told to go on or to submit", () => {
  const message = connectionDraftAssurance(true, true);
  assert.doesNotMatch(message, /go on writing|submit|before the contest ends/i);
  assert.match(message, /code is saved on this device/i);
  assert.match(message, /once the connection is back/i);
  assert.match(message, /ask an invigilator/i);
  assert.doesNotMatch(message, /saved on the server|is confirmed|has been confirmed/i);
});
test("after the end, code that this device refused is still told and never called saved", () => {
  assert.equal(connectionDraftAssurance(false, true), connectionDraftAssurance(false));
});
test("the banner about a lost connection knows that the contest has ended", () => {
  const title = clientSource.indexOf('title="Reconnecting to the exam server"');
  assert.ok(title > 0);
  const banner = clientSource.slice(title, clientSource.indexOf("</EditorPanel>", title));
  assert.match(
    banner,
    /^[^<]*description=\{connectionDraftAssurance\(\s*unsavedOnDevice\.length === 0,\s*bellRung\s*\)\}/
  );
  assert.match(banner, /label="Check again"/);
});
// Above the toolbar they moved Run and Submit by their height when they came and went.
test("the notices about the code stand below the toolbar, above the editor", () => {
  const panel = readFileSync(new URL("./components/EditorPanel.tsx", import.meta.url), "utf8");
  const slot = panel.indexOf("{children}");
  assert.ok(slot > panel.indexOf('aria-label="Workspace files"'));
  assert.ok(slot > panel.indexOf("for scoring`") && slot < panel.indexOf("<EditorPane\n"));
  // The output panel does not shrink for them: it would stay small when they are gone.
  assert.match(panel, /<div data-room-notices[^>]*>\s*\{children\}\s*<\/div>/);
  const handle = new URL("./components/WorkspaceResizeHandle.tsx", import.meta.url);
  assert.match(readFileSync(handle, "utf8"), /querySelector\("\[data-room-notices\]"\)/);
  const start = clientSource.indexOf("<EditorPanel\n");
  const inside = clientSource.slice(start, clientSource.indexOf("</EditorPanel>", start));
  const outside = clientSource.replace(inside, "");
  for (const notice of [
    'title="Draft restored from this device"',
    "<KeptDraftNotice",
    'title="Earlier code has not been checked yet"',
    'title="Reconnecting to the exam server"',
    'title="Your code is not saved"',
    "<SubmitReminder",
  ]) {
    assert.ok(inside.includes(notice), notice);
    assert.ok(!outside.includes(notice), `${notice} outside`);
  }
});
// Drafts no longer go to the server, so there is no in-flight or failed state
// to describe: the write is a synchronous localStorage put on every change.
// What the label must not do is imply a server copy exists.
test("the draft label describes the device, never a server copy", () => {
  const status = draftStatus();
  assert.equal(status.confirmed, true);
  assert.match(status.label, /device/i);
  assert.doesNotMatch(status.label, /server/i);
});
test("source comparison still distinguishes a language change", () => {
  assert.equal(sameSource({ ...current, language: "python" }, current), false);
  assert.equal(sameSource(current, current), true);
});
test("historical submissions with no source do not claim draft equivalence", () => {
  assert.equal(submissionComparison(current), "");
  assert.equal(submissionComparison(current, current), "Current code matches");
  assert.match(submissionComparison({ ...current, source: "edit" }, current), /changed/);
  assert.match(submissionComparison({ ...current, language: "python" }, current), /changed/);
});
test("finish acknowledgement never covers a failed draft save", async () => {
  assert.deepEqual(
    await requestFinish({
      save: async () => false,
      finish: async () => ({ ok: true, json: async () => ({ status: "submitted" }) }),
      wait: async () => {},
    }),
    { confirmed: true, draftSaved: false }
  );
});
test("already submitted acknowledgement is distinct from contest deadline", async () => {
  for (const code of ["SESSION_ALREADY_SUBMITTED", "CONTEST_ENDED"]) {
    const result = await requestFinish({
      save: async () => false,
      finish: async () => ({ ok: false, json: async () => ({ code }) }),
      wait: async () => {},
    });
    assert.equal(result.confirmed, code === "SESSION_ALREADY_SUBMITTED");
  }
});
test("network failures stop after four attempts; no background retry promise", async () => {
  let saves = 0,
    finishes = 0,
    waits = 0;
  const result = await requestFinish({
    save: async () => {
      saves++;
      throw Error("offline");
    },
    finish: async () => {
      finishes++;
      throw Error("offline");
    },
    wait: async () => {
      waits++;
    },
  });
  assert.deepEqual(result, { confirmed: false, draftSaved: false });
  assert.deepEqual([saves, finishes, waits], [4, 4, 3]);
});
test("retry can recover both draft and finish acknowledgement", async () => {
  let n = 0;
  assert.deepEqual(
    await requestFinish({
      save: async () => n > 0,
      finish: async () => ({ ok: ++n === 2, json: async () => ({ status: "submitted" }) }),
      wait: async () => {},
    }),
    { confirmed: true, draftSaved: true }
  );
});

test("a lost finish response cannot erase an already confirmed final draft save", async () => {
  let n = 0;
  const result = await requestFinish({
    save: async () => n === 0,
    finish: async () => {
      if (n++ === 0) throw Error("lost response");
      return { ok: false, json: async () => ({ code: "SESSION_ALREADY_SUBMITTED" }) };
    },
    wait: async () => {},
  });
  assert.deepEqual(result, { confirmed: true, draftSaved: true });
});

// Exercise the actual component handler, including its synchronous guards and
// recovery/teardown decision, with deterministic transport and storage.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { DraftSync } from "./draft-sync.ts";
const ts = createRequire(import.meta.url)("typescript");
const clientSource = roomSource();
const clientAst = ts.createSourceFile(
  "client.tsx",
  clientSource,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let finishHandler;
function visitFinish(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "handleSubmitConfirmed")
    finishHandler = node;
  ts.forEachChild(node, visitFinish);
}
visitFinish(clientAst);
assert.ok(finishHandler);
const finishJs = ts.transpileModule(finishHandler.getText(clientAst), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
function finishHarness({
  replayEntryAnswer = async () => ({ status: "active" }),
  pending = false,
  finish = async () => ({ ok: true, json: async () => ({ status: "submitted" }) }),
  withTimeout = (promise) => promise,
  unsaved = [],
  clearFails = false,
} = {}) {
  const signals = [];
  const clears = [];
  const finalDraft = {};
  const state = {
    active: "session-1",
    last: null,
    phase: "idle",
    error: null,
    calls: 0,
    releases: 0,
  };
  const exitInFlightRef = { current: false };
  const leavingWorkspaceRef = { current: false };
  const submitInFlightRef = { current: pending };
  const deps = {
    exitInFlightRef,
    leavingWorkspaceRef,
    submitInFlightRef,
    sessionId: "session-1",
    API_URL: "https://fixture.invalid",
    setSubmitConfirm() {},
    setShowSupportModal() {},
    setSubmitWarning() {},
    setFinalDraftSaved(value) {
      finalDraft.saved = value;
    },
    setSubmitError(value) {
      state.error = value;
    },
    setTimeUpState(value) {
      state.phase = value;
    },
    setFinishAnswered(value) {
      finalDraft.answered = value;
    },
    unsavedOnDeviceRef: { current: unsaved },
    handleSave: async () => true,
    authHeaders: () => ({}),
    requestFinish,
    withTimeout,
    setTimeout: (callback) => callback(),
    postJsonKeepalive: async (_url, _body, init) => {
      state.calls++;
      signals.push(init.signal);
      return finish();
    },
    // Review F6: drafts the server holds are cleared only after a confirmed finish.
    questions: [{ id: "A" }],
    draftSync: Object.assign(new DraftSync(), { listRead: true, server: { A: "cpp\nx" } }),
    heldDraftsRef: { current: new Set() },
    localStorage: {},
    settledDraftsRef: { current: new Set() },
    clearSettledDrafts: (...args) => {
      clears.push(args);
      if (clearFails) throw new Error("storage");
      return { cleared: ["A"], onServer: ["A"] };
    },
    createLastSave,
    lastDraftSaveRef: { current: async () => {} },
    knownOnServer,
    finalDrafts: (_store, _session, _questions, _server, _cleared, unsaved) => ({
      onServer: [],
      onDevice: [],
      unsaved,
    }),
    finalDraftText,
    setFinalDraftNote() {},
    editorDraft: () => null,
    resumeCountRef: { current: 0 },
    sessionStartedAtRef: { current: null },
    window: {},
    stopNativeRecording() {},
    finishReceiptView,
    replayEntry: async () => {
      state.reentries = (state.reentries ?? 0) + 1;
      return replayEntryAnswer();
    },
    startSession: async () => {
      state.entries = (state.entries ?? 0) + 1;
      return { status: "active" };
    },
    runExitTeardown: async (preserve) => {
      finalDraft.answeredAtRelease = finalDraft.answered;
      state.releases++;
      if (!preserve) {
        state.last = state.active;
        state.active = null;
      }
    },
  };
  return {
    state,
    finalDraft,
    signals,
    clears,
    settledDraftsRef: deps.settledDraftsRef,
    exitInFlightRef,
    leavingWorkspaceRef,
    submitInFlightRef,
    run: new Function(...Object.keys(deps), `${finishJs}; return handleSubmitConfirmed;`)(
      ...Object.values(deps)
    ),
  };
}
test("finish cannot close a session while the solution POST is unresolved", async () => {
  const h = finishHarness({ pending: true });
  await h.run();
  assert.equal(h.state.calls, 0);
  assert.equal(h.state.releases, 0);
  assert.equal(h.exitInFlightRef.current, false);
  assert.match(h.state.error, /submission.*finish/i);
  h.submitInFlightRef.current = false; // Accepted; judging can still be pending.
  await h.run();
  assert.equal(h.state.phase, "submitted");
  assert.equal(h.state.calls, 1);
});
test("the screen knows of the confirmed finish before the device is released", async () => {
  const h = finishHarness();
  await h.run();
  assert.equal(h.finalDraft.answeredAtRelease, true);
  const refused = finishHarness({ finish: async () => ({ ok: false, json: async () => ({}) }) });
  await refused.run();
  assert.equal(refused.finalDraft.answeredAtRelease, false);
});
test("while the device is given back the screen no longer waits for the server", () => {
  const [answered, waiting] = [
    'timeUpState === "submitting" && finishAnswered && (',
    'timeUpState === "submitting" && !finishAnswered && (',
  ].map((condition) => clientSource.indexOf(condition));
  assert.ok(answered > 0 && waiting > answered);
  const screen = clientSource.slice(answered, waiting);
  assert.match(screen, /id="contest-ended-title"/);
  assert.doesNotMatch(screen, /<Button|not yet confirmed|Waiting for the server/);
  // Whoever has the question "Leave?" open is not told of a pending request either.
  assert.match(
    clientSource,
    /isSubmitting \|\| \(timeUpState === "submitting" && !finishAnswered\)/
  );
});
test("failed finish releases controls, preserves recovery, and allows a bounded explicit retry", async () => {
  let offline = true;
  const h = finishHarness({
    finish: async () => {
      if (offline) throw Error("offline");
      return { ok: true, json: async () => ({ status: "submitted" }) };
    },
  });
  await h.run();
  assert.deepEqual(h.state, {
    active: "session-1",
    last: null,
    phase: "error",
    error: null,
    calls: 4,
    releases: 1,
  });
  assert.equal(h.exitInFlightRef.current, false);
  offline = false;
  await h.run();
  assert.equal(h.state.calls, 5);
  assert.equal(h.state.releases, 2);
  assert.equal(h.state.phase, "submitted");
  assert.equal(h.state.active, null);
  assert.equal(h.state.last, "session-1");
  assert.equal(h.exitInFlightRef.current, true);
  await h.run();
  assert.equal(h.state.calls, 5);
});
test("concurrent finish clicks run only one request and one cleanup", async () => {
  let accept;
  const h = finishHarness({
    finish: () =>
      new Promise((resolve) => {
        accept = resolve;
      }),
  });
  const first = h.run();
  await new Promise(setImmediate);
  await h.run();
  assert.equal(h.state.calls, 1);
  accept({ ok: true, json: async () => ({ status: "submitted" }) });
  await first;
  assert.equal(h.state.calls, 1);
  assert.equal(h.signals[0].aborted, false);
  assert.equal(h.state.releases, 1);
});
test("lost finish acknowledgement followed by already-finished response clears recovery", async () => {
  let first = true;
  const h = finishHarness({
    finish: async () => {
      if (first) {
        first = false;
        throw Error("response lost");
      }
      return { ok: false, json: async () => ({ code: "SESSION_ALREADY_SUBMITTED" }) };
    },
  });
  await h.run();
  assert.equal(h.state.phase, "submitted");
  assert.equal(h.state.active, null);
  assert.equal(h.state.calls, 2);
});

test("stalled Finish error body cannot hold native release", async () => {
  let expire;
  let attempts = 0;
  let h;
  h = finishHarness({
    finish: async () => {
      attempts++;
      if (attempts === 2) assert.equal(h.signals[0].aborted, true);
      return attempts === 1
        ? { ok: false, json: () => new Promise(() => {}) }
        : { ok: false, json: async () => ({ code: "SESSION_ALREADY_SUBMITTED" }) };
    },
    withTimeout: (promise) =>
      Promise.race([
        promise,
        new Promise((_resolve, reject) => {
          expire = () => reject(Error("Finish attempt timed out"));
        }),
      ]),
  });
  const finishing = h.run();
  await new Promise(setImmediate);
  assert.equal(typeof expire, "function");
  assert.equal(h.state.releases, 0);
  expire();
  await finishing;
  assert.equal(attempts, 2);
  assert.equal(h.signals.length, 2);
  assert.notEqual(h.signals[0], h.signals[1]);
  assert.equal(h.signals[1].aborted, false);
  assert.equal(h.state.releases, 1);
  assert.equal(h.state.phase, "submitted");
});

test("late finish acknowledgement after intentional leave cannot clear session recovery", async () => {
  let acknowledge;
  const h = finishHarness({
    finish: () =>
      new Promise((resolve) => {
        acknowledge = resolve;
      }),
  });
  const pending = h.run();
  while (!acknowledge) await Promise.resolve();
  h.leavingWorkspaceRef.current = true;
  h.state.active = "newer-session";
  acknowledge({ ok: true, json: async () => ({ status: "submitted" }) });
  await pending;
  assert.equal(h.state.active, "newer-session");
  assert.equal(h.state.releases, 0);
  assert.equal(h.state.phase, "submitting");
});

test("leaving during a failed finish prevents further network attempts", async () => {
  let reject;
  const h = finishHarness({
    finish: () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  });
  const pending = h.run();
  while (!reject) await Promise.resolve();
  h.leavingWorkspaceRef.current = true;
  reject(Error("offline"));
  await pending;
  assert.equal(h.state.calls, 1);
  assert.equal(h.state.releases, 0);
  assert.equal(h.state.active, "session-1");
});

test("a confirmed finish clears the drafts the server holds; a failed one clears nothing", async () => {
  const ok = finishHarness();
  await ok.run();
  assert.equal(ok.clears.length, 1);
  assert.equal(ok.clears[0][1], "session-1");
  assert.deepEqual([...ok.settledDraftsRef.current], ["session-1:A"]);
  const failed = finishHarness({
    finish: async () => {
      throw Error("offline");
    },
  });
  await failed.run();
  assert.equal(failed.clears.length, 0);
});

test("the device is released even when the drafts cannot be cleared", async () => {
  const h = finishHarness({ clearFails: true });
  await h.run();
  assert.equal(h.clears.length, 1);
  assert.equal(h.state.releases, 1);
  assert.equal(h.state.phase, "submitted");
  assert.deepEqual([...h.settledDraftsRef.current], [], "nothing was cleared");
});

test("a problem whose code is only in the open editor is never cleared", async () => {
  const h = finishHarness({ unsaved: ["B"] });
  await h.run();
  assert.deepEqual([...h.clears[0][4]], ["B"]);
});

// Review round 5, F2: a held problem (its code only in memory) is counted as
// not saved on this device on every surface that reads that state, including
// when it is not the problem on screen.
test("a held problem off screen makes Finish report the drafts as not saved", async () => {
  const held = finishHarness({ unsaved: ["B"] });
  await held.run();
  assert.equal(held.finalDraft.saved, false);
  const clean = finishHarness();
  await clean.run();
  assert.equal(clean.finalDraft.saved, true);
});

test("the Finish review and the reconnect banner name a held problem as not saved", () => {
  const from = clientSource.indexOf("            finishDraftStatus={");
  const expression = clientSource
    .slice(
      from + "            finishDraftStatus={".length,
      clientSource.indexOf("            finishDraftNeedsAttention=", from)
    )
    .trim()
    .replace(/}$/, "");
  const status = (unsavedOnDevice) =>
    new Function("unsavedOnDevice", "questions", `return ${expression};`)(unsavedOnDevice, [
      { id: "A", title: "Alpha" },
      { id: "B", title: "Beta" },
    ]);
  assert.match(status(["B"]), /^Not saved on this device: Beta\./);
  assert.equal(status([]), "Drafts: Saved on this device.");
  assert.match(connectionDraftAssurance(["B"].length === 0), /could not be saved on this device/);
});

// C-01: ams-api's finish only moves an ACTIVE session to SUBMITTED. Once the
// end-of-contest sweep has marked the session abandoned (about a minute after
// the end) it answers 200 with status "abandoned" and changes nothing.
const sweptSession = { status: "abandoned", phase: "ended", ended_at: "2026-12-15T10:00:00Z" };

test("a finish answered 200 for a session the server already closed is not a confirmed finish", async () => {
  let calls = 0;
  const receipt = await requestFinish({
    save: async () => true,
    finish: async () => {
      calls++;
      return { ok: true, json: async () => sweptSession };
    },
    wait: async () => {},
  });
  assert.deepEqual(receipt, { confirmed: false, closedByServer: true, draftSaved: true });
  assert.equal(calls, 1, "the server's answer is final: retrying cannot change it");
});

// V-06 / review item 6: finish answers 200 whatever the session's status,
// so only "submitted" is a confirmed finish. The server has answered, so
// asking again inside one Finish would get the same answer.
for (const [body, expected] of [
  [{ status: "submitted" }, { confirmed: true }],
  [
    { status: "abandoned", phase: "ended" },
    { confirmed: false, closedByServer: true },
  ],
  [
    { status: "abandoned", phase: "running" },
    { confirmed: false, reopenable: true },
  ],
  [
    { status: "terminated", phase: "running" },
    { confirmed: false, terminated: true },
  ],
  [{ status: "pending" }, { confirmed: false }],
  [{ status: "active" }, { confirmed: false }],
  [{ status: "unknown" }, { confirmed: false }],
  [{ status: null }, { confirmed: false }],
  [{}, { confirmed: false }],
  [null, { confirmed: false }],
  [[], { confirmed: false }],
  ["<html>error</html>", { confirmed: false }],
  [Error("not JSON"), { confirmed: false }],
])
  test(`a finish answered 200 with ${JSON.stringify(body instanceof Error ? "unreadable" : body)} confirms only a submitted session`, async () => {
    let calls = 0;
    const receipt = await requestFinish({
      save: async () => true,
      finish: async () => (
        calls++,
        {
          ok: true,
          json: async () => {
            if (body instanceof Error) throw body;
            return body;
          },
        }
      ),
      wait: async () => {},
    });
    assert.deepEqual(receipt, { ...expected, draftSaved: true });
    assert.equal(calls, 1);
  });

test("the receipt view: settled only when the server's answer is final", () => {
  const view = (receipt) => finishReceiptView({ draftSaved: true, confirmed: false, ...receipt });
  assert.deepEqual(view({ confirmed: true }), { view: "submitted", settled: true });
  assert.deepEqual(view({ closedByServer: true }), { view: "closed", settled: true });
  assert.deepEqual(view({ terminated: true }), { view: "terminated", settled: true });
  // Not finished: Home keeps the session to resume and the receipt offers Retry finish.
  assert.deepEqual(view({ reopenable: true }), { view: "running", settled: false });
  assert.deepEqual(view({}), { view: "error", settled: false });
});

const terminatedSession = { status: "terminated", phase: "running" };
test("a session an invigilator ended is not shown as finished, and is not retried", async () => {
  const h = finishHarness({
    finish: async () => ({ ok: true, json: async () => terminatedSession }),
  });
  await h.run();
  assert.equal(h.state.phase, "terminated");
  assert.equal(h.state.releases, 1);
  assert.equal(h.exitInFlightRef.current, true);
});

test("an unreadable 200 releases the device, keeps the session to resume and offers Retry finish", async () => {
  const h = finishHarness({ finish: async () => ({ ok: true, json: async () => null }) });
  await h.run();
  assert.equal(h.state.phase, "error");
  assert.equal(h.state.active, "session-1");
  assert.equal(h.state.releases, 1);
  assert.equal(h.exitInFlightRef.current, false);
});

// Review round 3, F5: finishing never enters the session again. The device is
// released right after the finish; a session reopened then, and left
// unfinished, would be active with no lockdown, camera or recording.
test("abandoned in a contest running again: no re-entry, not finished, not marked finished", async () => {
  const h = finishHarness({
    finish: async () => ({
      ok: true,
      json: async () => ({ status: "abandoned", phase: "running" }),
    }),
  });
  await h.run();
  assert.equal(h.state.reentries, undefined, "no POST /participant/sessions from Finish");
  assert.equal(h.state.entries ?? 0, 0);
  assert.equal(h.state.calls, 1);
  assert.equal(h.state.phase, "running");
  // The resume record stays: Home offers re-entry, not a Finished card.
  assert.equal(h.state.active, "session-1");
  assert.equal(h.state.last, null);
});

test("Finish and the exit teardown never send the entry request", () => {
  for (const name of ["handleSubmitConfirmed", "runExitTeardown", "redirectAfterRelease"]) {
    const body = new RegExp(`function ${name}\\([\\s\\S]*?\\n  \\}\\n`).exec(clientSource)?.[0];
    assert.ok(body, name);
    assert.doesNotMatch(body, /replayEntry|startSession|rememberEntryAttempt/, name);
  }
});

test("the receipts for an ended or extended session say what happened, and claim no finish", () => {
  for (const [state, says] of [
    ["terminated", /invigilator ended your session/],
    [
      "running",
      /closed your session when the contest ended.*submitted before then counts.*Home and enter the contest again/,
    ],
  ]) {
    const block = new RegExp(
      `timeUpState === "${state}" && \\(([\\s\\S]*?)\\n          \\)\\}`
    ).exec(clientSource);
    assert.ok(block, state);
    const copy = block[1].replace(/\s+/g, " ");
    assert.match(copy, says);
    assert.doesNotMatch(copy, /finish confirmed|acknowledged|\u2014/i);
  }
  // Retry finish is for an unconfirmed finish only, never the "running" receipt.
  assert.match(clientSource, /\{timeUpState === "error" && \(\s*<Button label="Retry finish"/);
  assert.equal(clientSource.match(/<Button label="Retry finish"/g)?.length, 1);
});

test("a session closed by the server ends the sitting without claiming a confirmation or offering a retry", async () => {
  const h = finishHarness({ finish: async () => ({ ok: true, json: async () => sweptSession }) });
  await h.run();
  assert.deepEqual(h.state, {
    // The session is closed on the server: nothing is left to resume.
    active: null,
    last: "session-1",
    phase: "closed",
    error: null,
    calls: 1,
    releases: 1,
  });
  // Retry finish stays disarmed: the server would answer the same again.
  assert.equal(h.exitInFlightRef.current, true);
  await h.run();
  assert.equal(h.state.calls, 1);
});

test("the receipt for a session closed by the server is truthful and calm", () => {
  const closed = /timeUpState === "closed" && \(([\s\S]*?)\n          \)\}/.exec(clientSource);
  assert.ok(closed, "the finish receipt must have its own closed-by-server state");
  const copy = closed[1].replace(/\s+/g, " ");
  assert.match(copy, /closed (this|your) session when the contest ended/i);
  assert.match(copy, /submitted before the end .*(recorded|safe)/i);
  assert.doesNotMatch(copy, /finish confirmed|acknowledged that this session is finished/i);
  assert.doesNotMatch(copy, /abandon|error|fail|invigilator|\u2014/i);
  // A device save that failed at the end is reported here too, as on a confirmed finish.
  assert.match(closed[1], /\{submitWarning && \(\s*<Banner\s+status="warning"/);
  // Restoration retry after a closed session must not resurrect its recovery record.
  assert.doesNotMatch(clientSource, /runExitTeardown\(timeUpState !== "submitted"\)/);
});

// A session that is over, however it ended, takes no more drafts, so what the
// server confirmed stays there. One that is not over (running, an error)
// clears nothing.
test("drafts the server holds are cleared only when the server says the session is over", async () => {
  const answers = {
    submitted: { ok: true, json: async () => ({ status: "submitted", resume_count: 0 }) },
    terminated: { ok: true, json: async () => ({ status: "terminated", resume_count: 0 }) },
    closed: {
      ok: true,
      json: async () => ({ status: "abandoned", phase: "ended", resume_count: 0 }),
    },
    running: { ok: true, json: async () => ({ status: "active", phase: "running" }) },
    error: { ok: false, json: async () => ({ detail: { code: "SOMETHING" } }) },
  };
  for (const [name, answer] of Object.entries(answers)) {
    const h = finishHarness({ finish: async () => answer });
    await h.run();
    assert.deepEqual(
      h.clears.map((args) => args[3]),
      ["submitted", "terminated", "closed"].includes(name) ? [{ A: "cpp\nx" }] : [],
      name
    );
  }
});
