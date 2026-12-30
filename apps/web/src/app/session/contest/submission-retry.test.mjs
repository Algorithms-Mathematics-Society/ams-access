import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { attemptLimitError } from "./attempt-limits.ts";
import { endReached } from "./session-clock.ts";
import { toAttemptRecords } from "./attempt-adapter.ts";
import {
  submitRefusal,
  submitRetryDelayMs,
  rateLimitWait,
  isSubmitReceipt,
  keptKeyIsOld,
  uncertainRowPresent,
  earlierRowsNotice,
  SUBMIT_NOT_COUNTED_MESSAGE,
  SUBMIT_NOT_STORED_MESSAGE,
  SUBMIT_UNKNOWN_MESSAGE,
  SUBMIT_STALE_CONFIRM_MESSAGE,
  editorNote,
  heldKeyMessage,
  readRetryRecord,
  replayDiffers,
  keptRetryRecord,
  replayArmed,
  sendableDraft,
  shownOutcome,
  submitMessageStatus,
  SUBMIT_SWITCHED_MESSAGE,
  SUBMIT_EARLIER_SETTLED_MESSAGE,
  isUiBlockingPending,
  signInCheckMessage,
} from "./submission-state.ts";
import { deriveSubmitButton } from "./submit-button.ts";
import { classifyRunPollError, RUN_GONE_LABEL, RUN_GONE_MESSAGE } from "./run-poll-refusal.ts";
import { workspaceFromFiles } from "./source-workspace.ts";
import vm from "node:vm";
import { createRetryStore, makeRoom } from "./retry-store.ts";
import { write as writeAnswerBuffer } from "./answer-buffer.ts";
import { DraftSync } from "./draft-sync.ts";
import * as api from "../../../lib/proctor-api.ts";

