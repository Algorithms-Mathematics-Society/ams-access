import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { workspaceAlreadyLoaded } from "../contest/team-workspace-entry.ts";
import { TEAM_WRONG_CONTEST_MESSAGE } from "../../../lib/team-lobby.ts";
import { startWaitMs } from "../contest/start-slot.ts";
import { jitteredDelayMs } from "../../../lib/retry-jitter.ts";
import { SETUP_ATTEMPT_KEY } from "./setup-authorization.ts";
import {
  SETUP_HANDOFF_KEY,
  markSetupHandoff,
  readSetupHandoff,
  clearSetupHandoff,
  createSetupHandoffValidator,
} from "./setup-handoff.ts";

const handoff = {
  contestId: "contest",
  sessionId: "session",
  entryAttemptId: "10000000-0000-4000-8000-000000000001",
};
const echo = {
  uid: "session",
  contest_uid: "contest",
  status: "active",
  entry_attempt_id: handoff.entryAttemptId,
};
function storage() {
  const values = new Map([
    [SETUP_ATTEMPT_KEY, JSON.stringify({ contestId: "contest", id: handoff.entryAttemptId })],
  ]);
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("early session creation is not a handoff; final completion survives same-window refresh", () => {
  const saved = storage();
  assert.equal(readSetupHandoff(saved, "contest", "session"), null);
  markSetupHandoff(saved, handoff);
  assert.deepEqual(readSetupHandoff(saved, "contest", "session"), handoff);
  assert.deepEqual(readSetupHandoff(saved, "contest", "session"), handoff);
  assert.equal(readSetupHandoff(saved, "other", "session"), null);
  assert.equal(readSetupHandoff(saved, "contest", "other"), null);
  saved.setItem(
    SETUP_ATTEMPT_KEY,
    JSON.stringify({ contestId: "contest", id: "10000000-0000-4000-8000-000000000002" })
  );
  assert.equal(readSetupHandoff(saved, "contest", "session"), null);
  assert.throws(() => markSetupHandoff(saved, handoff), /changed/);
});

test("malformed, unavailable and missing setup storage fail closed", () => {
  const saved = storage();
  for (const raw of ["bad", "null", "{}", JSON.stringify({ ...handoff, entryAttemptId: "bad" })]) {
    saved.setItem(SETUP_HANDOFF_KEY, raw);
    assert.equal(readSetupHandoff(saved, "contest", "session"), null);
  }
  markSetupHandoff(saved, handoff);
  saved.removeItem(SETUP_ATTEMPT_KEY);
  assert.equal(readSetupHandoff(saved, "contest", "session"), null);
  assert.throws(() => markSetupHandoff(saved, handoff));
  saved.getItem = () => {
    throw Error("blocked");
  };
  assert.equal(readSetupHandoff(saved, "contest", "session"), null);
});

test("failed clears revoke same-window reuse; only successful final marking restores it", () => {
  const saved = storage();
  markSetupHandoff(saved, handoff);
  saved.removeItem = () => {
    throw Error("blocked");
  };
  clearSetupHandoff(saved);
  assert.equal(readSetupHandoff(saved, "contest", "session"), null);
  const write = saved.setItem;
  saved.setItem = () => {
    throw Error("blocked");
  };
  assert.throws(() => markSetupHandoff(saved, handoff));
  assert.equal(readSetupHandoff(saved, "contest", "session"), null);
  saved.setItem = write;
  markSetupHandoff(saved, handoff);
  assert.deepEqual(readSetupHandoff(saved, "contest", "session"), handoff);
});

test("effect replay and paper retries share one exact nonce authorization, scoped to auth generation", async () => {
  const validate = createSetupHandoffValidator();
  let calls = 0;
  const start = async () => {
    calls++;
    return echo;
  };
  const first = validate(handoff, 1, start, () => true);
  assert.equal(
    validate(handoff, 1, start, () => true),
    first
  );
  await first;
  await validate(handoff, 1, start, () => true);
  assert.equal(calls, 1);
  await validate(handoff, 2, start, () => true);
  assert.equal(calls, 2);
});

test("failed, malformed, terminal and mismatched POST echoes never authorize or trigger retry loops", async () => {
  for (const response of [
    null,
    {},
    { ...echo, status: "terminated" },
    { ...echo, status: "submitted" },
    { ...echo, uid: "other" },
    { ...echo, contest_uid: "other" },
    { ...echo, entry_attempt_id: null },
    { ...echo, entry_attempt_id: "other" },
  ]) {
    const validate = createSetupHandoffValidator();
    let calls = 0;
    const start = async () => {
      calls++;
      return response;
    };
    await assert.rejects(validate(handoff, 1, start, () => true));
    await assert.rejects(validate(handoff, 1, start, () => true));
    assert.equal(calls, 2, "a failure is not cached: the second call re-runs the check");
  }
  await assert.rejects(
    createSetupHandoffValidator()(
      handoff,
      1,
      async () => {
        throw Error("approval denied");
      },
      () => true
    ),
    /approval denied/
  );
});

test("account or attempt changes fence authorization results before and after POST", async () => {
  let active = false;
  let calls = 0;
  const start = async () => {
    calls++;
    return echo;
  };
  await assert.rejects(
    createSetupHandoffValidator()(handoff, 1, start, () => active),
    /changed/
  );
  assert.equal(calls, 0);
  active = true;
  let complete;
  const result = createSetupHandoffValidator()(
    handoff,
    1,
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
    () => active
  );
  await tick();
  active = false;
  complete(echo);
  await assert.rejects(result, /changed/);
});

// Execute the actual effect bodies so a JSX-only guard cannot pass these tests.
const ts = createRequire(import.meta.url)("typescript");
const middleDelayMs = (attempt, options) =>
  jitteredDelayMs(attempt, { ...options, random: () => 0.5 });
const source = readFileSync(new URL("../contest/client.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
function effectContaining(fragment, bindings) {
  let effect;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes(fragment)
    )
      effect = node.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(effect, fragment);
  const js = ts.transpileModule(`const effect = ${effect};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const names = { mathBeforePaper: async () => {}, ...bindings };
  return new Function(...Object.keys(names), `${js}; return effect;`)(...Object.values(names));
}
// The loader imports through "@/", so its two pure helpers are lifted out.
const { isFirstEntry, patiently } = (() => {
  const loader = readFileSync(
    new URL("../contest/load-contest-problems.ts", import.meta.url),
    "utf8"
  );
  const module = { exports: {} };
  const js = ts.transpileModule(loader, { compilerOptions: { module: ts.ModuleKind.CommonJS } });
  new Function("require", "module", "exports", js.outputText)(
    // The middle of each wait: 1.0 s, then 1.5 s. Real draws can put two
    // retries inside the time a test allows for one.
    (name) => (name === "@/lib/retry-jitter" ? { jitteredDelayMs: middleDelayMs } : {}),
    module,
    module.exports
  );
  return module.exports;
})();
/** What the paper load reads for a session with no first-entry reply. */
const solo = () => ({
  entryReply: null,
  loadAttempt: 0,
  questions: [],
  wholePaperGoneRef: { current: false },
});

function gateFixture({ marked = true, dry = false, start, native = true, overrides = {} } = {}) {
  const saved = storage();
  if (marked) markSetupHandoff(saved, handoff);
  let generation = 1;
  let authListener;
  const calls = [];
  const context = { current: null };
  const bindings = {
    contestId: "contest",
    isDryRun: dry,
    isGatingRelaxed: () => false,
    authGeneration: () => generation,
    participantToken: () => "token",
    subscribeAuthChanges: (listener) => {
      authListener = listener;
      return () => {};
    },
    setupContextRef: context,
    setupValidatorRef: { current: createSetupHandoffValidator() },
    sessionStorage: saved,
    readSetupHandoff,
    readStoredSession: () => ({ id: "session", contest_id: "contest" }),
    leavingWorkspaceRef: { current: false },
    setLockGate: (value) => calls.push(value),
    setEntryReply() {},
    readStart: () => null,
    setSessionId() {},
    setQuestions() {},
    redirectAfterRelease: async (route) => calls.push(route),
    getOrCreateDeviceId: () => "device-1",
    sessionStartedAtRef: { current: null },
    startSession: async (input) => {
      calls.push(input);
      return start ? start() : echo;
    },
    invoke: async (command) => {
      calls.push(command);
      if (!native) throw Error("unavailable");
      return true;
    },
    window: native ? { __TAURI__: {} } : {},
    ...overrides,
  };
  return {
    saved,
    calls,
    context,
    leaving: bindings.leavingWorkspaceRef,
    effect: effectContaining("const handoff =", bindings),
    switchAccount: () => {
      generation++;
      authListener();
    },
  };
}

for (const dry of [false, true]) {
  test(`direct real contest without handoff redirects before POST/native (dry-run=${dry})`, async () => {
    const fixture = gateFixture({ marked: false, dry });
    fixture.effect();
    await tick();
    assert.deepEqual(fixture.calls, [
      "checking",
      "redirecting",
      "/session/onboarding?contestId=contest",
    ]);
    assert.equal(fixture.context.current, null);
  });
}

test("approval denial redirects before native; valid refresh POST precedes native", async () => {
  const denied = gateFixture({
    start: async () => {
      throw Error("approval denied");
    },
  });
  denied.effect();
  await tick();
  assert.ok(denied.calls.includes("/session/onboarding?contestId=contest"));
  assert.ok(!denied.calls.includes("is_lockdown_engaged"));
  for (const native of [true, false]) {
    const valid = gateFixture({ native });
    const cleanup = valid.effect();
    cleanup(); // React strict effect replay must share the in-flight POST.
    valid.effect();
    await tick();
    assert.equal(valid.calls.filter((call) => typeof call === "object").length, 1);
    assert.deepEqual(
      valid.calls.find((call) => typeof call === "object"),
      {
        contestUid: "contest",
        entryAttemptId: handoff.entryAttemptId,
        deviceFingerprint: "device-1",
      }
    );
    assert.equal(valid.calls.at(-1), "ok");
    assert.ok(valid.context.current.isCurrent());
  }
});

test("pending POST cannot apply after account switch, unmount or handoff clear", async () => {
  for (const change of ["account", "unmount", "clear"]) {
    let complete;
    const fixture = gateFixture({
      start: () =>
        new Promise((resolve) => {
          complete = resolve;
        }),
    });
    const cleanup = fixture.effect();
    await tick();
    if (change === "account") fixture.switchAccount();
    if (change === "unmount") cleanup();
    if (change === "clear") clearSetupHandoff(fixture.saved);
    complete(echo);
    await tick();
    assert.ok(!fixture.calls.includes("ok"));
    assert.ok(!fixture.calls.includes("is_lockdown_engaged"));
    assert.equal(fixture.context.current, null);
  }
});

test("paper loading and proctor acquisition effects return before any work when entry is denied", () => {
  for (const fragment of [
    "(await loadContestPaper(",
    "cameraSession.ensure()",
    '"count_monitors"',
    '"scan_processes"',
    "const leave = createFocusLeave",
  ]) {
    const effect = effectContaining(fragment, { entryReady: false });
    assert.equal(effect(), undefined, fragment);
  }
});

test("same team assignment recovery preserves live unsaved edits and assets without draft reinstall", async () => {
  const files = [{ content: "unsaved live edit" }];
  let paperReads = 0,
    draftReads = 0,
    released = 0,
    error = "prior session read failed",
    loading = true;
  const context = { isCurrent: () => true };
  const retries = { current: 2 };
  const identity = { contestId: "contest", sessionId: "session", generation: 1, label: "A" };
  const effect = effectContaining("(await loadContestPaper(", {
    ...solo(),
    entryReady: true,
    showTeamLobby: false,
    contestId: "contest",
    isDryRun: false,
    participantToken: () => "token",
    setupContextRef: { current: context },
    leavingWorkspaceRef: { current: false },
    autoLoadRetriesRef: retries,
    readStoredSession: () => ({ id: "session", contest_id: "contest" }),
    getSession: async () => ({ uid: "session", status: "active", phase: "running" }),
    unauthorizedAtRef: { current: null },
    resumeCountRef: {},
    sessionStartedAtRef: { current: null },
    desktopTeamRoom: true,
    nativeTeamUnsupported: false,
    teamProbeResult: null,
    lobbyState: { status: "team" },
    teamOwnLabel: "A",
    authGeneration: () => 1,
    loadedTeamWorkspace: { current: identity },
    workspaceAlreadyLoaded,
    setLoadError: (value) => {
      error = value;
    },
    setLoadRetryable: () => {},
    setLoading: (value) => {
      loading = value;
    },
    loadContestPaper: async () => {
      paperReads++;
      throw new Error("must not reload paper");
    },
    listDrafts: async () => {
      draftReads++;
      return [];
    },
    setQuestionFiles: () => {
      files[0].content = "older draft";
    },
    releaseCandidateQuestionAssets: () => {
      released++;
    },
  });
  const cleanup = effect();
  await tick();
  cleanup();
  assert.equal(files[0].content, "unsaved live edit");
  assert.equal(paperReads, 0);
  assert.equal(draftReads, 0);
  assert.equal(released, 0);
  assert.equal(error, null);
  assert.equal(loading, false);
  assert.equal(retries.current, 0);
});

test("unsupported native client loads no paper until the probe proves a solo contest", async () => {
  for (const result of [null, "team", "solo"]) {
    const reads = [];
    let error = null,
      retryable = null,
      loading = true;
    const effect = effectContaining("(await loadContestPaper(", {
      ...solo(),
      entryReady: true,
      showTeamLobby: false,
      contestId: "contest",
      isDryRun: false,
      participantToken: () => "token",
      setupContextRef: { current: { isCurrent: () => true } },
      leavingWorkspaceRef: { current: false },
      autoLoadRetriesRef: { current: 0 },
      readStoredSession: () => {
        reads.push("stored");
        return { id: "session", contest_id: "contest" };
      },
      getSession: async () => {
        reads.push("session");
        return { uid: "session", status: "pending", phase: "running" };
      },
      unauthorizedAtRef: { current: null },
      resumeCountRef: {},
      sessionStartedAtRef: { current: null },
      desktopTeamRoom: false,
      nativeTeamUnsupported: true,
      teamProbeResult: result,
      teamDeferPassesRef: { current: null },
      TEAM_WRONG_CONTEST_MESSAGE,
      lobbyState: { status: "loading" },
      teamOwnLabel: null,
      authGeneration: () => 1,
      setLoadError: (value) => {
        error = value;
      },
      setLoadRetryable: (value) => {
        retryable = value;
      },
      setLoading: (value) => {
        loading = value;
      },
      setLoadAttempt: () => {},
      MAX_AUTO_LOAD_RETRIES: 0,
      ProctorApiError: class extends Error {},
      loadContestPaper: async () => {
        reads.push("paper");
        return { questions: [] };
      },
    });
    const cleanup = effect();
    await tick();
    cleanup?.();
    if (result === "solo") {
      assert.deepEqual(reads, ["stored", "session"], "solo proceeds exactly as before");
      continue;
    }
    assert.deepEqual(reads, [], `${result}: nothing is read`);
    if (result === null) {
      assert.equal(loading, true, "pending keeps the boot screen");
      assert.equal(error, null);
    } else {
      assert.equal(
        error,
        "This is a team round. Team rounds need the AMS Access app on Windows, macOS or Linux. Contact your organizer."
      );
      assert.equal(retryable, false);
      assert.equal(loading, false);
    }
  }
});

function nativeLoadFixture({
  result,
  session,
  deferPasses = { current: null },
  ui = { error: null, retryable: null, loading: true, probe: "kept", round: 0, attempts: 0 },
  token = "token",
}) {
  const reads = [];
  const unauthorizedAtRef = { current: null };
  const effect = effectContaining("(await loadContestPaper(", {
    ...solo(),
    entryReady: true,
    showTeamLobby: false,
    contestId: "contest",
    isDryRun: false,
    participantToken: () => token,
    setupContextRef: { current: { isCurrent: () => true } },
    leavingWorkspaceRef: { current: false },
    autoLoadRetriesRef: { current: 0 },
    readStoredSession: () => ({ id: "session", contest_id: "contest" }),
    getSession: async () => {
      reads.push("session");
      return session();
    },
    teamDeferPassesRef: deferPasses,
    TEAM_WRONG_CONTEST_MESSAGE,
    unauthorizedAtRef,
    resumeCountRef: {},
    sessionStartedAtRef: { current: null },
    onUnauthorized: (firstAt, now) => ({ firstAt: firstAt ?? now, signedOut: false }),
    AUTH_RECHECK_MS: 0,
    redirectAfterRelease: async (route) => reads.push(route),
    desktopTeamRoom: false,
    nativeTeamUnsupported: true,
    teamProbeResult: result,
    lobbyState: { status: "loading" },
    teamOwnLabel: null,
    authGeneration: () => 1,
    setLoadError: (value) => (ui.error = value),
    setLoadRetryable: (value) => (ui.retryable = value),
    setLoading: (value) => (ui.loading = value),
    setLoadAttempt: () => ui.attempts++,
    setTeamProbe: (value) => (ui.probe = value),
    setTeamProbeRound: (update) => (ui.round = update(ui.round)),
    MAX_AUTO_LOAD_RETRIES: 0,
    ProctorApiError,
    loadContestPaper: async () => {
      reads.push("paper");
      return { questions: [] };
    },
  });
  return { effect, reads, ui };
}
class ProctorApiError extends Error {
  constructor(status) {
    super(String(status));
    this.status = status;
  }
}

test("a 401 probe lets the existing sign-in handling run but never fetches the paper", async () => {
  const unauthorized = nativeLoadFixture({
    result: "defer",
    session: () => {
      throw new ProctorApiError(401);
    },
  });
  const cleanup = unauthorized.effect();
  await tick();
  await tick();
  cleanup?.();
  assert.deepEqual(unauthorized.reads, ["session"], "getSession runs, the paper does not");
  assert.equal(
    unauthorized.ui.error,
    "Checking your sign-in. This page will retry in a few seconds."
  );
  assert.equal(unauthorized.ui.retryable, true);
  assert.equal(unauthorized.ui.probe, "kept");
});

test("a deterministic probe refusal reaches the loader's own error handling, never the paper", async () => {
  const gone = nativeLoadFixture({
    result: "defer",
    session: () => {
      throw new ProctorApiError(404);
    },
  });
  let cleanup = gone.effect();
  await tick();
  await tick();
  cleanup?.();
  assert.deepEqual(
    gone.reads,
    ["session", "/session/onboarding?contestId=contest"],
    "a missing session goes to onboarding as before; the paper is not read"
  );
  assert.equal(gone.ui.probe, "kept");

  const refused = nativeLoadFixture({
    result: "defer",
    session: () => {
      const error = new ProctorApiError(403);
      error.isPermanent = true;
      throw error;
    },
  });
  cleanup = refused.effect();
  await tick();
  await tick();
  cleanup?.();
  assert.deepEqual(refused.reads, ["session"], "getSession runs, the paper does not");
  assert.equal(
    refused.ui.error,
    "Unable to load contest. Return to your contest list and try again."
  );
  assert.equal(refused.ui.retryable, false);
  assert.equal(refused.ui.loading, false, "the boot screen does not spin forever");
});

test("a later attempt with a good session and no solo result re-probes instead of fetching", async () => {
  const later = nativeLoadFixture({
    result: "defer",
    session: () => ({ uid: "session", status: "active", phase: "running" }),
  });
  const cleanup = later.effect();
  await tick();
  await tick();
  cleanup?.();
  assert.deepEqual(later.reads, ["session"], "the paper is never fetched without a solo result");
  assert.equal(later.ui.probe, null, "the stale probe result is cleared");
  assert.equal(later.ui.round, 1, "a fresh probe is requested");
  assert.equal(later.ui.loading, true, "the boot screen stays");
  assert.equal(later.ui.error, null);
});

test("a token for another contest shows the sign-in screen and reads nothing", async () => {
  assert.equal(
    TEAM_WRONG_CONTEST_MESSAGE,
    "This sign-in is for a different contest. Sign in again with the details for this contest."
  );
  const wrong = nativeLoadFixture({
    result: "wrong-contest",
    session: () => ({ uid: "session", status: "active", phase: "running" }),
  });
  const cleanup = wrong.effect();
  await tick();
  await tick();
  cleanup?.();
  assert.deepEqual(wrong.reads, [], "neither the session nor the paper is read");
  assert.equal(wrong.ui.error, TEAM_WRONG_CONTEST_MESSAGE);
  assert.equal(wrong.ui.retryable, false);
  assert.equal(wrong.ui.loading, false);
  assert.equal(wrong.ui.probe, "kept", "no re-probe");
  assert.equal(wrong.ui.round, 0);
  assert.equal(wrong.ui.attempts, 0);
});

test("a team lobby wrong-contest status shows the sign-in screen and reads nothing (#326)", async () => {
  for (const status of ["wrong-contest", "solo"]) {
    const reads = [];
    const ui = { error: null, retryable: null, loading: true };
    const effect = effectContaining("(await loadContestPaper(", {
      ...solo(),
      entryReady: true,
      showTeamLobby: false,
      contestId: "contest",
      isDryRun: false,
      participantToken: () => "token",
      setupContextRef: { current: { isCurrent: () => true } },
      leavingWorkspaceRef: { current: false },
      autoLoadRetriesRef: { current: 0 },
      readStoredSession: () => {
        reads.push("stored");
        return { id: "session", contest_id: "contest" };
      },
      getSession: async () => {
        reads.push("session");
        return { uid: "session", status: "pending", phase: "running" };
      },
      unauthorizedAtRef: { current: null },
      resumeCountRef: {},
      sessionStartedAtRef: { current: null },
      desktopTeamRoom: true,
      nativeTeamUnsupported: false,
      teamProbeResult: null,
      teamDeferPassesRef: { current: null },
      TEAM_WRONG_CONTEST_MESSAGE,
      lobbyState: { status, board: null },
      teamOwnLabel: null,
      authGeneration: () => 1,
      setLoadError: (value) => (ui.error = value),
      setLoadRetryable: (value) => (ui.retryable = value),
      setLoading: (value) => (ui.loading = value),
      setLoadAttempt: () => {},
      MAX_AUTO_LOAD_RETRIES: 0,
      ProctorApiError,
      loadContestPaper: async () => {
        reads.push("paper");
        return { questions: [] };
      },
    });
    const cleanup = effect();
    await tick();
    await tick();
    cleanup?.();
    if (status === "solo") {
      assert.deepEqual(reads, ["stored", "session"], "a matching solo contest loads as before");
      assert.notEqual(ui.error, TEAM_WRONG_CONTEST_MESSAGE);
      continue;
    }
    assert.deepEqual(reads, [], "neither the session nor the paper is read");
    assert.equal(ui.error, TEAM_WRONG_CONTEST_MESSAGE);
    assert.equal(ui.retryable, false);
    assert.equal(ui.loading, false);
  }
});

// Evaluates a top-level `const name = <expr>` of the contest page with bindings.
function declarationValue(name, bindings) {
  let init;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === name)
      init = node.initializer.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(init, name);
  return new Function(...Object.keys(bindings), `return (${init});`)(...Object.values(bindings));
}

test("a wrong-contest lobby status never shows or renders the team lobby (#326)", () => {
  const statuses = ["loading", "team", "unpublished", "error", "solo", "wrong-contest"];
  for (const status of statuses)
    for (const loading of [true, false]) {
      const lobbyState = { status };
      const teamWorkspaceReady = status === "solo";
      const showTeamLobby = declarationValue("showTeamLobby", {
        desktopTeamRoom: true,
        teamWorkspaceReady,
        lobbyState,
      });
      const renderTeamLobby = declarationValue("renderTeamLobby", {
        showTeamLobby,
        desktopTeamRoom: true,
        lobbyState,
        loading,
      });
      const lobby = status !== "solo" && status !== "wrong-contest";
      assert.equal(showTeamLobby, lobby, `showTeamLobby for ${status}`);
      assert.equal(renderTeamLobby, lobby, `renderTeamLobby for ${status}, loading ${loading}`);
    }
  // Off the team-room desktop nothing changes.
  for (const status of statuses) {
    const lobbyState = { status };
    assert.equal(
      declarationValue("showTeamLobby", {
        desktopTeamRoom: false,
        teamWorkspaceReady: false,
        lobbyState,
      }),
      false
    );
    assert.equal(
      declarationValue("renderTeamLobby", {
        showTeamLobby: false,
        desktopTeamRoom: false,
        lobbyState,
        loading: true,
      }),
      false
    );
  }
});

const goodSession = () => ({ uid: "session", status: "active", phase: "running" });
async function runNativeLoad(options) {
  const fixture = nativeLoadFixture(options);
  const cleanup = fixture.effect();
  await tick();
  await tick();
  cleanup?.();
  return fixture;
}

test("repeated defer passes with a good session stop after 3 re-probes, never the paper", async () => {
  const deferPasses = { current: null };
  const ui = { error: null, retryable: null, loading: true, probe: "kept", round: 0, attempts: 0 };
  for (let pass = 1; pass <= 3; pass++) {
    ui.probe = "kept";
    const run = await runNativeLoad({ result: "defer", session: goodSession, deferPasses, ui });
    assert.deepEqual(run.reads, ["session"], `pass ${pass}: no paper`);
    assert.equal(ui.probe, null, `pass ${pass}: re-probes`);
    assert.equal(ui.round, pass);
    assert.equal(ui.loading, true);
    assert.equal(ui.error, null);
  }
  ui.probe = "kept";
  const capped = await runNativeLoad({ result: "defer", session: goodSession, deferPasses, ui });
  assert.deepEqual(capped.reads, ["session"], "the paper is never fetched");
  assert.equal(ui.probe, "kept", "no fourth re-probe");
  assert.equal(ui.round, 3);
  assert.equal(
    ui.error,
    "This contest could not be opened. Return to your contest list and try again."
  );
  assert.equal(ui.retryable, false);
  assert.equal(ui.loading, false);
});

test("a team result, or another identity, starts the defer streak again", async () => {
  for (const reset of ["team", "token"]) {
    const deferPasses = { current: null };
    const ui = {
      error: null,
      retryable: null,
      loading: true,
      probe: "kept",
      round: 0,
      attempts: 0,
    };
    for (let pass = 1; pass <= 3; pass++)
      await runNativeLoad({ result: "defer", session: goodSession, deferPasses, ui });
    assert.equal(ui.round, 3);
    if (reset === "team") {
      await runNativeLoad({ result: "team", session: goodSession, deferPasses, ui });
      ui.error = null;
      ui.loading = true;
      await runNativeLoad({ result: "defer", session: goodSession, deferPasses, ui });
    } else {
      await runNativeLoad({
        result: "defer",
        session: goodSession,
        deferPasses,
        ui,
        token: "other",
      });
    }
    assert.equal(ui.round, 4, `${reset}: the streak restarts, so the pass re-probes`);
    assert.equal(ui.error, null);
    assert.equal(ui.loading, true);
  }
});

test("the paper-load 409 says which of the two states refused it", () => {
  const flat = source.replace(/\/\/[^\n]*/g, "").replace(/\s+/g, " ");
  assert.match(
    flat,
    /error\.status === 409\) \{ failRetryable\( TEAM_CHOOSING_DETAIL\.test\(error\.message\) \? TEAM_CHOOSING_MESSAGE : "The contest has not started yet\./
  );
  // The ended-contest 409 still wins: it is checked before this branch.
  assert.ok(
    flat.indexOf('livePhase === "ended"') < flat.indexOf("TEAM_CHOOSING_DETAIL.test"),
    "the ended-contest 409 must stay ahead of the team-choosing one"
  );
});

test("only the wrong-contest load error exits to sign-in; other exits are unchanged", () => {
  const flat = source.replace(/\s+/g, " ");
  assert.match(
    flat,
    /if \(loadError && !showTeamLobby\) \{ return \( <ContestLoadErrorScreen loadError=\{loadError\} router=\{router\} exitTo=\{loadError === TEAM_WRONG_CONTEST_MESSAGE \? "\/login" : undefined\} onRetry=\{/
  );
  // Retry keeps the failed redirect target; Exit never re-enters setup.
  assert.match(
    flat,
    /onRetry=\{\(\) => void redirectAfterRelease\(pendingRedirect\)\} exitTo=\{pendingRedirect\.startsWith\("\/session\/"\) \? "\/home" : pendingRedirect\} \/>/
  );
  assert.equal(flat.split("exitTo=").length - 1, 2, "no other screen gained an exit target");
});

// ── the first seconds of a solo contest ───────────────────────────────────

const LOBBY_UNKNOWN = { board: null, status: "loading" };
const firstReply = {
  ...echo,
  phase: "running",
  resume_count: 0,
  started_at: "2026-12-23T10:00:07.000Z",
  server_time: "2026-12-23T10:00:07.050Z",
};
/** The gate at the start of a contest. Times are ms after the start. */
function startFixture({ turnAt = 7_000, solo: known = true, answers = [firstReply] } = {}) {
  const clock = { now: 0 };
  const ui = { reply: null, lobby: null, wait: null, waits: [] };
  const lastReplyRef = { current: null };
  let resume = null;
  const fixture = gateFixture({
    start: async () => {
      const answer = answers.length > 1 ? answers.shift() : answers[0];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    overrides: {
      LOBBY_UNKNOWN,
      lastReplyRef,
      readStart: () => ({ contestId: "contest", turnAt, solo: known }),
      startWaitMs,
      serverNow: () => clock.now,
      isFirstEntry,
      sessionStartedAtRef: { current: null },
      patiently,
      setEntryReply: (value) => (ui.reply = value),
      setLobbyState: (value) => (ui.lobby = value),
      setPaperWait: (value) => (ui.wait = value),
      setTimeout: (run, ms) => {
        ui.waits.push(ms);
        resume = () => {
          clock.now += ms;
          run();
        };
      },
    },
  });
  const posts = () => fixture.calls.filter((call) => typeof call === "object").length;
  return { ...fixture, ui, lastReplyRef, posts, wake: () => resume() };
}

test("a solo candidate sends nothing before their own moment, and the screen says why", async () => {
  const f = startFixture();
  f.effect();
  await tick();
  assert.deepEqual(f.ui.waits, [7_000]);
  assert.deepEqual(f.ui.wait, { progress: null }, "the waiting copy is on screen");
  assert.equal(f.posts(), 0);
  assert.ok(!f.calls.includes("is_lockdown_engaged"));
  f.wake();
  await tick();
  assert.equal(f.posts(), 1);
  assert.equal(f.calls.at(-1), "ok");
  assert.ok(f.calls.indexOf("is_lockdown_engaged") > 1, "protection is checked after the wait");
  // The reply stands in for the session read and the team check.
  assert.equal(f.ui.reply, firstReply);
  assert.equal(f.ui.lobby.status, "solo");
  assert.equal(f.lastReplyRef.current.live, firstReply);
});

test("the network drops during the wait: the entry is repeated in place, never back to setup", async () => {
  const lost = Object.assign(new Error("unreachable"), { status: 0 });
  const f = startFixture({ answers: [lost, lost, firstReply] });
  f.effect();
  await tick();
  f.wake();
  await tick();
  assert.equal(f.posts(), 1);
  assert.equal(f.ui.wait.progress.trouble, "offline");
  for (const sent of [2, 3]) {
    await new Promise((resolve) => setTimeout(resolve, sent === 2 ? 1600 : 2600));
    assert.equal(f.posts(), sent);
  }
  await tick();
  assert.equal(f.calls.at(-1), "ok");
  assert.ok(!f.calls.some((call) => String(call).includes("onboarding")));
});

test("leaving, signing out or closing during the wait sends nothing afterwards", async () => {
  for (const change of ["leave", "account", "unmount"]) {
    const f = startFixture();
    const cleanup = f.effect();
    await tick();
    if (change === "leave") f.leaving.current = true;
    if (change === "account") f.switchAccount();
    if (change === "unmount") cleanup();
    f.wake();
    await tick();
    assert.equal(f.posts(), 0, change);
    assert.ok(!f.calls.includes("ok"), change);
  }
});

test("a restart in the middle of a contest enters at once and keeps every check", async () => {
  const returning = { ...firstReply, server_time: "2026-12-23T11:10:00.000Z" };
  const f = startFixture({ turnAt: -4_000_000, answers: [returning] });
  f.effect();
  await tick();
  assert.deepEqual(f.ui.waits, []);
  assert.equal(f.calls.at(-1), "ok");
  assert.equal(f.ui.reply, null, "the session read and the team check stay");
  assert.equal(f.ui.lobby, null);
});

test("a round not known to be solo enters at once, and its refusal goes back to setup as before", async () => {
  const f = startFixture({ solo: false });
  f.effect();
  await tick();
  assert.deepEqual(f.ui.waits, []);
  assert.equal(f.posts(), 1);
  assert.equal(f.ui.reply, null);
  const busy = startFixture({
    solo: false,
    answers: [Object.assign(new Error("busy"), { status: 503 })],
  });
  busy.effect();
  await tick();
  assert.equal(busy.posts(), 1);
  assert.equal(busy.calls.at(-1), "/session/onboarding?contestId=contest");
});

test("the team check is skipped only while a first solo entry stands", () => {
  for (const entryReply of [firstReply, null]) {
    let checks = 0;
    let session = null;
    effectContaining("createTeamLobbyController({", {
      setEnteredTeamPart() {},
      desktopTeamRoom: true,
      entryReply,
      contestId: "contest",
      readStoredSession: () => ({ id: "session", contest_id: "contest" }),
      setSessionId: (id) => (session = id),
      authGeneration: () => 1,
      participantToken: () => "token",
      createTeamLobbyController: () => {
        checks++;
        return { stop() {}, refresh() {} };
      },
      API_URL: "",
      authHeaders: () => ({}),
      lobbyController: { current: null },
      subscribeAuthChanges: () => () => {},
      document: { addEventListener() {}, removeEventListener() {} },
    })();
    assert.equal(checks, entryReply ? 0 : 1);
    assert.equal(session, "session", "the session is known to the room either way");
  }
});

/** The paper load up to its first paper request, whose answer is `whole`. */
function paperFixture(overrides) {
  const reads = [];
  const ui = { reply: "kept", lobby: null, error: null };
  const wholePaperGoneRef = { current: false };
  const context = { isCurrent: () => true };
  const run = effectContaining("(await loadContestPaper(", {
    ...solo(),
    entryReady: true,
    showTeamLobby: false,
    contestId: "contest",
    isDryRun: false,
    participantToken: () => "token",
    setupContextRef: { current: context },
    leavingWorkspaceRef: { current: false },
    autoLoadRetriesRef: { current: 0 },
    MAX_AUTO_LOAD_RETRIES: 0,
    patiently: (read) => read(),
    PAPER_OUTDATED: -1,
    statementRevisionRef: { current: null },
    readStoredSession: () => ({ id: "session", contest_id: "contest" }),
    getSession: async () => {
      reads.push("session");
      return firstReply;
    },
    unauthorizedAtRef: { current: null },
    resumeCountRef: {},
    sessionStartedAtRef: { current: null },
    desktopTeamRoom: true,
    nativeTeamUnsupported: false,
    teamProbeResult: null,
    lobbyState: { status: "solo" },
    teamOwnLabel: null,
    authGeneration: () => 1,
    readStart: () => null,
    startWaitMs,
    serverNow: () => 0,
    setPaperWait() {},
    wholePaperGoneRef,
    LOBBY_UNKNOWN,
    setEntryReply: (value) => (ui.reply = value),
    setLobbyState: (value) => (ui.lobby = value),
    setLoadError: (value) => (ui.error = value),
    setLoadRetryable() {},
    setLoading() {},
    ProctorApiError,
    loadWholePaper: async () => {
      reads.push("paper");
      return null;
    },
    listDrafts: async () => [],
    loadContestPaper: async () => {
      reads.push("index and problems");
      throw new Error("far enough");
    },
    ...overrides,
  });
  return { run, reads, ui, wholePaperGoneRef };
}

test("a first solo entry asks for the paper and nothing before it", async () => {
  const f = paperFixture({ entryReply: firstReply });
  f.run();
  await tick();
  assert.deepEqual(f.reads, ["paper"]);
  // The route was missing, so nothing has proved a solo round: check it now.
  assert.equal(f.ui.reply, null);
  assert.equal(f.ui.lobby, LOBBY_UNKNOWN);
  assert.equal(f.wholePaperGoneRef.current, true);
  assert.equal(f.ui.error, null, "the entry screen stays up");
});

test("once checked, an older server is read the old way and not asked again", async () => {
  const f = paperFixture({ wholePaperGoneRef: { current: true } });
  f.run();
  await tick();
  assert.deepEqual(f.reads, ["session", "index and problems"]);
  const resumed = paperFixture({});
  resumed.run();
  await tick();
  assert.deepEqual(resumed.reads, ["session", "paper", "index and problems"]);
});

test("corrections, closed contests and team rounds never ask for the whole paper", async () => {
  for (const [name, over, reads] of [
    [
      "correction",
      {
        entryReply: firstReply,
        loadAttempt: 1,
        questions: [{ id: "A" }],
        contest: { id: "contest" },
      },
      ["session", "index and problems"],
    ],
    [
      "not running",
      {
        getSession: async () => ({ ...firstReply, phase: "verification" }),
      },
      ["index and problems"],
    ],
    [
      "team",
      {
        lobbyState: { status: "team" },
        teamOwnLabel: "A",
        loadedTeamWorkspace: { current: null },
        workspaceAlreadyLoaded,
        teamWorkspaceLabels: () => ["A"],
      },
      ["session", "index and problems"],
    ],
  ]) {
    const f = paperFixture(over);
    f.run();
    await tick();
    assert.deepEqual(f.reads, reads, name);
  }
});
