// C-04: a contest extended (or reopened after an End pressed by mistake) once
// the server's end-of-contest sweep has run. The heartbeat then reports a
// running contest and a session still marked abandoned. Only
// POST /participant/sessions makes that session active again; the room used
// to unlock on the phase alone, and every Submit was refused with a raw 409.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { createSessionReopener, reopenNotice } from "./session-reopen.ts";

const ts = createRequire(import.meta.url)("typescript");
const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
let heartbeatEffect;
(function visit(node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(ast) === "useEffect" &&
    node.arguments[0]?.getText(ast).includes("await heartbeat(sessionId)")
  )
    heartbeatEffect = node.arguments[0].getText(ast);
  ts.forEachChild(node, visit);
})(ast);
const settle = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

test("the server contract this fix depends on (ams-api origin/main)", (t) => {
  const show = (path) =>
    execFileSync("git", ["-C", "/home/user/ams-api", "show", `origin/main:${path}`], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  let sessions, routes;
  try {
    sessions = show("src/ams_api/services/sessions.py");
    routes = show("src/ams_api/api/routes/participant.py");
  } catch {
    t.skip("ams-api clone not available");
    return;
  }
  // The heartbeat's write revives a pending session only, never an abandoned one.
  const touch = /def touch\([\s\S]*?\n\n\ndef /.exec(sessions)[0];
  assert.match(touch, /reconcile_pending\(db, session, now\)/);
  assert.doesNotMatch(touch, /ABANDONED|status\s*=/);
  // Submissions and drafts are refused for any session that is not active.
  assert.match(routes, /session is \{session\.status\}, not accepting submissions/);
  assert.match(routes, /session is \{session\.status\}, not accepting drafts/);
  // Opening the session again treats abandoned as live and makes it active.
  assert.match(sessions, /live = session\.status in \{[^}]*SessionStatus\.ABANDONED\.value/);
});

test("the heartbeat hands every reply to the reopener, which the room locks on", () => {
  assert.match(heartbeatEffect, /reopenSessionRef\.current\(live\)/);
  assert.match(
    source,
    /const editorLocked =[^;]*sessionReopen !== "idle"/,
    "an abandoned session in a running contest must not leave an unlocked editor"
  );
  assert.match(
    source,
    /sessionReopen !== "idle"\s*\? reopenNotice\(sessionReopen, unsavedOnDevice\.length === 0\)/
  );
  // The replay is the entry gate's own request: same route, same attempt id.
  assert.match(source, /reopenerRef\.current\?\.\(live, replayEntry\)/);
  const replay = /async function replayEntry\(\) \{[\s\S]*?\n  \}\n/.exec(source)?.[0] ?? "";
  assert.match(replay, /readSetupHandoff\(sessionStorage, contestId, sessionId\)/);
  assert.match(replay, /startSession\(\{\s*contestUid: contestId,\s*entryAttemptId,/);
  assert.match(replay, /draftBackupOffRef\.current = false/);
});

test("an abandoned session in a running contest is reopened once, and the room unlocks when it is active", async () => {
  const states = [];
  let replays = 0;
  let answer;
  const follow = createSessionReopener((state) => states.push(state));
  const replay = () => (replays++, new Promise((resolve) => (answer = resolve)));
  const extended = { status: "abandoned", phase: "running" };
  follow(extended, replay);
  follow(extended, replay); // a manual Check Again while the first is in flight
  assert.equal(replays, 1);
  assert.deepEqual(states, ["reopening"]);
  answer({ status: "active" });
  await settle();
  assert.deepEqual(states, ["reopening", "idle"]);
  follow({ status: "active", phase: "running" }, replay);
  assert.equal(replays, 1);
});

test("a reopen that fails says so and is tried again on the next heartbeat", async () => {
  const states = [];
  const follow = createSessionReopener((state) => states.push(state));
  const extended = { status: "abandoned", phase: "running" };
  follow(extended, async () => {
    throw Error("409 REENTRY_APPROVAL_REQUIRED");
  });
  await settle();
  follow(extended, async () => ({ status: "abandoned" }));
  await settle();
  // Stays on the failure message while retrying, rather than flickering.
  assert.deepEqual(states, ["reopening", "failed"]);
  follow(extended, async () => ({ status: "active" }));
  await settle();
  assert.deepEqual(states, ["reopening", "failed", "idle"]);
});

test("the ordinary end of a contest is not a reopen, and a server that revives the session clears the state", async () => {
  const states = [];
  const follow = createSessionReopener((state) => states.push(state));
  const never = () => assert.fail("nothing to reopen");
  // After the bell the sweep marks the session abandoned: that is C-01, not this.
  follow({ status: "abandoned", phase: "ended" }, never);
  follow({ status: "active", phase: "running" }, never);
  follow({ status: "submitted", phase: "running" }, never);
  assert.deepEqual(states, []);
  follow({ status: "abandoned", phase: "running" }, async () => {
    throw Error("offline");
  });
  await settle();
  follow({ status: "active", phase: "running" }, never);
  assert.deepEqual(states, ["reopening", "failed", "idle"]);
});

test("the candidate is told what is happening and how to get back in", () => {
  assert.equal(reopenNotice("idle", true), null);
  assert.match(reopenNotice("reopening", true), /running again/i);
  assert.match(reopenNotice("reopening", true), /reconnecting your session/i);
  const failed = reopenNotice("failed", true);
  assert.match(failed, /could not be reopened/i);
  assert.match(failed, /keeps trying/i);
  assert.match(failed, /Leave workspace.*enter the contest again/i);
  for (const notice of [reopenNotice("reopening", true), failed]) {
    assert.match(notice, /saved on this device/i);
    assert.doesNotMatch(notice, /abandon|409|\u2014/i);
  }
});

// V-05: a device write that failed is never called saved, and a candidate
// with unsaved work is not sent out of the room to re-enter.
test("with unsaved work on the device, the reopen notices make no safety claim and do not send the candidate out", () => {
  for (const state of ["reopening", "failed"]) {
    const notice = reopenNotice(state, false);
    assert.doesNotMatch(notice, /Your code is saved on this device/);
    assert.match(notice, /not saved on this device/);
    assert.doesNotMatch(notice, /Leave workspace/);
    assert.doesNotMatch(notice, /\u2014/);
  }
});

test("the room passes its real device-save state into the reopen notice", () => {
  const expression = /const judgingUnavailableReason =[\s\S]*?;\n/.exec(source)?.[0];
  assert.ok(expression);
  const js = ts.transpileModule(expression, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  for (const state of ["reopening", "failed"]) {
    const context = {
      sessionEnded: null,
      sessionReopen: state,
      bellRung: false,
      contestPhase: "running",
      editorLocked: true,
      unsavedOnDevice: ["A"],
      reopenNotice,
      paperIsOpen: () => true,
      bellNotice: () => "",
      connectionDraftAssurance: () => "",
    };
    const value = new Function(...Object.keys(context), `${js}; return judgingUnavailableReason;`)(
      ...Object.values(context)
    );
    assert.doesNotMatch(value, /Your code is saved on this device/);
  }
});

test("a room that is finishing or has finished never reopens its session", async () => {
  const replay = /reopenSessionRef\.current = [\s\S]*?\n  \};\n/.exec(source)?.[0];
  assert.ok(replay, "the reopen handler must exist");
  const js = ts.transpileModule(replay, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const extended = { status: "abandoned", phase: "running" };
  for (const [name, expected] of [
    ["none", 1],
    ["sittingOverRef", 0],
    ["exitInFlightRef", 0],
    ["leavingWorkspaceRef", 0],
  ]) {
    let entries = 0;
    const refs = {
      sittingOverRef: { current: false },
      exitInFlightRef: { current: false },
      leavingWorkspaceRef: { current: false },
    };
    if (refs[name]) refs[name].current = true;
    const context = {
      ...refs,
      reopenSessionRef: { current: null },
      reopenerRef: { current: createSessionReopener(() => {}) },
      sessionId: "session-1",
      contestId: "contest-1",
      sessionStorage: {},
      readSetupHandoff: () => ({ entryAttemptId: "attempt-1" }),
      getOrCreateDeviceId: () => "device-1",
      replayEntry: async () => (entries++, { status: "active" }),
    };
    new Function(...Object.keys(context), js)(...Object.values(context));
    context.reopenSessionRef.current(extended);
    await settle();
    assert.equal(entries, expected, `${name}: entries sent to the server`);
  }
});

// Review round 2, item 7: the exit teardown revokes the setup handoff, so a
// Retry finish on the "running" receipt could never enter the extended
// contest again. Finish remembers the attempt; only the finish path (the
// sitting is over) may use it, never the heartbeat's reopen.
test("Retry finish after the exit teardown re-enters with the attempt Finish remembered", async () => {
  const pick = (name) => {
    let found;
    (function visit(node) {
      if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(ast);
      ts.forEachChild(node, visit);
    })(ast);
    assert.ok(found, name);
    return found;
  };
  const js = ts.transpileModule([pick("rememberEntryAttempt"), pick("replayEntry")].join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const make = (handoff, over) => {
    const sent = [];
    const context = {
      sessionId: "session-1",
      contestId: "contest-1",
      sessionStorage: {},
      handoff,
      readSetupHandoff: () => context.handoff,
      sittingOverRef: { current: over },
      exitEntryAttemptRef: { current: null },
      draftBackupOffRef: { current: true },
      getOrCreateDeviceId: () => "device-1",
      startSession: async (body) => (sent.push(body.entryAttemptId), { status: "active" }),
    };
    const fns = new Function(
      ...Object.keys(context),
      `${js}; return { rememberEntryAttempt, replayEntry };`
    )(...Object.values(context));
    return { context, sent, ...fns };
  };
  // Finish: the handoff is there and is remembered; the teardown revokes it.
  const room = make({ entryAttemptId: "attempt-1" }, false);
  room.rememberEntryAttempt();
  room.context.handoff = null;
  room.context.sittingOverRef.current = true;
  // Retry finish: remembered again (keeps the earlier id), then re-entry.
  room.rememberEntryAttempt();
  await room.replayEntry();
  assert.deepEqual(room.sent, ["attempt-1"]);
  // The heartbeat path (sitting not over) never uses a remembered attempt.
  const beat = make(null, false);
  beat.context.exitEntryAttemptRef.current = "attempt-1";
  await assert.rejects(beat.replayEntry(), /No entry attempt/);
  assert.deepEqual(beat.sent, []);
});