const client = roomSource();
const start = client.indexOf("  async function handleSubmitSolution()");
const end = client.indexOf("  // Exit teardown:", start);
assert.ok(start >= 0 && end > start);
const draftStart = client.indexOf("  function activeDraftSnapshot()");
const draftEnd = client.indexOf("  // `casesOverride`", draftStart);
assert.ok(draftStart >= 0 && draftEnd > draftStart);
const handler = ts.transpileModule(client.slice(draftStart, draftEnd) + client.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function fixture(shared = { accepted: new Map(), posts: [], store: new Map(), nextKey: 0 }) {
  const { accepted, posts } = shared;
  const state = {
    desktopTeamRoom: false,
    questions: [{ id: "A" }, { id: "B" }],
    activeQ: 0,
    sessionId: "session-1",
    editorFiles: [{ id: "main", content: "answer one" }],
    activeFileId: "main",
    selectedLanguage: "cpp17",
    questionEntrypoints: {},
    latestActiveDraftRef: { current: null },
    submitInFlightRef: { current: false },
    submitPressRef: { current: 0 },
    submissionRefreshRef: {
      current: { active: true, sessionId: "session-1", accepted: new Map() },
    },
    allSubmissionsList: [],
    setAllSubmissionsList: (update) => {
      state.allSubmissionsList = update(state.allSubmissionsList);
    },
    setTestResults: () => {},
    setResultSelections: () => {},
    toAttemptRecords,
    submitRefusal,
    endReached,
    clock: { endsAtMs: null, phase: "running" },
    submitRetryDelayMs,
    rateLimitWait,
    isSubmitReceipt,
    keptKeyIsOld,
    uncertainRowPresent,
    earlierRowsNotice,
    earlierRowsShownRef: { current: {} },
    submittedSources: {},
    SUBMIT_UNKNOWN_MESSAGE,
    // Timers are injected: the replay after a bare 503 waits, and a test that
    // does not hold the timer lets it fire at once.
    delays: [],
    setTimeout: (fn, ms) => {
      state.delays.push(ms);
      fn();
      return 0;
    },
    activeProblemRef: { current: "A" },
    staleReplayConfirmedRef: { current: null },
    // The rendered armed state: the handler reads it from its render's closure.
    armedReplay: null,
    readRetryRecord,
    replayDiffers,
    sendableDraft,
    SUBMIT_SWITCHED_MESSAGE,
    SUBMIT_EARLIER_SETTLED_MESSAGE,
    signInCheckMessage,
    // The problems whose latest code the device refused to store.
    unsavedOnDeviceRef: { current: [] },
    // The room's 401 handling (the heartbeat's AUTH-1 recheck and exit).
    authRefused: [],
    authRefusedRef: {
      current: (caught) => {
        state.authRefused.push(caught);
      },
    },
    // The one-second guard after an announcement is timed on this clock, not
    // the server's (review round 5, F4). By default it follows the test clock.
    performance: { now: () => shared.perf ?? state.serverNow() },
    setArmedReplay: (label) => {
      state.armedReplay = typeof label === "function" ? label(state.armedReplay) : label;
    },
    SUBMIT_STALE_CONFIRM_MESSAGE,
    editorNote,
    heldKeyMessage,
    SUBMIT_SETTLE_MS: 5 * 60_000,
    SUBMISSION_HISTORY_LIMIT: 200,
    // The server clock, and the per-problem history read the handler uses to
    // settle a key whose earlier send has an unknown outcome (V-02).
    // A test that does not set the clock gets one that moves on a little at
    // every read, as presses by a person are apart in time.
    serverNow: () => shared.now ?? (shared.clock = (shared.clock ?? Date.now()) + 1100),
    listMySubmissions: async () => {
      throw new Error("history unavailable");
    },
    exitInFlightRef: { current: false },
    submitKeyRef: { current: null },
    acknowledgedSubmitKeysRef: { current: {} },
    toLanguageId: (value) => value,
    attemptLimitError,
    workspaceFromFiles: () => {
      throw new Error("legacy fixture must not enter multi-file path");
    },
    newIdempotencyKey: () => `key-${++shared.nextKey}`,
    localStorage: {
      getItem: (key) => shared.store.get(key) ?? null,
      setItem: (key, value) => shared.store.set(key, String(value)),
      removeItem: (key) => shared.store.delete(key),
    },
    setIsSubmitting: () => {},
    setSubmittingFor: () => {},
    setSubmissionError: (error, _clearOnRun, outcome = "failed") => {
      state.error = error;
      state.outcome = outcome;
    },
    setSubmittedSources: (update) => {
      state.sources = update(state.sources ?? {});
      state.submittedSources = state.sources;
    },
    ProctorApiError: class extends Error {},
    fetchSubmissions: async () => {},
    loseResponse: true,
    submitSolution: async (sessionId, payload) => {
      posts.push({ sessionId, ...payload });
      const existing = accepted.get(payload.idempotencyKey);
      if (existing) return existing;
      const created = {
        uid: `attempt-${accepted.size + 1}`,
        ...payload,
        problem_label: payload.problemLabel,
        status: "queued",
        created_at: new Date().toISOString(),
        testcases: [],
      };
      accepted.set(payload.idempotencyKey, created);
      if (state.loseResponse) {
        state.loseResponse = false;
        throw new Error("Response lost");
      }
      return created;
    },
  };
  // What a reload keeps and a restarted app does not (`shared.window`).
  shared.window ??= new Map();
  state.retryStore = createRetryStore(
    () => state.localStorage,
    () => ({
      getItem: (key) => shared.window.get(key) ?? null,
      setItem: (key, value) => shared.window.set(key, String(value)),
      removeItem: (key) => shared.window.delete(key),
    })
  );
  // Recreate the render's closure while keeping React-like refs across calls.
  const submit = () =>
    new Function(...Object.keys(state), `${handler}; return handleSubmitSolution();`)(
      ...Object.values(state)
    );
  return { state, posts, accepted, submit, shared };
}

test("accepted submission with a lost response retries the same key without duplicating", async () => {
  const f = fixture();
  await f.submit();
  assert.equal(f.state.error, "Response lost");
  await f.submit();
  assert.equal(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
  assert.equal(f.accepted.size, 1);
  assert.equal(f.state.submitKeyRef.current, null);
  assert.match(f.state.error, /Confirmed an earlier submission request/);
  await f.submit();
  assert.equal(f.accepted.size, 2, "a new acknowledged click is a new attempt");
});

test("accepted receipt stays visible while the post-submit history request stalls", async () => {
  const f = fixture();
  f.state.loseResponse = false;
  const history = deferred();
  f.state.fetchSubmissions = () => history.promise;
  const pending = f.submit();
  await Promise.resolve();
  assert.equal(f.state.allSubmissionsList[0].status, "QUEUED");
  assert.equal(f.state.allSubmissionsList[0].problem_id, "A");
  assert.equal(f.state.submissionRefreshRef.current.accepted.size, 1);
  history.resolve();
  await pending;
});

test("late Submit errors stay with the initiating question and session", () => {
  const start = client.indexOf("  const [submissionErrors, setSubmissionErrors]");
  const end = client.indexOf("  // Timer expiry", start);
  assert.ok(start >= 0 && end > start);
  const code = ts.transpileModule(client.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let errors = {};
  const useState = () => [
    errors,
    (update) => {
      errors = update(errors);
    },
  ];
  const render = (key) =>
    new Function(
      "useState",
      "runQuestionKey",
      `${code}; return { error: submissionError, setError: setSubmissionError };`
    )(useState, key);
  const original = render("session-1:A");
  assert.equal(render("session-1:B").error, null);
  original.setError("Connection lost");
  assert.equal(render("session-1:B").error, null);
  assert.equal(render("session-2:A").error, null);
  assert.equal(render("session-1:A").error, "Connection lost");
  render("session-1:B").setError(null);
  assert.equal(render("session-1:A").error, "Connection lost");
  render("session-1:A").setError(null);
  assert.equal(render("session-1:A").error, null);
});

test("accepted submission with a lost response survives a remount without a second attempt", async () => {
  const first = fixture();
  await first.submit();
  assert.equal(first.accepted.size, 1);
  const resumed = fixture(first.shared);
  resumed.state.loseResponse = false;
  await resumed.submit();
  assert.equal(resumed.posts[0].idempotencyKey, resumed.posts[1].idempotencyKey);
  assert.equal(resumed.accepted.size, 1);
  assert.match(resumed.state.error, /Confirmed an earlier submission request/);
});

test("a remount into another session cannot reuse the previous session's retry key", async () => {
  const first = fixture();
  await first.submit();
  const otherSession = fixture(first.shared);
  otherSession.state.sessionId = "session-2";
  otherSession.state.loseResponse = false;
  await otherSession.submit();
  assert.notEqual(first.posts[0].idempotencyKey, first.posts[1].idempotencyKey);
  assert.equal(first.accepted.size, 2);
});

/** The device's disk is full, and the server lists what it accepted. */
function full(f) {
  f.state.localStorage.setItem = () => {
    throw new Error("quota");
  };
  f.lists = 0;
  f.state.listMySubmissions = async (_session, label) => {
    f.lists++;
    return [...f.accepted.values()].filter((row) => row.problem_label === label);
  };
  return f;
}
const later = async (f, press = f.submit) => {
  f.shared.perf = (f.shared.perf ?? 0) + 5000;
  await press();
};

test("a full device submits, and the next press is a new attempt", async () => {
  const f = full(fixture());
  f.state.loseResponse = false;
  await later(f);
  assert.equal(f.state.error, null);
  assert.equal(f.accepted.size, 1);
  assert.equal(f.shared.window.size, 0, "answered: nothing is kept");
  await later(f);
  assert.equal(f.accepted.size, 2);
  assert.notEqual(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
  assert.equal(f.lists, 1, "the earlier submissions are looked up once");
});

test("a full device repeats an unanswered submission with its own key", async () => {
  const f = full(fixture());
  await later(f);
  assert.equal(f.state.error, "Response lost");
  await later(f);
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
  assert.equal(f.accepted.size, 1);
  assert.match(f.state.error, /Confirmed an earlier submission request/);
});

test("on a full device two problems keep their own keys, in the window or in memory", async () => {
  for (const window of [true, false]) {
    const f = full(fixture());
    if (!window)
      f.shared.window.set = () => {
        throw new Error("quota");
      };
    await later(f);
    f.state.activeQ = 1;
    f.state.activeProblemRef.current = "B";
    f.state.loseResponse = true;
    await later(f);
    f.state.activeQ = 0;
    f.state.activeProblemRef.current = "A";
    await later(f);
    f.state.activeQ = 1;
    f.state.activeProblemRef.current = "B";
    await later(f);
    assert.deepEqual(
      f.posts.map((post) => post.problemLabel),
      ["A", "B", "A", "B"]
    );
    assert.equal(f.posts[0].idempotencyKey, f.posts[2].idempotencyKey);
    assert.equal(f.posts[1].idempotencyKey, f.posts[3].idempotencyKey);
    assert.equal(f.accepted.size, 2);
  }
});

test("a full device keeps the key across a reload", async () => {
  const f = full(fixture());
  await later(f);
  const reloaded = full(fixture(f.shared));
  reloaded.state.loseResponse = false;
  assert.equal(f.posts.length, 1, "a reload sends nothing by itself");
  await later(reloaded);
  assert.equal(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
  assert.equal(f.accepted.size, 1);
});

test("after a restart a full device points out the server's submission before a second one", async () => {
  const f = full(fixture());
  await later(f);
  f.shared.window = undefined;
  const restarted = full(fixture(f.shared));
  restarted.state.loseResponse = false;
  await later(restarted);
  assert.equal(f.posts.length, 1, "nothing was sent");
  assert.match(
    restarted.state.error,
    /already has a submission of this problem from .*press Submit again/
  );
  await restarted.submit();
  assert.equal(f.posts.length, 1, "nor by a double click");
  await later(restarted);
  assert.equal(f.posts.length, 2, "a later press is the candidate's decision");
  assert.equal(f.accepted.size, 2);
});

test("a full device says so when the earlier submissions cannot be read, and then submits", async () => {
  const f = full(fixture());
  f.state.loseResponse = false;
  f.state.listMySubmissions = async () => {
    throw new Error("offline");
  };
  await later(f);
  assert.equal(f.posts.length, 0);
  assert.match(f.state.error, /could not be read from the exam server/);
  await later(f);
  assert.equal(f.accepted.size, 1);
});

test("a problem left while a full device looks up its submissions sends nothing", async () => {
  const f = full(fixture());
  f.state.listMySubmissions = async () => {
    f.state.activeProblemRef.current = "B";
    return [];
  };
  await later(f);
  assert.equal(f.posts.length, 0);
  assert.equal(f.state.error, SUBMIT_SWITCHED_MESSAGE);
  assert.equal(f.shared.window.size, 0);
});

test("a device with room never looks up earlier submissions", async () => {
  const f = fixture();
  f.state.loseResponse = false;
  f.state.listMySubmissions = async () => assert.fail("no lookup");
  await f.submit();
  assert.equal(f.accepted.size, 1);
  assert.equal(earlierRowsNotice([], "A", {}), null);
  const row = {
    uid: "1",
    problem_label: "A",
    status: "failed",
    created_at: "2026-12-23T10:00:00Z",
  };
  assert.equal(earlierRowsNotice([row], "A", {}), null, "a failed one was not counted");
});

test("making room removes only settled records, never code", () => {
  const values = {
    "ams_finished_contest:p:c": JSON.stringify({ id: "old" }),
    "ams_pending_submission:live:A": JSON.stringify({ acknowledged: true }),
    "ams_pending_submission:old:A": JSON.stringify({ idempotencyKey: "k", source: "code" }),
    "ams_contest_marks:old": "[]",
    "ams_contest_marks:live": "[]",
    "ams_contest_ack:old:1": "1",
    "ams_contest_answer_records:old:A": "{}",
    "ams_contest_answer_records:live:A": "{}",
    "ams_contest_answer_buffer:live:A": "code",
  };
  const store = Object.create({
    getItem: (key) => values[key] ?? null,
    removeItem(key) {
      delete values[key];
      delete store[key];
    },
  });
  Object.assign(store, values);
  makeRoom(store);
  assert.deepEqual(Object.keys(values), [
    "ams_finished_contest:p:c",
    "ams_pending_submission:old:A",
    "ams_contest_marks:live",
    "ams_contest_answer_records:live:A",
    "ams_contest_answer_buffer:live:A",
  ]);
  // The records of code still on the device stay with it.
  Object.assign(store, {
    "ams_contest_answer_buffer:old:A": "code",
    "ams_contest_answer_records:old:A": "{}",
  });
  values["ams_contest_answer_records:old:A"] = "{}";
  makeRoom(store);
  assert.ok("ams_contest_answer_records:old:A" in values);
});

test("a record that fits once room is made is kept on the disk", () => {
  const disk = new Map([
    ["ams_pending_submission:s:A", JSON.stringify({ idempotencyKey: "settled" })],
  ]);
  const store = createRetryStore(
    () => ({
      getItem: (key) => disk.get(key) ?? null,
      setItem: (key, value) => {
        if (disk.size) throw new Error("quota");
        disk.set(key, value);
      },
      removeItem: (key) => disk.delete(key),
    }),
    () => {
      throw new Error("no window storage");
    }
  );
  const record = JSON.stringify({ idempotencyKey: "new" });
  assert.equal(store.setItem("ams_pending_submission:s:A", record), true);
  assert.equal(disk.get("ams_pending_submission:s:A"), record);
  assert.equal(store.setItem("ams_pending_submission:s:B", record), false);
  assert.equal(store.getItem("ams_pending_submission:s:B"), record);
});

test("an unreadable pending retry record blocks POST even when writing is available", async () => {
  const first = fixture();
  await first.submit();
  const resumed = fixture(first.shared);
  resumed.state.localStorage.getItem = () => {
    throw new Error("read blocked");
  };
  await resumed.submit();
  assert.equal(resumed.posts.length, 1);
  assert.equal(resumed.accepted.size, 1);
  assert.match(resumed.state.error, /Could not read the submission retry record/);
});

test("failed retry-record deletion leaves an acknowledged tombstone and preserves new clicks", async () => {
  const f = fixture();
  f.state.loseResponse = false;
  f.state.localStorage.removeItem = () => {
    throw new Error("blocked");
  };
  await f.submit();
  assert.equal(f.state.error, null);
  assert.deepEqual(JSON.parse(f.shared.store.get("ams_pending_submission:session-1:A")), {
    acknowledged: true,
  });
  await f.submit();
  assert.notEqual(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
  assert.equal(f.accepted.size, 2);

  const resumed = fixture(f.shared);
  resumed.state.loseResponse = false;
  resumed.state.localStorage.removeItem = f.state.localStorage.removeItem;
  await resumed.submit();
  assert.equal(f.accepted.size, 3, "an acknowledged record must not suppress a new click");
  assert.notEqual(f.posts[1].idempotencyKey, f.posts[2].idempotencyKey);
});

test("if deletion and tombstone both fail, restart conservatively replays the old attempt", async () => {
  const first = fixture();
  first.state.loseResponse = false;
  first.state.localStorage.removeItem = () => {
    throw new Error("blocked");
  };
  const submit = first.state.submitSolution;
  first.state.submitSolution = async (...args) => {
    const result = await submit(...args);
    first.state.localStorage.setItem = () => {
      throw new Error("blocked");
    };
    return result;
  };
  await first.submit();
  assert.match(first.state.error, /Submission accepted, but this device could not clear/);

  first.shared.window = undefined;
  const resumed = fixture(first.shared);
  resumed.state.loseResponse = false;
  await resumed.submit();
  assert.equal(resumed.accepted.size, 1);
  assert.equal(resumed.posts[0].idempotencyKey, resumed.posts[1].idempotencyKey);
  assert.match(resumed.state.error, /Confirmed an earlier submission request/);
});

test("failed cleanup on A, then B, still permits a new same-source A attempt", async () => {
  const f = fixture();
  f.state.loseResponse = false;
  f.state.localStorage.removeItem = () => {
    throw new Error("blocked");
  };
  await f.submit();
  f.state.activeQ = 1;
  await f.submit();
  f.state.activeQ = 0;
  await f.submit();
  assert.equal(f.accepted.size, 3);
  assert.notEqual(f.posts[0].idempotencyKey, f.posts[2].idempotencyKey);
});

for (const dimension of ["source", "problem", "language", "session"]) {
  test(`an unconfirmed attempt handles changed ${dimension} without losing its request`, async () => {
    const f = fixture();
    await f.submit();
    if (dimension === "source") f.state.editorFiles = [{ id: "main", content: "answer two" }];
    if (dimension === "problem") f.state.activeQ = 1;
    if (dimension === "language") f.state.selectedLanguage = "python3";
    if (dimension === "session") f.state.sessionId = "session-2";
    await f.submit();
    if (dimension === "source" || dimension === "language") {
      // The first press only says the earlier code will be re-sent.
      assert.equal(f.posts.length, 1);
      assert.equal(f.state.error, SUBMIT_STALE_CONFIRM_MESSAGE);
      await f.submit();
      assert.equal(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
      assert.equal(f.posts[1].source, f.posts[0].source);
      assert.equal(f.posts[1].language, f.posts[0].language);
      assert.equal(f.accepted.size, 1);
      await f.submit();
      assert.notEqual(f.posts[1].idempotencyKey, f.posts[2].idempotencyKey);
      assert.equal(f.accepted.size, 2);
    } else {
      assert.notEqual(f.posts[0].idempotencyKey, f.posts[1].idempotencyKey);
      assert.equal(f.accepted.size, 2);
    }
    assert.deepEqual(f.state.sources["attempt-2"], {
      source: f.posts.at(-1).source,
      language: f.posts.at(-1).language,
    });
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("rapid double submit is blocked and captured payload survives navigation during POST", async () => {
  const f = fixture();
  const gate = deferred();
  const original = f.state.submitSolution;
  f.state.loseResponse = false;
  f.state.submitSolution = async (...args) => {
    await gate.promise;
    return original(...args);
  };
  const pending = f.submit();
  f.state.activeQ = 1;
  f.state.editorFiles = [{ id: "main", content: "different answer" }];
  await f.submit();
  gate.resolve();
  await pending;
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].problemLabel, "A");
  assert.equal(f.posts[0].source, "answer one");
});

test("history refresh does not hold acceptance guard or clear a newer POST guard", async () => {
  const f = fixture();
  f.state.loseResponse = false;
  const history = deferred();
  const secondPost = deferred();
  f.state.fetchSubmissions = () => history.promise;
  const first = f.submit();
  await Promise.resolve();
  assert.equal(f.state.submitInFlightRef.current, false);
  const original = f.state.submitSolution;
  f.state.submitSolution = async (...args) => {
    await secondPost.promise;
    return original(...args);
  };
  const second = f.submit();
  assert.equal(f.state.submitInFlightRef.current, true);
  history.resolve();
  await first;
  assert.equal(f.state.submitInFlightRef.current, true);
  secondPost.resolve();
  await second;
  assert.equal(f.state.submitInFlightRef.current, false);
});

test("a finishing session cannot start another submission", async () => {
  const f = fixture();
  f.state.exitInFlightRef.current = true;
  await f.submit();
  assert.equal(f.posts.length, 0);
});

test("a failed final Run poll cannot time out a newer visit", async () => {
  const start = client.indexOf("  async function pollRun(");
  const end = client.indexOf("\n  // Recheck the pane", start);
  assert.ok(start >= 0 && end > start);
  const code = ts.transpileModule(client.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let rejectRun;
  let polls = 0;
  const writes = [];
  const context = {
    runVisitRef: { current: 1 },
    classifyRunPollError,
    jittered: (ms) => ms,
    RUN_GONE_LABEL,
    RUN_GONE_MESSAGE,
    authRefusedRef: { current: () => {} },
    signInCheckMessage: () => "sign-in",
    setTimeout: (callback) => callback(),
    getRun: () => {
      polls++;
      return new Promise((_resolve, reject) => {
        rejectRun = reject;
      });
    },
    setIsRunning: (value) => writes.push(["running", value]),
    patchRun: (mode, value) => writes.push([mode, value]),
  };
  const poll = new Function(...Object.keys(context), `${code}; return pollRun;`)(
    ...Object.values(context)
  );
  const pending = poll("all", "session", "attempt", 1, [0]);
  await Promise.resolve();
  assert.equal(polls, 1);
  context.runVisitRef.current = 2; // a new run/session invalidates the old poll
  rejectRun(new Error("connection lost"));
  await pending;
  assert.deepEqual(writes, []);
});

// The poll's refusal handling, driven through the real function text.
async function pollWith(error, delays = [0, 0, 0], unsaved = null) {
  const start = client.indexOf("  async function pollRun(");
  const end = client.indexOf("\n  // Recheck the pane", start);
  const code = ts.transpileModule(client.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const writes = [];
  const auth = [];
  let polls = 0;
  const context = {
    runVisitRef: { current: 1 },
    classifyRunPollError,
    jittered: (ms) => ms,
    RUN_GONE_LABEL,
    RUN_GONE_MESSAGE,
    authRefusedRef: { current: (caught) => auth.push(caught) },
    signInCheckMessage: unsaved ? signInCheckMessage : (action) => `sign-in:${action}`,
    questions: [
      { id: "A", title: "Two Sums" },
      { id: "B", title: "Paths" },
    ],
    unsavedOnDeviceRef: { current: unsaved ?? [] },
    setTimeout: (callback) => callback(),
    getRun: async () => {
      polls++;
      throw error;
    },
    setIsRunning: (value) => writes.push(["running", value]),
    patchRun: (mode, value) => writes.push([mode, value]),
  };
  const poll = new Function(...Object.keys(context), `${code}; return pollRun;`)(
    ...Object.values(context)
  );
  await poll("all", "session", "attempt", 1, delays);
  return { writes, auth, polls };
}
const refusal = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

test("a 404 on a Run poll stops, says the result is unavailable and never says still running", async () => {
  const { writes, polls } = await pollWith(refusal(404));
  assert.equal(polls, 1);
  assert.deepEqual(writes, [
    ["running", false],
    ["all", { error: RUN_GONE_MESSAGE, errorLabel: RUN_GONE_LABEL, timedOut: false }],
  ]);
});

test("a 401 on a Run poll goes through the room's sign-in check and stops", async () => {
  const caught = refusal(401);
  const { writes, auth, polls } = await pollWith(caught);
  assert.equal(polls, 1);
  assert.deepEqual(auth, [caught]);
  assert.deepEqual(writes, [
    ["running", false],
    ["all", { error: "sign-in:Run", timedOut: false }],
  ]);
});

test("a 429, a 5xx and a network error keep polling and end as still running", async () => {
  for (const error of [refusal(429), refusal(503), new TypeError("Failed to fetch")]) {
    const { writes, auth, polls } = await pollWith(error);
    assert.equal(polls, 3, String(error));
    assert.deepEqual(auth, []);
    assert.deepEqual(writes, [
      ["running", false],
      ["all", { error: null, timedOut: true }],
    ]);
  }
});

test("definitive validation rejection lets corrected code create a fresh attempt", async () => {
  const f = fixture();
  const reject = new f.state.ProctorApiError("Invalid source");
  reject.status = 422;
  f.state.submitSolution = async (_session, payload) => {
    f.posts.push(payload);
    throw reject;
  };
  await f.submit();
  assert.equal(f.state.submitKeyRef.current, null);
  assert.equal(f.shared.store.size, 0);
  const resumed = fixture(f.shared);
  resumed.state.loseResponse = false;
  resumed.state.editorFiles[0].content = "corrected code";
  await resumed.submit();
  assert.notEqual(resumed.posts[0].idempotencyKey, resumed.posts[1].idempotencyKey);
  assert.equal(resumed.posts[1].source, "corrected code");
});

// B-02. ams-api origin/main, api/routes/submissions.py `create_submission`:
//   a key the server already holds is answered from that row before anything
//   else: 202 with the row, or 503 {code: "submission_failed"} when it is FAILED;
//   a storage failure rolls the insert back: 503 {code: "submission_storage_unavailable"};
//   an enqueue failure commits the row as FAILED: 503 with a bare string.
// `front` stands for anything between the app and the API that can answer 503
// by itself, before or after the API handled the request.
function amsApi(f) {
  const rows = new Map();
  const api = { rows, queueUp: false, storageUp: true, front: [], posts: [] };
  const refuse = (message, code = "") => {
    const error = new f.state.ProctorApiError(message);
    error.status = 503;
    error.code = code;
    return error;
  };
  f.state.fetchSubmissions = async () => {
    api.refreshes = (api.refreshes ?? 0) + 1;
  };
  f.state.submitSolution = async (_sessionId, payload) => {
    api.posts.push(payload);
    const front = api.front.shift();
    if (front === "dropped") throw refuse("Request failed (503).");
    const answer = () => {
      const existing = rows.get(payload.idempotencyKey);
      if (existing) {
        if (existing.status === "failed")
          throw refuse(
            "This submission could not be accepted. Contact an invigilator.",
            "submission_failed"
          );
        return existing;
      }
      if (!api.storageUp)
        throw refuse(
          "Submission source could not be stored. Please retry.",
          "submission_storage_unavailable"
        );
      const row = {
        uid: `sub-${rows.size + 1}`,
        problem_label: payload.problemLabel,
        language: payload.language,
        source: payload.source,
        status: api.queueUp ? "queued" : "failed",
        created_at: new Date().toISOString(),
        testcases: [],
      };
      rows.set(payload.idempotencyKey, row);
      if (!api.queueUp) throw refuse("no queue is configured for dispatch");
      return row;
    };
    if (front === "reply-lost") {
      try {
        answer();
      } catch {
        // The API answered; the reply never arrived.
      }
      throw refuse("Request failed (503).");
    }
    return answer();
  };
  api.live = () => [...rows.values()].filter((row) => row.status !== "failed");
  api.keys = () => [...new Set(api.posts.map((post) => post.idempotencyKey))];
  return api;
}
const RETRY_KEY = "ams_pending_submission:session-1:A";
// A refused replay of a kept key (review F4): held, not "press again".
const HELD_KEY = /an earlier try of it may still be recorded/;

test("B-02 an intake failure is reported as not counted and the next press is a new attempt", async () => {
  const f = fixture();
  const api = amsApi(f);
  await f.submit();
  // One press: the POST, then one replay of the same key that settles it.
  assert.equal(api.posts.length, 2);
  assert.deepEqual(api.keys(), ["key-1"]);
  assert.equal(f.state.error, SUBMIT_NOT_COUNTED_MESSAGE);
  assert.doesNotMatch(f.state.error, /recorded/);
  assert.equal(f.state.submitKeyRef.current, null);
  assert.equal(f.shared.store.has(RETRY_KEY), false);
  assert.equal(api.refreshes, 1, "the FAILED row is fetched into Attempts");

  // The queue is repaired; the candidate has fixed a bug meanwhile.
  api.queueUp = true;
  f.state.editorFiles[0].content = "answer two";
  await f.submit();
  assert.deepEqual(api.keys(), ["key-1", "key-2"]);
  assert.deepEqual(
    api.live().map((row) => row.source),
    ["answer two"]
  );
  assert.equal(f.state.allSubmissionsList[0].status, "QUEUED");
  // And the one after that is again its own attempt.
  await f.submit();
  assert.equal(api.live().length, 2);
});

test("B-02 a problem is never left unsubmittable while intake keeps failing", async () => {
  const f = fixture();
  const api = amsApi(f);
  for (let press = 0; press < 3; press++) await f.submit();
  // Every press was its own attempt, none counted, none stuck on an old key.
  assert.deepEqual(api.keys(), ["key-1", "key-2", "key-3"]);
  assert.equal(api.live().length, 0);
  assert.equal(f.state.error, SUBMIT_NOT_COUNTED_MESSAGE);
  api.queueUp = true;
  await f.submit();
  assert.equal(api.live().length, 1);
});

test("B-02 a storage failure says nothing was submitted and sends the corrected code next", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  api.storageUp = false;
  await f.submit();
  assert.equal(api.posts.length, 1, "a final answer is not probed");
  assert.equal(f.state.error, SUBMIT_NOT_STORED_MESSAGE);
  assert.equal(api.rows.size, 0);
  assert.equal(f.shared.store.has(RETRY_KEY), false);
  api.storageUp = true;
  f.state.editorFiles[0].content = "corrected code";
  await f.submit();
  assert.deepEqual(
    api.live().map((row) => row.source),
    ["corrected code"]
  );
});

test("B-02 a 503 whose request did arrive is confirmed by the same key, not submitted twice", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  api.front = ["reply-lost"];
  await f.submit();
  assert.deepEqual(api.keys(), ["key-1"]);
  assert.equal(api.posts.length, 2);
  assert.equal(api.rows.size, 1);
  assert.equal(f.state.error, null);
  assert.equal(f.state.allSubmissionsList.length, 1);
  assert.equal(f.shared.store.has(RETRY_KEY), false);
});

test("B-02 while the outcome stays unknown the same key is replayed, across edits and a remount", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  // The API took the submission; its reply and the replay's were both lost.
  api.front = ["reply-lost", "dropped"];
  await f.submit();
  assert.equal(f.state.error, SUBMIT_UNKNOWN_MESSAGE);
  assert.doesNotMatch(f.state.error, /was recorded/);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");

  const resumed = fixture(f.shared);
  const again = amsApi(resumed);
  again.rows.set("key-1", api.rows.get("key-1"));
  again.queueUp = true;
  again.front = ["dropped", "dropped"];
  resumed.state.editorFiles[0].content = "newer edits";
  await resumed.submit();
  assert.equal(resumed.state.error, SUBMIT_STALE_CONFIRM_MESSAGE);
  await resumed.submit();
  assert.equal(resumed.state.error, SUBMIT_UNKNOWN_MESSAGE + editorNote(true));
  // That replay settled the announcement, so the button no longer says the
  // earlier code is sent: the next press says so again before it is.
  await resumed.submit();
  assert.equal(resumed.state.error, SUBMIT_STALE_CONFIRM_MESSAGE);
  await resumed.submit();
  assert.deepEqual([...again.keys(), ...api.keys()], ["key-1", "key-1"]);
  assert.equal(again.rows.size, 1, "four presses and replays, one submission");
  assert.equal(again.live()[0].source, "answer one");
  assert.equal(resumed.shared.store.has(RETRY_KEY), false);
});

test("B-02 a network failure during the replay keeps the key", async () => {
  const f = fixture();
  const api = amsApi(f);
  const post = f.state.submitSolution;
  let calls = 0;
  f.state.submitSolution = async (...args) => {
    if (++calls === 2) throw new Error("Network unreachable");
    return post(...args);
  };
  await f.submit();
  assert.equal(f.state.error, SUBMIT_UNKNOWN_MESSAGE);
  assert.equal(f.state.submitKeyRef.current.idempotencyKey, "key-1");
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
  assert.equal(api.rows.size, 1);
});

test("B-02 a lost reply for a submission the judge later failed frees the next press", async () => {
  const f = fixture();
  await f.submit(); // accepted, response lost: key-1 kept
  assert.equal(f.state.submitKeyRef.current.idempotencyKey, "key-1");
  const api = amsApi(f);
  api.queueUp = true;
  api.rows.set("key-1", { uid: "sub-0", status: "failed" });
  await f.submit();
  assert.equal(api.posts.length, 1);
  assert.equal(f.state.error, SUBMIT_NOT_COUNTED_MESSAGE);
  await f.submit();
  assert.deepEqual(api.keys(), ["key-1", "key-2"]);
  assert.equal(api.live().length, 1);
});

// B-02 follow-up: press 1 times out while its request is still queued in front
// of the API; press 2 sends the same key and the API, which has no row yet,
// answers `submission_storage_unavailable`; then the first request is handled
// and stores the row. Retiring the key on press 2 made press 3 a second
// counted submission, after telling the candidate nothing was submitted.
function timeout(f) {
  const error = new f.state.ProctorApiError("The server did not respond in time.");
  error.status = 0;
  error.code = "TIMEOUT";
  return error;
}

test("B-02 a storage failure after a timed-out send of the same key keeps the key", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  const post = f.state.submitSolution;
  let stalled = null;
  f.state.submitSolution = async (sessionId, payload) => {
    if (!stalled) {
      stalled = () => post(sessionId, payload);
      throw timeout(f);
    }
    return post(sessionId, payload);
  };
  await f.submit();
  assert.equal(f.state.submitKeyRef.current.idempotencyKey, "key-1");
  api.storageUp = false;
  await f.submit();
  assert.match(f.state.error, HELD_KEY);
  assert.equal(f.state.submitKeyRef.current?.idempotencyKey, "key-1");
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
  // The stalled first request now reaches the API and is stored.
  api.storageUp = true;
  await stalled();
  await f.submit();
  assert.deepEqual(api.keys(), ["key-1"]);
  assert.equal(api.live().length, 1, "one press sequence, one counted submission");
  assert.equal(f.shared.store.has(RETRY_KEY), false);
});

test("B-02 a storage failure on the replay of an unexplained 503 keeps the key", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  api.storageUp = false;
  api.front = ["dropped"];
  await f.submit();
  assert.equal(api.posts.length, 2);
  assert.match(f.state.error, HELD_KEY);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
});

test("B-02 a storage failure on the first send of a key still retires it", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  api.storageUp = false;
  await f.submit();
  assert.equal(f.state.error, SUBMIT_NOT_STORED_MESSAGE);
  assert.equal(f.state.submitKeyRef.current, null);
  assert.equal(f.shared.store.has(RETRY_KEY), false);
});

// B-02 follow-up: the replay after a bare 503 waits instead of firing at once.
function held(f) {
  const timers = [];
  f.state.setTimeout = (fn, ms) => {
    timers.push({ fn, ms });
    return timers.length;
  };
  return timers;
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

test("B-02 the replay waits about 1.5 s, or the server's Retry-After capped at 5 s", async () => {
  for (const [retryAfter, wait] of [
    [undefined, 1500],
    [3, 3000],
    [30, 5000],
  ]) {
    const f = fixture();
    const api = amsApi(f);
    api.queueUp = true;
    const post = f.state.submitSolution;
    let first = true;
    f.state.submitSolution = async (...args) => {
      if (first) {
        first = false;
        const error = new f.state.ProctorApiError("Request failed (503).");
        error.status = 503;
        error.code = "";
        error.detail = retryAfter === undefined ? null : { retry_after: retryAfter };
        throw error;
      }
      return post(...args);
    };
    await f.submit();
    assert.deepEqual(f.state.delays, [wait]);
    assert.equal(api.posts.length, 1, "the replay itself reached the API");
    assert.equal(api.live().length, 1);
  }
});

test("B-02 Submit stays busy while the replay waits", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  api.front = ["dropped"];
  const timers = held(f);
  const busy = [];
  f.state.setIsSubmitting = (value) => busy.push(value);
  const pending = f.submit();
  await settle();
  assert.equal(timers.length, 1);
  assert.equal(api.posts.length, 1, "nothing is replayed before the wait ends");
  assert.deepEqual(busy, [true]);
  assert.equal(f.state.submitInFlightRef.current, true);
  timers[0].fn();
  await pending;
  assert.equal(api.posts.length, 2);
  assert.deepEqual(busy, [true, false]);
  assert.equal(api.live().length, 1);
});

// The output panel is drawn when a state changes, and by nothing else: what a
// ref holds later is not on the screen. So this looks at the last drawing.
test("the output panel says Submitting from the press on, also while the history is read", async () => {
  const shown = client.match(/<TerminalPanel\b[^]*?submissionPending=\{([^]*?)\}\n\s+runBusy/)?.[1];
  assert.ok(shown, "the output panel must be told of a submission under way");
  for (const kept of [false, true]) {
    const f = fixture();
    f.state.loseResponse = kept;
    if (kept) {
      await f.submit();
      f.shared.perf = 0;
      f.shared.now = f.state.serverNow() + 60 * 60_000;
      f.state.submitKeyRef.current = null; // as after a restart: read from the device
    }
    Object.assign(f.state, { isSubmitting: false, submittingFor: null });
    const drawn = { A: false, B: false, later: false };
    const draw = () => {
      const see = (currentQId, sessionId) => {
        const names = { ...f.state, currentQId, sessionId };
        return new Function(...Object.keys(names), `return Boolean(${shown});`)(
          ...Object.values(names)
        );
      };
      drawn.A = see("A", "session-1");
      drawn.B = see("B", "session-1");
      drawn.later = see("A", "session-2");
    };
    // The states set in one go are drawn once, when the handler lets go.
    const set = (name) => (value) => {
      f.state[name] = value;
      queueMicrotask(draw);
    };
    f.state.setIsSubmitting = set("isSubmitting");
    f.state.setSubmittingFor = set("submittingFor");
    const history = deferred();
    const reply = deferred();
    let asked = 0;
    let sent = 0;
    f.state.listMySubmissions = () => (asked++, history.promise);
    f.state.submitSolution = () => (sent++, reply.promise);
    const pending = f.submit();
    await settle();
    assert.equal(asked, kept ? 1 : 0);
    assert.deepEqual(drawn, { A: true, B: false, later: false }, "right after the press");
    history.resolve([]);
    await settle();
    assert.equal(sent, 1);
    assert.deepEqual(drawn, { A: true, B: false, later: false }, "while the code is sent");
    reply.resolve({ uid: "s-1", status: "queued", problem_label: "A", testcases: [] });
    await pending;
    await settle();
    assert.deepEqual(drawn, { A: false, B: false, later: false }, "after the answer");
  }
});

test("B-02 an unmount during the wait sends nothing and sets no message", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  api.front = ["dropped"];
  const timers = held(f);
  const errors = [];
  f.state.setSubmissionError = (error) => errors.push(error);
  const pending = f.submit();
  await settle();
  f.state.submissionRefreshRef.current.active = false;
  f.state.submissionRefreshRef.current = null;
  timers[0].fn();
  await pending;
  assert.equal(api.posts.length, 1);
  assert.deepEqual(errors, [null]);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
});

test("B-02 a problem switch during the wait sends nothing and keeps the key", async () => {
  const f = fixture();
  const api = amsApi(f);
  api.queueUp = true;
  api.front = ["dropped"];
  const timers = held(f);
  const pending = f.submit();
  await settle();
  f.state.activeProblemRef.current = "B";
  timers[0].fn();
  await pending;
  assert.equal(api.posts.length, 1);
  assert.equal(f.state.error, SUBMIT_UNKNOWN_MESSAGE);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
});

// V-02: a key whose earlier send has an unknown outcome is retired only by a
// 202 for it, a `submission_failed` for it, or proof from history. ams-api
// answers 409 for a closed or abandoned session before its idempotency lookup
// (participant.py `submit_from_session`), and an abandoned session can be
// reactivated, so a 409 on a replay says nothing about the first send.
function refusing(f, status, message) {
  const post = f.state.submitSolution;
  const server = { refuse: true };
  f.state.submitSolution = async (...args) => {
    if (server.refuse) {
      f.posts.push({ ...args[1] });
      const error = new f.state.ProctorApiError(message);
      error.status = status;
      error.code = "";
      throw error;
    }
    return post(...args);
  };
  return server;
}
const visibleRows = (f) => async (_session, label) =>
  [...f.accepted.values()]
    .filter((row) => row.problem_label === label)
    .map(({ uid, problem_label, language, status, created_at }) => ({
      uid,
      problem_label,
      language,
      status,
      created_at,
      testcases: [],
    }));

test("V-02 a lost reply, a 409 while the session is closed, then re-entry: one submission", async () => {
  const f = fixture();
  await f.submit(); // accepted on the server, reply lost
  const server = refusing(f, 409, "session is abandoned, not accepting submissions");
  await f.submit();
  assert.match(f.state.error, HELD_KEY);
  assert.equal(f.state.submitKeyRef.current?.idempotencyKey, "key-1");
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
  // The session is reactivated (contest extension) and the candidate presses again.
  server.refuse = false;
  await f.submit();
  assert.deepEqual(
    f.posts.map((post) => post.idempotencyKey),
    ["key-1", "key-1", "key-1"]
  );
  assert.equal(f.accepted.size, 1);
  assert.equal(f.shared.store.has(RETRY_KEY), false);
});

test("V-02 a 409 after a lost reply shows the listed row but does not claim it", async () => {
  // The list carries no idempotency key or source, so a matching row cannot be
  // told apart from one another device made. Keeping the key is always safe.
  const f = fixture();
  await f.submit();
  const server = refusing(f, 409, "session is abandoned, not accepting submissions");
  f.state.listMySubmissions = visibleRows(f);
  let refreshes = 0;
  f.state.fetchSubmissions = async () => {
    refreshes++;
  };
  await f.submit();
  assert.equal(f.state.submitKeyRef.current?.idempotencyKey, "key-1");
  assert.match(f.state.error, HELD_KEY);
  assert.ok(refreshes >= 1, "Attempts is refreshed so the row shows");
  server.refuse = false;
  await f.submit();
  assert.match(f.state.error, /Confirmed an earlier submission request/);
  assert.equal(f.accepted.size, 1);
});

test("V-02 history rows from before the uncertain send are not taken for it", async () => {
  const f = fixture();
  f.state.loseResponse = false;
  await f.submit(); // key-1 accepted and confirmed
  f.state.allSubmissionsList = f.state.allSubmissionsList.map((row) => ({ ...row }));
  // key-2 never reaches the server; its replay meets a closed session.
  const post = f.state.submitSolution;
  let lost = true;
  f.state.submitSolution = async (...args) => {
    if (lost) {
      lost = false;
      f.posts.push({ ...args[1] });
      throw new Error("Response lost");
    }
    return post(...args);
  };
  await f.submit();
  refusing(f, 409, "session is abandoned, not accepting submissions");
  f.state.listMySubmissions = visibleRows(f);
  await f.submit();
  assert.equal(f.state.submitKeyRef.current?.idempotencyKey, "key-2");
  assert.match(f.state.error, HELD_KEY);
});

test("V-02 a refusal of a first send still retires its key", async () => {
  const f = fixture();
  refusing(f, 409, "session is abandoned, not accepting submissions");
  await f.submit();
  assert.equal(f.state.submitKeyRef.current, null);
  assert.equal(f.shared.store.has(RETRY_KEY), false);
  assert.equal(f.state.error, "session is abandoned, not accepting submissions");
});

test("V-02 an old kept key with no row in history is retired and the editor's code is sent", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  const post = f.state.submitSolution;
  let lost = true;
  f.state.submitSolution = async (...args) => {
    if (lost) {
      lost = false;
      f.posts.push({ ...args[1] });
      throw new Error("Request never arrived");
    }
    return post(...args);
  };
  await f.submit();
  f.state.listMySubmissions = visibleRows(f);
  f.state.loseResponse = false;
  // Within five minutes of the last send the key is replayed, not retired.
  f.shared.now += 4 * 60_000;
  const early = fixture(f.shared);
  early.state.listMySubmissions = async () => [];
  early.state.submitSolution = async (_s, payload) => {
    early.posts.push(payload);
    throw new Error("Request never arrived");
  };
  await early.submit();
  // (Both fixtures share one list of POSTs.)
  assert.deepEqual(
    early.posts.map((p) => p.idempotencyKey),
    ["key-1", "key-1"]
  );
  // Just past five minutes after that last send, an empty history is proof.
  f.shared.now += 5 * 60_000 + 1;
  f.state.submitKeyRef.current = null; // as after a remount: read from storage
  await f.submit();
  assert.deepEqual(
    f.posts.map((p) => p.idempotencyKey),
    ["key-1", "key-1", "key-2"]
  );
  assert.equal(f.accepted.size, 1);
});

test("V-02 a replay still in flight is not settled by a window counted from the first send", async () => {
  // The reviewer's probe (submit-settle-window.probe.mjs).
  const f = fixture();
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  f.shared.now = T0;
  const committed = [];
  let inflight = null;
  const mode = { v: "lost" };
  const rowFor = (payload) => ({
    uid: `row-${payload.idempotencyKey}`,
    problem_label: payload.problemLabel,
    language: payload.language,
    status: "queued",
    created_at: new Date(f.shared.now).toISOString(),
    testcases: [],
    key: payload.idempotencyKey,
  });
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    if (mode.v === "lost") throw new Error("Request never arrived");
    if (mode.v === "stuck") {
      inflight = rowFor(payload);
      throw new Error("TIMEOUT");
    }
    if (mode.v === "closed") {
      const e = new f.state.ProctorApiError("session is abandoned, not accepting submissions");
      e.status = 409;
      e.code = "";
      throw e;
    }
    const existing = committed.find((r) => r.key === payload.idempotencyKey);
    if (existing) return existing;
    const row = rowFor(payload);
    committed.push(row);
    return row;
  };
  f.state.listMySubmissions = async (_s, label) =>
    committed.filter((r) => r.problem_label === label);
  await f.submit();
  f.shared.now = T0 + 90_000;
  mode.v = "stuck";
  await f.submit();
  f.shared.now = T0 + 111_000;
  mode.v = "closed";
  await f.submit();
  committed.push(inflight);
  mode.v = "open";
  f.shared.now = T0 + 200_000;
  await f.submit();
  assert.equal(committed.length, 1, committed.map((r) => r.key).join(", "));
});

test("V-02 a row another device made is not claimed as this send", async () => {
  // The reviewer's probe (submit-wrong-adoption.probe.mjs).
  const f = fixture();
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  f.shared.now = T0;
  let closed = false;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    if (!closed) throw new Error("Request never arrived");
    const e = new f.state.ProctorApiError("session is completed, not accepting submissions");
    e.status = 409;
    e.code = "";
    throw e;
  };
  await f.submit();
  const other = {
    uid: "row-from-device-B",
    problem_label: "A",
    language: "cpp17",
    status: "completed",
    created_at: new Date(T0 + 30_000).toISOString(),
    testcases: [],
  };
  f.state.listMySubmissions = async () => [other];
  closed = true;
  f.shared.now = T0 + 40_000;
  await f.submit();
  assert.doesNotMatch(f.state.error ?? "", /Confirmed an earlier submission request/);
  assert.match(f.state.error, HELD_KEY);
  assert.equal(f.state.submitKeyRef.current?.idempotencyKey, "key-1");
});

