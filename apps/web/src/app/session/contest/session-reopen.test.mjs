// C-04: a contest extended (or reopened after an End pressed by mistake) once
// the server's end-of-contest sweep has run. The heartbeat then reports a
// running contest and a session still marked abandoned. Only
// POST /participant/sessions makes that session active again; the room used
// to unlock on the phase alone, and every Submit was refused with a raw 409.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createSessionReopener, reopenNotice } from "./session-reopen.ts";
import { submitRefusal } from "./submission-state.ts";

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

// The server's side of it, as examples: a missing file fails the test.
const contract = JSON.parse(
  readFileSync(new URL("./session-contract.json", import.meta.url), "utf8")
);

test("the room reopens exactly the sessions that the server leaves closed and lets in again", async () => {
  const entries = new Map(
    contract.entry_again_with_the_same_attempt_and_device.map((entry) => [entry.before, entry])
  );
  const reopened = [];
  for (const { before, after } of contract.heartbeat) {
    const states = [];
    createSessionReopener((state) => states.push(state))(
      { status: after, phase: "running" },
      async () => {
        reopened.push(before);
        return { status: entries.get(after).after };
      }
    );
    await settle();
    if (reopened.includes(before)) assert.deepEqual(states, ["reopening", "idle"], before);
    else assert.deepEqual(states, [], before);
  }
  assert.deepEqual(reopened, ["abandoned"]);
});

test("work that the server refuses for a closed session is kept and not shown as its raw answer", () => {
  assert.deepEqual(
    contract.work_for_a_session_that_is_not_active.map(({ work }) => work),
    ["submissions", "drafts"]
  );
  for (const { status, refused, detail } of contract.work_for_a_session_that_is_not_active) {
    assert.equal(status, "abandoned");
    // After a send whose end is unknown, only the list of the server can settle it.
    const { retireKey, resolve, message } = submitRefusal(
      { status: refused, message: detail },
      true
    );
    assert.deepEqual({ retireKey, resolve }, { retireKey: false, resolve: true });
    assert.doesNotMatch(message, /session is/);
  }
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
  assert.match(
    replay,
    /startSession\(\{\s*contestUid: contestId,\s*entryAttemptId: handoff\.entryAttemptId,/
  );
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