test("V-02 the row match is bounded by the sends, and a corrupt record does not throw", () => {
  const t = Date.parse("2026-12-15T10:00:00Z");
  const req = {
    problemLabel: "A",
    language: "cpp",
    sentAt: t,
    lastSentAt: t + 60_000,
    before: ["old"],
  };
  const at = (ms, extra = {}) => ({
    uid: `r${ms}`,
    problem_label: "A",
    language: "cpp",
    created_at: new Date(t + ms).toISOString(),
    ...extra,
  });
  assert.equal(uncertainRowPresent([at(-1000)], req), true, "inside the 2 s slack");
  assert.equal(uncertainRowPresent([at(-3000)], req), false, "before the first send");
  assert.equal(
    uncertainRowPresent([at(-1000, { uid: "old" })], req),
    false,
    "known before minting"
  );
  assert.equal(
    uncertainRowPresent([at(60_000 + 4 * 60_000)], req),
    true,
    "inside the settle window"
  );
  assert.equal(uncertainRowPresent([at(60_000 + 6 * 60_000)], req), false, "after it");
  assert.equal(uncertainRowPresent([at(0, { language: "py" })], req), false);
  assert.equal(uncertainRowPresent([at(0, { problem_label: "B" })], req), false);
  // C++23 goes out as "cpp", and the server may store the standard it chose.
  for (const language of ["cpp23", "cpp20", "cpp17"])
    assert.equal(uncertainRowPresent([at(0, { language })], req), true, language);
  assert.equal(
    uncertainRowPresent([at(0, { language: "cpp23" })], { ...req, language: "cpp17" }),
    false,
    "a standard that was named is stored as named"
  );
  assert.equal(uncertainRowPresent([at(0, { language: "c" })], req), false);
  // No send time recorded (an older record): presence cannot be ruled out.
  assert.equal(uncertainRowPresent([], { problemLabel: "A", language: "cpp" }), true);
  assert.doesNotThrow(() => uncertainRowPresent([at(0)], { ...req, before: "garbage" }));
  assert.doesNotThrow(() => uncertainRowPresent([at(0)], { ...req, before: [null, 3, {}] }));
  // Model check S1 (settle equality): a request committing at exactly the end
  // of the window is still in it; the key is retired only strictly after.
  assert.equal(keptKeyIsOld(req, t + 60_000 + 299_999), false);
  assert.equal(keptKeyIsOld(req, t + 60_000 + 300_000), false);
  assert.equal(keptKeyIsOld(req, t + 60_000 + 300_001), true);
  assert.equal(uncertainRowPresent([at(60_000 + 299_999)], req), true);
  assert.equal(uncertainRowPresent([at(60_000 + 300_000)], req), true, "the window is closed");
  assert.equal(uncertainRowPresent([at(60_000 + 300_001)], req), false);
  assert.equal(keptKeyIsOld({}, t), false);
});

for (const body of [null, {}, { uid: "a", status: null }, { uid: "a", status: 7 }])
  test(`V-02 a malformed success reply keeps the key: ${JSON.stringify(body)}`, async () => {
    const f = fixture();
    f.state.loseResponse = false;
    const post = f.state.submitSolution;
    let garbled = true;
    f.state.submitSolution = async (...args) => {
      const row = await post(...args);
      if (garbled) {
        garbled = false;
        return body;
      }
      return row;
    };
    await f.submit();
    assert.equal(f.state.submitKeyRef.current?.idempotencyKey, "key-1");
    assert.equal(f.state.error, SUBMIT_UNKNOWN_MESSAGE);
    await f.submit();
    assert.deepEqual(
      f.posts.map((post) => post.idempotencyKey),
      ["key-1", "key-1"]
    );
    assert.equal(f.accepted.size, 1);
    assert.equal(f.state.submitKeyRef.current, null);
  });

// Review item 4: a kept key re-sends the code it was minted with. When the
// editor has changed since, the candidate is told before that earlier code is
// sent again, and every outcome says the code now in the editor was not sent.
const NOT_SENT = /The code now in the editor was not submitted\./;
const SEND_IT = /Press Submit to send it\./;

test("a stale replay is announced before the earlier code is sent, then confirmed", async () => {
  const f = fixture();
  await f.submit(); // accepted, reply lost: key-1 kept with "answer one"
  f.state.editorFiles[0].content = "edited since";
  await f.submit();
  assert.equal(f.posts.length, 1, "nothing is sent on the announcing press");
  assert.equal(f.state.error, SUBMIT_STALE_CONFIRM_MESSAGE);
  await f.submit();
  assert.equal(f.posts[1].idempotencyKey, "key-1");
  assert.equal(f.posts[1].source, "answer one");
  assert.match(f.state.error, /Confirmed an earlier submission request/);
  assert.match(f.state.error, NOT_SENT);
  assert.match(f.state.error, SEND_IT);
  await f.submit();
  assert.equal(f.posts[2].idempotencyKey, "key-2");
  assert.equal(f.posts[2].source, "edited since");
  assert.equal(f.accepted.size, 2);
});

test("a stale replay that stays unknown says the editor's code was not sent", async () => {
  const f = fixture();
  await f.submit();
  f.state.editorFiles[0].content = "edited since";
  refusing(f, 409, "session is abandoned, not accepting submissions");
  await f.submit(); // announced
  await f.submit(); // sent, refused, kept
  assert.equal(f.state.submitKeyRef.current?.idempotencyKey, "key-1");
  assert.match(f.state.error, HELD_KEY);
  assert.match(f.state.error, NOT_SENT);
  assert.doesNotMatch(f.state.error, SEND_IT, "Submit replays the earlier code first");
});

test("a stale replay the server answers as failed says Submit now sends the editor's code", async () => {
  const f = fixture();
  await f.submit();
  const api = amsApi(f);
  api.rows.set("key-1", { uid: "sub-0", status: "failed" });
  f.state.editorFiles[0].content = "edited since";
  await f.submit();
  await f.submit();
  assert.ok(f.state.error.startsWith(SUBMIT_NOT_COUNTED_MESSAGE));
  assert.match(f.state.error, NOT_SENT);
  assert.match(f.state.error, SEND_IT);
});

test("an old stale key with no row in history sends the editor's code without asking", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  const post = f.state.submitSolution;
  let lost = true;
  f.state.submitSolution = async (...args) => {
    if (lost) {
      lost = false;
      f.posts.push({ ...args[1] });
      throw new Error("Request never arrived");
    }
    return post(...args);
  };
  await f.submit();
  f.state.loseResponse = false;
  f.state.listMySubmissions = async () => [];
  f.state.editorFiles[0].content = "edited since";
  f.shared.now += 6 * 60_000;
  await f.submit();
  assert.deepEqual(
    f.posts.map((p) => [p.idempotencyKey, p.source]),
    [
      ["key-1", "answer one"],
      ["key-2", "edited since"],
    ]
  );
  assert.equal(f.state.error, null);
});

test("an old stale key whose history cannot be read is announced first", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  await f.submit(); // accepted, reply lost
  f.state.editorFiles[0].content = "edited since";
  f.shared.now += 6 * 60_000; // history unavailable in this fixture
  await f.submit();
  assert.equal(f.posts.length, 1);
  assert.equal(f.state.error, SUBMIT_STALE_CONFIRM_MESSAGE);
});

// Review F3: the announcing press used to return in the same tick, so the
// second click of a double click replayed the earlier code at once.
test("a double click on the announcing press does not replay the earlier code", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  await f.submit();
  f.state.editorFiles = [{ id: "main", content: "answer two" }];
  await Promise.all([f.submit(), f.submit()]);
  assert.equal(f.posts.length, 1);
  assert.equal(f.state.error, SUBMIT_STALE_CONFIRM_MESSAGE);
  assert.equal(f.state.armedReplay, "A", "the armed state belongs to this problem");
  // Still within a second: ignored.
  f.shared.now += 500;
  await f.submit();
  assert.equal(f.posts.length, 1);
  // A deliberate press after that sends the earlier code once more.
  f.shared.now += 1000;
  await f.submit();
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[1].source, "answer one");
  assert.equal(f.state.armedReplay, null);
});

// Review F4: only a send whose outcome is unknown moves the settle window. A
// replay the API answered with a refusal is a finished request that made no
// row; it used to restart the window on every press, so a candidate who kept
// pressing as told never got past an earlier key the server refuses.
test("replays the API refuses do not keep an earlier key alive for ever", async () => {
  const f = fixture();
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  f.shared.now = T0;
  let refuse = false;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    if (!refuse) throw new Error("Request never arrived");
    const e = new f.state.ProctorApiError("unsupported language 'cpp17'");
    e.status = 400;
    e.code = "";
    throw e;
  };
  f.state.listMySubmissions = async () => [];
  await f.submit(); // key-1 lost at T0
  refuse = true;
  f.shared.now = T0 + 2 * 60_000;
  await f.submit(); // replay refused
  assert.equal(f.state.error, heldKeyMessage(3));
  assert.doesNotMatch(f.state.error, /Press Submit again in a moment/);
  f.shared.now = T0 + 6 * 60_000;
  await f.submit(); // window from T0 is over: key-1 retired, key-2 sent (and refused)
  assert.deepEqual(
    f.posts.map((p) => p.idempotencyKey),
    ["key-1", "key-1", "key-2"]
  );
  assert.equal(f.state.error, "unsupported language 'cpp17'");
});

test("the held-key message says how long the earlier try is checked", () => {
  assert.match(heldKeyMessage(3), /about 3 more minutes/);
  assert.match(heldKeyMessage(1), /about 1 more minute;/);
  assert.match(heldKeyMessage(3), /sends the code in the editor/);
  assert.doesNotMatch(heldKeyMessage(3), /\u2014/);
});

// Review F5 (S1): the reviewer's probe. A replay sent at 4 minutes and held by
// the server keeps the key at 6 minutes; removing the "before every send"
// record of lastSentAt makes this fail.
test("a replay sent 4 minutes after the first send still holds the key at 6 minutes", async () => {
  const f = fixture();
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  f.shared.now = T0;
  const committed = [];
  let inflight = null;
  const mode = { v: "lost" };
  const rowFor = (payload) => ({
    uid: `row-${payload.idempotencyKey}`,
    problem_label: payload.problemLabel,
    language: payload.language,
    status: "queued",
    created_at: new Date(f.shared.now).toISOString(),
    testcases: [],
    key: payload.idempotencyKey,
  });
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    if (mode.v === "lost") throw new Error("Request never arrived");
    if (mode.v === "stuck") {
      inflight = rowFor(payload);
      throw new Error("TIMEOUT");
    }
    const existing = committed.find((r) => r.key === payload.idempotencyKey);
    if (existing) return existing;
    const row = rowFor(payload);
    committed.push(row);
    return row;
  };
  // The stuck replay commits just after the history read.
  f.state.listMySubmissions = async (_s, label) => {
    const snapshot = committed.filter((r) => r.problem_label === label);
    if (inflight) {
      committed.push(inflight);
      inflight = null;
    }
    return snapshot;
  };
  await f.submit();
  f.shared.now = T0 + 4 * 60_000;
  mode.v = "stuck";
  await f.submit();
  mode.v = "open";
  f.shared.now = T0 + 6 * 60_000;
  await f.submit();
  assert.equal(committed.length, 1, committed.map((r) => r.key).join(", "));
});

// Review round 5, F3: the reviewer's probe. A press under "Send earlier code
// again" that finds the window over retires the key and sends the editor's
// code; the label must not outlive the key.
test("the armed label does not outlive the kept key it describes", async () => {
  const f = fixture();
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  f.shared.now = T0;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    if (f.posts.length === 1) throw new Error("Request never arrived");
    return {
      uid: `attempt-${f.posts.length}`,
      ...payload,
      problem_label: payload.problemLabel,
      status: "queued",
      created_at: new Date(f.shared.now).toISOString(),
      testcases: [],
    };
  };
  f.state.listMySubmissions = async () => [];
  await f.submit();
  f.state.editorFiles = [{ id: "main", content: "answer two" }];
  f.shared.now = T0 + 60_000;
  await f.submit();
  assert.equal(f.state.armedReplay, "A");
  f.shared.now = T0 + 6 * 60_000;
  // Review of #541, nit 4a: the label said the earlier code would be sent,
  // and the press sent the editor's code on a new key. A press that finds
  // its label no longer true sends nothing, clears it, and says what the
  // next press will do.
  const posted = f.posts.length;
  await f.submit();
  assert.equal(f.posts.length, posted, "sent under a label that was no longer true");
  assert.equal(f.state.armedReplay, null);
  assert.equal(f.state.staleReplayConfirmedRef.current, null);
  assert.equal(f.state.error, SUBMIT_EARLIER_SETTLED_MESSAGE);
  assert.equal(f.shared.store.has(RETRY_KEY), false, "the settled key is retired");
  f.state.error = null;
  await f.submit();
  assert.equal(f.posts.at(-1).source, "answer two");
  assert.notEqual(f.posts.at(-1).idempotencyKey, f.posts[0].idempotencyKey);
});

// Review round 5, F4: the second after an announcement is measured on the
// device's monotonic clock. A server clock correction in that second is not
// a second passing.
test("the announcement guard is timed on the monotonic clock, not the server's", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.shared.perf = 1000;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  await f.submit();
  f.state.editorFiles = [{ id: "main", content: "answer two" }];
  await f.submit(); // announced
  f.shared.now += 60_000; // the server clock is corrected forwards
  f.shared.perf += 200; // a fifth of a second later
  await f.submit();
  assert.equal(f.posts.length, 1, "a press 0.2 s after the announcement replayed the earlier code");
  f.shared.perf += 1000;
  await f.submit();
  assert.equal(f.posts.length, 2);
});

// Review round 5, F5: the put-back after a refused send is a compare-and-set.
// The reviewer's probe: a late refusal from an earlier mount must not rewind
// a newer uncertain send made by the next mount.
test("a late refusal from an earlier mount does not rewind a newer uncertain send", async () => {
  const shared = { accepted: new Map(), posts: [], store: new Map(), nextKey: 0 };
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  shared.now = T0;
  const a = fixture(shared);
  let answerA;
  a.state.submitSolution = async (_s, payload) => {
    shared.posts.push({ ...payload });
    if (shared.posts.length === 1) throw new Error("Request never arrived");
    return new Promise((_ok, fail) => {
      answerA = fail;
    });
  };
  await a.submit();
  shared.now = T0 + 4 * 60_000;
  const pendingA = a.submit();
  await Promise.resolve();
  const b = fixture(shared);
  shared.now = T0 + 4 * 60_000 + 20_000;
  b.state.submitSolution = async (_s, payload) => {
    shared.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  await b.submit();
  const afterB = JSON.parse(shared.store.get(RETRY_KEY)).lastSentAt;
  assert.equal(afterB, T0 + 4 * 60_000 + 20_000);
  const refusal = new a.state.ProctorApiError("Too many submissions");
  refusal.status = 429;
  refusal.code = "";
  answerA(refusal);
  await pendingA;
  assert.equal(JSON.parse(shared.store.get(RETRY_KEY)).lastSentAt, afterB);
});

// Mutation N12: after an unexplained 503 the automatic replay is refused; the
// put-back restores the time of that 503's send, not the time before it.
test("a refused replay after a bare 503 keeps the 503's send as the last uncertain one", async () => {
  const f = fixture();
  const sendTimes = [];
  let calls = 0;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    sendTimes.push(JSON.parse(f.shared.store.get(RETRY_KEY)).lastSentAt);
    const error = new f.state.ProctorApiError(
      calls++ === 0 ? "Request failed (503)." : "contest is not running"
    );
    error.status = calls === 1 ? 503 : 409;
    error.code = "";
    throw error;
  };
  await f.submit();
  assert.equal(f.posts.length, 2);
  assert.notEqual(sendTimes[0], sendTimes[1]);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).lastSentAt, sendTimes[0]);
});

test("a refusal answered after the submission owner changed does not touch the record", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  await f.submit();
  const before = f.shared.store.get(RETRY_KEY);
  let answer;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    return new Promise((_ok, fail) => {
      answer = fail;
    });
  };
  f.shared.now += 60_000;
  const pending = f.submit();
  await Promise.resolve();
  const sent = f.shared.store.get(RETRY_KEY);
  assert.notEqual(sent, before);
  f.state.submissionRefreshRef.current = {
    active: true,
    sessionId: "session-1",
    accepted: new Map(),
  };
  const refusal = new f.state.ProctorApiError("Too many submissions");
  refusal.status = 429;
  refusal.code = "";
  answer(refusal);
  await pending;
  assert.equal(f.shared.store.get(RETRY_KEY), sent, "an obsolete screen rewound the record");
});

// Tester pass 2, V24: the history read for an old kept key is awaited before
// a new key is minted and sent. If the screen stopped owning submissions
// meanwhile (a problem switch, a remount, another candidate), nothing is sent.
test("an owner change during the old key's history read sends nothing", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  await f.submit();
  f.shared.now += 6 * 60_000;
  let answer;
  f.state.listMySubmissions = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const pending = f.submit();
  await Promise.resolve();
  f.state.submissionRefreshRef.current.active = false;
  f.state.submissionRefreshRef.current = {
    active: true,
    sessionId: "session-1",
    accepted: new Map(),
  };
  answer([]);
  await pending;
  assert.equal(f.posts.length, 1, "an obsolete handler sent a submission");
  assert.equal(
    JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey,
    "key-1",
    "the key was not retired"
  );
});

test("a reply that arrives after the owner changed writes no outcome", async () => {
  const f = fixture();
  let answer;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    return new Promise((resolve) => {
      answer = resolve;
    });
  };
  const errors = [];
  f.state.setSubmissionError = (value) => errors.push(value);
  const pending = f.submit();
  await Promise.resolve();
  f.state.submissionRefreshRef.current = {
    active: true,
    sessionId: "session-1",
    accepted: new Map(),
  };
  answer({
    uid: "attempt-1",
    problem_label: "A",
    status: "queued",
    created_at: new Date().toISOString(),
    testcases: [],
  });
  await pending;
  assert.deepEqual(errors, [null], "only the press's own reset");
  assert.equal(f.state.allSubmissionsList.length, 0);
  // The key is kept: the next press replays it and the server returns the row.
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
});

// R9: a refusal answered after the screen lost ownership writes nothing: the
// key is not retired and no message is set.
test("a refusal that arrives after the owner changed retires nothing", async () => {
  const f = fixture();
  let answer;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    return new Promise((_ok, fail) => {
      answer = fail;
    });
  };
  const errors = [];
  f.state.setSubmissionError = (value) => errors.push(value);
  const pending = f.submit();
  await Promise.resolve();
  f.state.submissionRefreshRef.current = {
    active: true,
    sessionId: "session-1",
    accepted: new Map(),
  };
  const refusal = new f.state.ProctorApiError("contest is not running");
  refusal.status = 409;
  refusal.code = "";
  answer(refusal);
  await pending;
  assert.deepEqual(errors, [null]);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
});

// The server refuses with the same words at the end and when an organizer sets
// the contest back or moves it. Only the room's clock can tell the two apart.
test("a refused Submit speaks of the end only when the contest is over", async () => {
  const end = Date.parse("2026-12-15T10:00:00Z");
  const say = async (now) => {
    const f = fixture();
    f.shared.now = now;
    f.state.clock = { endsAtMs: end, phase: "running" };
    f.state.submitSolution = async () => {
      throw Object.assign(new f.state.ProctorApiError("contest is not running"), {
        status: 409,
        code: "",
      });
    };
    const errors = [];
    f.state.setSubmissionError = (value) => errors.push(value);
    await f.submit();
    return errors.at(-1);
  };
  const late = "The contest ended before your code arrived. It was not counted.";
  assert.equal(await say(end + 1000), late);
  assert.equal(await say(end - 1000), late, "the server's clock is a moment ahead");
  assert.equal(await say(end - 40 * 60_000), "contest is not running");
});

// Model check S1 (history saturation, 206 actions): a lost accepted reply
// whose row has fallen out of the newest 200 rows of that problem was taken
// as "no row": the key was retired and a second row counted. A full page is
// not proof of absence; the key is kept.
test("a full history page without the row does not retire an old kept key", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Response lost");
  };
  await f.submit(); // key-1 sent, reply lost (the row exists, outside the page)
  f.shared.now += 6 * 60_000;
  const later = Array.from({ length: 200 }, (_, i) => ({
    uid: `later-${i}`,
    problem_label: "B",
    language: "python3",
    status: "completed",
    created_at: new Date(f.shared.now - i * 1000).toISOString(),
    testcases: [],
  }));
  f.state.listMySubmissions = async () => later;
  await f.submit();
  assert.deepEqual(
    f.posts.map((p) => p.idempotencyKey),
    ["key-1", "key-1"],
    "a full page retired the key"
  );
  // A page with room in it is proof: the key is retired.
  f.state.listMySubmissions = async () => later.slice(0, 5);
  f.shared.now += 6 * 60_000;
  await f.submit();
  assert.equal(f.posts.at(-1).idempotencyKey, "key-2");
});

// Model check S1 (settle equality, 7 events): at exactly 300,000 ms after the
// last uncertain send the old key is still in its window and is replayed.
test("at exactly the end of the settle window the kept key is replayed, not retired", async () => {
  const f = fixture();
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  f.shared.now = T0;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  f.state.listMySubmissions = async () => [];
  await f.submit();
  f.shared.now = T0 + 300_000;
  await f.submit();
  assert.deepEqual(
    f.posts.map((p) => p.idempotencyKey),
    ["key-1", "key-1"]
  );
  f.shared.now = T0 + 300_000 + 300_001;
  await f.submit();
  assert.equal(f.posts.at(-1).idempotencyKey, "key-2");
});

// Model check S5 (6 events): a press on A awaits A's history read; the
// candidate moves to B; the read answers. The handler for A sends nothing.
test("a history read for A that answers after the move to B sends nothing for A", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  await f.submit();
  f.shared.now += 6 * 60_000;
  let answer;
  f.state.listMySubmissions = () =>
    new Promise((resolve) => {
      answer = resolve;
    });
  const pending = f.submit();
  await Promise.resolve();
  f.state.activeProblemRef.current = "B";
  answer([]);
  await pending;
  assert.equal(f.posts.length, 1, "a fresh POST for A was sent while B was on screen");
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
  // The press is not dropped silently: A keeps a short note of what happened.
  assert.equal(f.state.error, SUBMIT_SWITCHED_MESSAGE);
});

// Model check S5 (3 events): A's reply arrives while B is on screen. A's
// result is recorded for A (A's receipt, A's retry record), and nothing that
// belongs to another press is cleared.
test("a late reply for A records A's result and leaves other presses' state alone", async () => {
  const f = fixture();
  f.state.loseResponse = false;
  let answer;
  const post = f.state.submitSolution;
  f.state.submitSolution = (...args) =>
    new Promise((resolve) => {
      answer = () => resolve(post(...args));
    });
  const pending = f.submit();
  await Promise.resolve();
  f.state.activeProblemRef.current = "B";
  const otherKey = { problemLabel: "B", idempotencyKey: "key-of-B", sessionId: "session-1" };
  f.state.submitKeyRef.current = otherKey;
  // Another press now holds the in-flight flag.
  f.state.submitPressRef.current += 1;
  answer();
  await pending;
  assert.equal(f.state.allSubmissionsList[0].problem_id, "A", "A's receipt is recorded for A");
  assert.equal(f.shared.store.has(RETRY_KEY), false, "A's retry record is settled");
  assert.equal(f.state.submitKeyRef.current, otherKey, "B's key was cleared");
  assert.equal(f.state.submitInFlightRef.current, true, "another press's busy flag was cleared");
});

// The Submit button as the room renders it, from the same state the handler
// reads. Extracted from client.tsx so the label tested is the label shown.
const buttonFrom = client.indexOf("  const codeInEditor = () =>");
const buttonTo = client.indexOf("\n  });", buttonFrom) + "\n  });".length;
assert.ok(buttonFrom >= 0 && buttonTo > buttonFrom);
const buttonSource = ts.transpileModule(`${client.slice(buttonFrom, buttonTo)}\nsubmitButton;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
function shownLabel(f) {
  const s = f.state;
  const qId = s.questions[s.activeQ].id;
  return vm.runInNewContext(buttonSource, {
    deriveSubmitButton,
    isUiBlockingPending,
    keptRetryRecord,
    replayArmed,
    sendableDraft,
    workspaceFromFiles,
    serverNow: () => 0,
    isSubmitting: false,
    submissionError: s.error ?? null,
    submissionFailure: s.error ? { outcome: s.outcome } : null,
    shownOutcome,
    sessionId: s.sessionId,
    isEditorEmpty: false,
    submissionsList: [],
    armedReplay: s.armedReplay,
    currentQId: qId,
    currentQuestion: s.questions[s.activeQ],
    currentCode: s.editorFiles[0].content,
    editorFiles: s.editorFiles,
    questionEntrypoints: s.questionEntrypoints,
    selectedLanguage: s.selectedLanguage,
    toLanguageId: s.toLanguageId,
    retryStore: s.retryStore,
    acknowledgedSubmitKeysRef: s.acknowledgedSubmitKeysRef,
    submitKeyRef: s.submitKeyRef,
    staleReplayConfirmedRef: s.staleReplayConfirmedRef,
  }).label;
}
const ARMED = "Send earlier code again";

// The button said "Submit Failed" for every message, also when the server had
// the code. A candidate who reads that submits again, or gives the problem up.
test("the button tells a lost reply from a received submission", async () => {
  const f = fixture();
  await f.submit();
  assert.equal(f.accepted.size, 1, "the server has it, the reply was lost");
  assert.equal(shownLabel(f), "Submit again");
  assert.equal(submitMessageStatus(f.state.outcome), "warning");

  f.state.loseResponse = false;
  await f.submit();
  assert.equal(f.accepted.size, 1, "not counted twice");
  assert.match(f.state.error, /Confirmed an earlier submission request/);
  assert.equal(shownLabel(f), "Submitted");
  assert.equal(submitMessageStatus(f.state.outcome), "info");

  // Other code in the editor has not been submitted by anyone.
  f.state.editorFiles = [{ id: "main", content: "a better answer" }];
  assert.equal(shownLabel(f), "Submit");
});

test("earlier code that arrived does not make the editor's code look submitted", async () => {
  const f = fixture();
  await f.submit();
  f.state.editorFiles = [{ id: "main", content: "a better answer" }];
  await f.submit();
  assert.equal(shownLabel(f), ARMED);
  f.state.loseResponse = false;
  await f.submit();
  assert.match(f.state.error, /The code now in the editor was not submitted\. Press Submit/);
  assert.equal(shownLabel(f), "Submit");
});

test("a submission the server turned down still says that it failed", async () => {
  const f = fixture();
  f.state.submitSolution = async () => {
    throw Object.assign(new f.state.ProctorApiError("Too large"), { status: 413 });
  };
  await f.submit();
  assert.equal(shownLabel(f), "Submit Failed");
  assert.equal(submitMessageStatus(f.state.outcome), "error");
});

// Review of 39743e4, PROBE D5: A's reply is lost and its key kept; the
// candidate edits A and is told the earlier code will be sent again; submits
// on B; comes back to A. The button and the next press must say the same.
test("after a submission on another problem, A's button and A's next press agree", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.shared.perf = 1000;
  await f.submit(); // A: reply lost, key kept with "answer one"
  f.state.editorFiles = [{ id: "main", content: "answer two" }];
  f.shared.now += 1000;
  await f.submit(); // announced
  assert.equal(f.posts.length, 1);
  assert.equal(shownLabel(f), ARMED, "the announcement shows on A");
  // B
  f.state.activeProblemRef.current = "B";
  f.state.activeQ = 1;
  f.state.editorFiles = [{ id: "main", content: "b code" }];
  f.shared.now += 5000;
  f.shared.perf += 5000;
  assert.notEqual(shownLabel(f), ARMED, "A's announcement is not shown on B");
  await f.submit();
  assert.equal(f.posts.at(-1).problemLabel, "B");
  // Back on A
  f.state.activeProblemRef.current = "A";
  f.state.activeQ = 0;
  f.state.editorFiles = [{ id: "main", content: "answer two" }];
  f.state.error = null;
  assert.equal(shownLabel(f), ARMED, "back on A the button still says what the press sends");
  f.shared.now += 5000;
  f.shared.perf += 5000;
  await f.submit();
  assert.equal(f.posts.at(-1).problemLabel, "A");
  assert.equal(f.posts.at(-1).source, "answer one", "the press under the label replays A");
});

// The other half of the same rule: a press under a button that does not say
// "Send earlier code again" never sends the earlier code; it announces again.
test("a press under a button that does not show the replay announces again and sends nothing", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.shared.perf = 1000;
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    throw new Error("Request never arrived");
  };
  await f.submit(); // key-1 lost
  f.state.editorFiles = [{ id: "main", content: "answer two" }];
  f.shared.now += 1000;
  await f.submit(); // announced
  f.shared.now += 5000;
  f.shared.perf += 5000;
  await f.submit(); // the replay, lost again: the key is kept, the label settled
  assert.equal(f.posts.length, 2);
  assert.equal(f.posts[1].source, "answer one");
  assert.notEqual(shownLabel(f), ARMED, "the label was settled by the replay");
  f.shared.now += 5000;
  f.shared.perf += 5000;
  await f.submit();
  assert.equal(f.posts.length, 2, "the earlier code was sent again under a plain label");
  assert.equal(f.state.error, SUBMIT_STALE_CONFIRM_MESSAGE);
  assert.equal(shownLabel(f), ARMED, "the button now says what the next press sends");
  f.shared.now += 5000;
  f.shared.perf += 5000;
  await f.submit();
  assert.equal(f.posts.length, 3);
  assert.equal(f.posts[2].source, "answer one");
});

// Mutant S20: settling a press on B must not clear A's announcement.
test("a press on B leaves A's armed state alone", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.shared.perf = 1000;
  await f.submit();
  f.state.editorFiles = [{ id: "main", content: "answer two" }];
  f.shared.now += 1000;
  await f.submit();
  assert.equal(f.state.armedReplay, "A");
  f.state.activeProblemRef.current = "B";
  f.state.activeQ = 1;
  f.state.editorFiles = [{ id: "main", content: "b code" }];
  await f.submit();
  assert.equal(f.state.armedReplay, "A");
});

test("the retry record a label reads is the one a press would replay", () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null };
  const rec = {
    sessionId: "s",
    problemLabel: "A",
    language: "cpp17",
    source: "x",
    idempotencyKey: "k1",
  };
  store.set("ams_pending_submission:s:A", JSON.stringify(rec));
  assert.equal(keptRetryRecord(storage, "s", "A", {}, null)?.idempotencyKey, "k1");
  assert.equal(
    keptRetryRecord(storage, "s", "A", { "ams_pending_submission:s:A": "k1" }, null),
    null
  );
  const held = { ...rec, idempotencyKey: "k2" };
  assert.equal(
    keptRetryRecord(storage, "s", "A", { "ams_pending_submission:s:A": "k1" }, held)
      ?.idempotencyKey,
    "k2"
  );
  assert.equal(keptRetryRecord(storage, "s", "B", {}, held), null, "another problem's key");
  assert.equal(keptRetryRecord(null, "s", "A", {}, null), null);
  const throwing = {
    getItem: () => {
      throw new Error("blocked");
    },
  };
  assert.equal(keptRetryRecord(throwing, "s", "A", {}, null), null);
  assert.equal(readRetryRecord("{", "s", "A", undefined), null);
  assert.equal(replayArmed("k1", rec, sendableDraft("cpp17", "y", null)), true);
  assert.equal(replayArmed("k1", rec, sendableDraft("cpp17", "x", null)), false);
  assert.equal(replayArmed("k1", rec, sendableDraft("py3", "x", null)), true, "language counts");
  assert.equal(replayArmed("k2", rec, sendableDraft("cpp17", "y", null)), false);
  assert.equal(replayDiffers(rec, sendableDraft("cpp17", "x", null)), false);
});

// D-07: a 401 on Submit showed the raw "invalid or expired token", left the
// button as it was, and the sign-out came only at the next heartbeat about a
// minute later. It now goes to the room's own 401 handling at once, and the
// submission's retry key stays for the same candidate signing back in.
test("a 401 on Submit goes to the room's sign-in check and keeps the retry key", async () => {
  const f = fixture();
  f.state.submitSolution = async (_s, payload) => {
    f.posts.push({ ...payload });
    const e = new f.state.ProctorApiError("invalid or expired token");
    e.status = 401;
    throw e;
  };
  await f.submit();
  assert.equal(f.state.authRefused.length, 1, "the room's 401 handling was not told");
  assert.equal(f.state.authRefused[0].status, 401);
  assert.equal(f.state.error, signInCheckMessage("Submit", f.state.questions, []));
  assert.doesNotMatch(f.state.error, /invalid or expired token/);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, "key-1");
  assert.equal(f.state.submitInFlightRef.current, false);
});

test("other refusals do not go to the sign-in check", async () => {
  for (const status of [403, 409, 500]) {
    const f = fixture();
    f.state.submitSolution = async () => {
      const e = new f.state.ProctorApiError("refused");
      e.status = status;
      throw e;
    };
    await f.submit();
    assert.equal(f.state.authRefused.length, 0, `status ${status}`);
  }
});

// Mutants S4, S5 (review of #541): on a multi-file problem a kept request
// whose files alone, or whose entrypoint alone, differ from the editor's is
// not the editor's code, so its replay is announced and labelled.
test("a multi-file replay differs when only its files or only its entrypoint differ", () => {
  const files = [
    { path: "main.cpp", content: "int main() {}" },
    { path: "lib.cpp", content: "int f() { return 1; }" },
  ];
  const workspace = (sourceFiles, entrypoint) => ({
    source_files: sourceFiles,
    entrypoint,
    compilation_units: sourceFiles.map((file) => file.path),
  });
  const kept = {
    sessionId: "s",
    problemLabel: "A",
    idempotencyKey: "k",
    ...sendableDraft("cpp17", "int main() {}", workspace(files, "main.cpp")),
  };
  assert.equal(
    replayDiffers(kept, sendableDraft("cpp17", "int main() {}", workspace(files, "main.cpp"))),
    false
  );
  const otherLib = [files[0], { path: "lib.cpp", content: "int f() { return 2; }" }];
  const onlyFiles = sendableDraft("cpp17", "int main() {}", workspace(otherLib, "main.cpp"));
  assert.equal(replayDiffers(kept, onlyFiles), true, "only the files differ");
  assert.equal(replayArmed("k", kept, onlyFiles), true);
  const onlyEntry = sendableDraft("cpp17", "int main() {}", workspace(files, "lib.cpp"));
  assert.equal(replayDiffers(kept, onlyEntry), true, "only the entrypoint differs");
  assert.equal(replayArmed("k", kept, onlyEntry), true);
});

// Mutant S13: a stored record of another session is never this session's.
test("a stored retry record of another session is not read as this session's", () => {
  const record = JSON.stringify({
    sessionId: "other",
    problemLabel: "A",
    language: "cpp17",
    source: "x",
    idempotencyKey: "k",
  });
  assert.equal(readRetryRecord(record, "s", "A", undefined), null);
  assert.equal(readRetryRecord(record, "other", "A", undefined)?.idempotencyKey, "k");
});

// Supplemental S4 (model check of v5.11.0): Submit keeps the code it sends in
// its retry record, the candidate edits while the POST is pending, and the
// device then refuses the draft write, so the newer edit is only in the
// editor. A 401 then said "your code stays on this device" anyway. The real
// Submit handler and the real local save run against one shared store.
const localSaveStart = client.indexOf("  function writeLocalAnswerBuffer(): boolean {");
const localSaveEnd = client.indexOf("  // Offers the next kept copy", localSaveStart);
assert.ok(localSaveStart >= 0 && localSaveEnd > localSaveStart);
const localSave = ts.transpileModule(
  client.slice(draftStart, draftEnd) + client.slice(localSaveStart, localSaveEnd),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;
const SAVED_SIGN_IN_MESSAGE =
  "The exam server did not accept your sign-in. Checking it again now: if it has expired, you will be asked to sign in again, and your code stays on this device. If this screen stays open, press Submit again.";

async function submitEditThen401(mode) {
  const f = fixture();
  const full = { on: false };
  const store = f.shared.store;
  Object.assign(f.state, {
    questions: [
      { id: "A", title: "Two Sums" },
      { id: "B", title: "Paths" },
    ],
    editorFiles: [{ id: "main", content: "older-submit-source" }],
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        if (full.on) throw new Error("QuotaExceededError");
        store.set(key, String(value));
      },
      removeItem: (key) => store.delete(key),
    },
    // A held problem's buffer is not replaced (the held-memory variant).
    settledDraftsRef: { current: new Set() },
    heldDraftsRef: { current: new Set(mode === "held" ? ["A"] : []) },
    writeAnswerBuffer,
    draftSync: Object.assign(new DraftSync(), { listRead: true, revisions: { A: 2 } }),
    unsavedOnDeviceRef: { current: [] },
    setUnsavedOnDevice: () => {},
  });
  const save = () =>
    new Function(...Object.keys(f.state), `${localSave}; return writeLocalAnswerBuffer();`)(
      ...Object.values(f.state)
    );
  assert.equal(save(), mode !== "held");
  let refuse;
  f.state.submitSolution = (_s, payload) => {
    f.posts.push({ ...payload });
    return new Promise((_resolve, reject) => {
      refuse = reject;
    });
  };
  const pending = f.submit();
  for (let i = 0; i < 20 && !refuse; i++) await Promise.resolve();
  assert.equal(typeof refuse, "function", "the POST was not sent");
  // The edit comes after the POST exists, and only then does storage fill.
  f.state.editorFiles = [{ id: "main", content: "newer-editor-code" }];
  full.on = mode === "quota";
  const saved = save();
  const e = new f.state.ProctorApiError("invalid or expired token");
  e.status = 401;
  refuse(e);
  await pending;
  return { f, saved, store };
}

test("a 401 after a healthy save keeps the assurance that the code stays on this device", async () => {
  const { f, saved, store } = await submitEditThen401("healthy");
  assert.equal(saved, true);
  assert.deepEqual(f.state.unsavedOnDeviceRef.current, []);
  assert.ok([...store.values()].some((v) => v.includes("newer-editor-code")));
  assert.equal(f.state.error, SAVED_SIGN_IN_MESSAGE);
});

for (const mode of ["quota", "held"]) {
  test(`a 401 does not promise an edit the device refused (${mode})`, async () => {
    const { f, saved, store } = await submitEditThen401(mode);
    assert.equal(saved, false);
    assert.deepEqual(f.state.unsavedOnDeviceRef.current, ["A"]);
    // What is really stored: the submitted code in the retry record, and
    // nowhere the newer edit.
    assert.equal(JSON.parse(store.get(RETRY_KEY)).source, "older-submit-source");
    assert.equal(
      [...store.values()].some((v) => v.includes("newer-editor-code")),
      false
    );
    assert.equal(f.state.authRefused.length, 1);
    const message = f.state.error;
    assert.doesNotMatch(message, /your code stays on this device/i);
    assert.match(message, /did not accept your sign-in/);
    assert.match(message, /The code you submitted stays on this device/);
    assert.match(message, /code in the editor for Two Sums is not saved on this device/);
    assert.doesNotMatch(message, /Paths/, "a saved problem is not named");
    assert.match(message, /press Submit again\.$/);
    assert.doesNotMatch(message, /\u2014|\u2013/);
  });
}

test("the sign-in message names only what is stored, for Submit and for Run", () => {
  const problems = [
    { id: "A", title: "Two Sums" },
    { id: "B", title: "Paths" },
  ];
  assert.equal(signInCheckMessage("Submit", problems, []), SAVED_SIGN_IN_MESSAGE);
  assert.equal(
    signInCheckMessage("Run", problems, []),
    SAVED_SIGN_IN_MESSAGE.replace("press Submit", "press Run")
  );
  const run = signInCheckMessage("Run", problems, ["B", "A"]);
  assert.doesNotMatch(run, /stays on this device/, "Run keeps no submitted code");
  assert.match(run, /code in the editor for Two Sums, Paths is not saved on this device/);
  assert.match(run, /press Run again\.$/);
});

test("a 401 on a Run poll says which editor code is not saved on this device", async () => {
  const { writes } = await pollWith(refusal(401), [0, 0, 0], ["B"]);
  const [, [, slice]] = writes;
  assert.doesNotMatch(slice.error, /stays on this device/);
  assert.match(slice.error, /code in the editor for Paths is not saved on this device/);
});

// The submit rate limit (429 with Retry-After): one request, a message that
// says how long, the code untouched, and a fresh key for the next press.
test("a rate-limited Submit sends once, names the wait and frees the next press", async () => {
  const f = fixture();
  let limited = true;
  const post = f.state.submitSolution;
  f.state.loseResponse = false;
  f.state.submitSolution = async (sessionId, payload) => {
    if (!limited) return post(sessionId, payload);
    f.posts.push({ ...payload });
    const error = new f.state.ProctorApiError("Not submitted: wait. Try again in 12 seconds.");
    error.status = 429;
    error.code = "";
    error.detail = { retry_after: 12 };
    throw error;
  };
  await f.submit();
  assert.equal(f.posts.length, 1, "a rate limit was retried");
  assert.deepEqual(f.state.delays, []);
  assert.match(f.state.error, /Try again in 12 seconds\. Your code is still in the editor\./);
  limited = false;
  await f.submit();
  assert.equal(f.accepted.size, 1);
  assert.notEqual(f.posts[1].idempotencyKey, f.posts[0].idempotencyKey);
});

test("a rate limit on an unconfirmed submission names the wait and keeps its key", async () => {
  const f = fixture();
  f.shared.now = Date.parse("2026-12-15T10:00:00Z");
  f.state.submitSolution = async () => {
    throw new Error("Request never arrived");
  };
  await f.submit();
  const kept = JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey;
  f.shared.now += 60_000;
  f.state.submitSolution = async () => {
    const error = new f.state.ProctorApiError("Request failed (429).");
    error.status = 429;
    error.code = "";
    error.detail = { retry_after: 12 };
    throw error;
  };
  await f.submit();
  assert.match(f.state.error, /Try again in 12 seconds\..*may still be recorded/);
  assert.equal(JSON.parse(f.shared.store.get(RETRY_KEY)).idempotencyKey, kept);
});

test("a submission answered with a page that is not the server's is settled by the same key", async (t) => {
  const f = fixture();
  const rows = new Map();
  const keys = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = JSON.parse(init.body);
    keys.push(body.idempotency_key);
    if (!rows.has(body.idempotency_key))
      rows.set(body.idempotency_key, {
        uid: `attempt-${rows.size + 1}`,
        problem_label: body.problem_label,
        status: "queued",
        created_at: new Date().toISOString(),
        testcases: [],
      });
    return keys.length === 1
      ? new Response("<html>Wi-Fi sign-in</html>", { status: 200 })
      : Response.json(rows.get(body.idempotency_key));
  });
  f.state.submitSolution = api.submit;
  f.state.ProctorApiError = api.ProctorApiError;
  await f.submit();
  assert.equal(f.state.error, SUBMIT_UNKNOWN_MESSAGE);
  assert.equal(f.state.outcome, "again");
  await f.submit();
  assert.match(f.state.error, /Confirmed an earlier submission request/);
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(rows.size, 1, "one submission");
});
