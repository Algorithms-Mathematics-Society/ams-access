import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  attemptsForProblem,
  isPendingSubmissionStatus,
  isUiBlockingPending,
  JUDGING_LOCKOUT_MAX_MS,
  judgingLockLeftMs,
  normalizeAttemptForRunResult,
  normalizeSubmissionVerdict,
  resolveRunResultRefresh,
  shouldAutoExpandAttempt,
  shownOutcome,
} from "./submission-state.ts";

function makeAttempt(overrides = {}) {
  return {
    id: "attempt-1",
    problem_id: "problem-1",
    attempt_no: 1,
    language: "cpp17",
    status: "DONE",
    score: 0,
    created_at: "2025-01-01T00:00:00Z",
    ...overrides,
  };
}

test("submission state helpers normalize backend attempts", () => {
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ status: "QUEUED" })), "QUEUED");
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ status: "RUNNING" })), "RUNNING");
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ final_verdict: "AC" })), "AC");
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ final_verdict: "CE" })), "CE");
  // "judging never completed" is `SE`, the judge's own name for it. This
  // asserted `IE` against a `status === "FAILED" ? "IE" : "IE"` tautology,
  // which could not have failed whatever the input.
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ status: "FAILED" })), "SE");
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ final_verdict: "SE" })), "SE");
  // Kept as an alias so stored verdicts from before the rename still render.
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ final_verdict: "IE" })), "IE");

  const normalized = normalizeAttemptForRunResult(
    makeAttempt({
      final_verdict: "CE",
      error_message: "generic worker failure",
      compile_output: "main.cpp:1: error: expected ';'",
    })
  );

  assert.equal(normalized.status, "CE");
  assert.equal(normalized.compile_output, "main.cpp:1: error: expected ';'");
  assert.equal(normalized.stderr, "generic worker failure");
  assert.equal(isPendingSubmissionStatus("QUEUED"), true);
  assert.equal(isPendingSubmissionStatus("RUNNING"), true);
  assert.equal(isPendingSubmissionStatus("DONE"), false);
  assert.equal(
    shouldAutoExpandAttempt(
      makeAttempt({ id: "attempt-1", status: "DONE", final_verdict: "WA" }),
      makeAttempt({ id: "attempt-1", status: "RUNNING" })
    ),
    true
  );
});

test("isUiBlockingPending age-bounds the Judging… lockout", () => {
  const NOW = Date.parse("2026-07-04T10:00:00Z");

  // Fresh pending (age 0) blocks.
  assert.equal(isUiBlockingPending("QUEUED", new Date(NOW).toISOString(), NOW), true);
  assert.equal(isUiBlockingPending("RUNNING", new Date(NOW).toISOString(), NOW), true);

  // Pending at exactly maxAge does NOT block (strict <).
  const atMaxAge = new Date(NOW - JUDGING_LOCKOUT_MAX_MS).toISOString();
  assert.equal(isUiBlockingPending("QUEUED", atMaxAge, NOW), false);

  // Pending older than maxAge does NOT block.
  const olderThanMax = new Date(NOW - JUDGING_LOCKOUT_MAX_MS - 1).toISOString();
  assert.equal(isUiBlockingPending("QUEUED", olderThanMax, NOW), false);

  // Just under maxAge still blocks.
  const justUnderMax = new Date(NOW - JUDGING_LOCKOUT_MAX_MS + 1).toISOString();
  assert.equal(isUiBlockingPending("QUEUED", justUnderMax, NOW), true);

  // Terminal statuses never block regardless of age, even if "created" is fresh.
  for (const status of ["DONE", "AC", "WA", "TLE", "MLE", "RE", "CE", "OLE", "IE", "FAILED"]) {
    assert.equal(isUiBlockingPending(status, new Date(NOW).toISOString(), NOW), false);
  }

  // Missing/garbage created_at does NOT block (unknown age -> never trap; server backstops).
  assert.equal(isUiBlockingPending("QUEUED", null, NOW), false);
  assert.equal(isUiBlockingPending("QUEUED", undefined, NOW), false);
  assert.equal(isUiBlockingPending("QUEUED", "", NOW), false);
  assert.equal(isUiBlockingPending("QUEUED", "not-a-date", NOW), false);
});

test("resolveRunResultRefresh is strictly id-keyed, never adopts another attempt (the cross-write regression pin)", () => {
  const prevRun = {
    id: "run-1",
    attempt_no: 1,
    status: "AC",
    runtime_ms: 12,
    memory_kb: 2048,
    compile_output: null,
    stderr: null,
  };
  // THE REPRO SHAPE: raw list contains only newer SUBMIT attempts. The old
  // `?? filtered[0]` fallback returned the newest submission (WA/340ms) here.
  const submitsOnly = [
    makeAttempt({
      id: "sub-2",
      attempt_no: 2,
      status: "DONE",
      final_verdict: "WA",
      runtime_ms: 340,
      memory_kb: 9001,
    }),
    makeAttempt({ id: "sub-3", attempt_no: 3, status: "QUEUED" }),
  ];
  const out = resolveRunResultRefresh(prevRun, submitsOnly);
  assert.equal(out, prevRun); // unchanged, same reference
  assert.equal(out.id, "run-1");
  assert.notEqual(out.status, "WA"); // the old bug asserted impossible
  assert.notEqual(out.runtime_ms, 340);

  // Sensitivity: the id-match arm DOES refresh, same id, later verdict.
  const withRunRow = [
    ...submitsOnly,
    makeAttempt({
      id: "run-1",
      attempt_no: 1,
      status: "DONE",
      final_verdict: "TLE",
      runtime_ms: 2000,
      memory_kb: 4096,
    }),
  ];
  const refreshed = resolveRunResultRefresh(prevRun, withRunRow);
  assert.equal(refreshed.id, "run-1");
  assert.equal(refreshed.status, "TLE");
  assert.equal(refreshed.runtime_ms, 2000);
});

test("resolveRunResultRefresh null/empty edges", () => {
  assert.equal(resolveRunResultRefresh(null, [makeAttempt({})]), null);
  const prevRun = {
    id: "run-9",
    attempt_no: 1,
    status: "QUEUED",
    runtime_ms: null,
    memory_kb: null,
    compile_output: null,
    stderr: null,
  };
  assert.equal(resolveRunResultRefresh(prevRun, []), prevRun);
});

// ── the Attempts panel shows one problem's history, not the contest's ──────
//
// The room used to store this list, written from whatever problem was active
// when the fetch was issued. A fetch outlives that problem, so a reply could
// land under the wrong tab and stay there.

test("attemptsForProblem keeps only the asked-for problem", () => {
  const all = [
    makeAttempt({ id: "a1", problem_id: "A", attempt_no: 1 }),
    makeAttempt({ id: "b1", problem_id: "B", attempt_no: 1 }),
    makeAttempt({ id: "a2", problem_id: "A", attempt_no: 2 }),
  ];
  assert.deepEqual(
    attemptsForProblem(all, "A").map((a) => a.id),
    ["a2", "a1"],
    "B's attempt must not appear under A, and A's must be newest-first"
  );
  assert.deepEqual(
    attemptsForProblem(all, "B").map((a) => a.id),
    ["b1"]
  );
});

test("attemptsForProblem shows nothing for a problem with no attempts", () => {
  const all = [makeAttempt({ id: "a1", problem_id: "A" })];
  assert.deepEqual(attemptsForProblem(all, "C"), []);
});

test("attemptsForProblem never falls back to the whole contest", () => {
  // The failure being guarded: an empty or unknown label showing every
  // attempt in the contest, which is what a `?? all` fallback would do.
  const all = [
    makeAttempt({ id: "a1", problem_id: "A" }),
    makeAttempt({ id: "b1", problem_id: "B" }),
  ];
  assert.deepEqual(attemptsForProblem(all, ""), [], "no label means no rows, not all rows");
});

test("attemptsForProblem hides a submission the server could not attribute", () => {
  // `_to_out` sends problem_label: "" when a submission has no
  // contest_problem_id. Such a row belongs under no problem rather than all.
  const all = [
    makeAttempt({ id: "orphan", problem_id: "" }),
    makeAttempt({ id: "a1", problem_id: "A" }),
  ];
  assert.deepEqual(
    attemptsForProblem(all, "A").map((a) => a.id),
    ["a1"]
  );
});

test("attemptsForProblem does not mutate what it is given", () => {
  // It sorts, and sorting the caller's array in place would reorder the
  // all-problems list the question rail badges are built from.
  const all = [
    makeAttempt({ id: "a1", problem_id: "A", attempt_no: 1 }),
    makeAttempt({ id: "a2", problem_id: "A", attempt_no: 2 }),
  ];
  const order = all.map((a) => a.id);
  attemptsForProblem(all, "A");
  assert.deepEqual(
    all.map((a) => a.id),
    order
  );
});

// B-03: an interactive problem's Run can end ILE. It is a verdict about the
// candidate's program, and must read as one, exactly as a Submit does.
test("a Run that ends ILE keeps its verdict instead of becoming a judge failure", async () => {
  const { resultSummary } = await import("./result-summary.ts");
  const { VERDICT_COLORS, VERDICT_BG, VERDICT_BORDER } =
    await import("./components/verdict-styles.ts");
  const { readFileSync } = await import("node:fs");
  const attempt = makeAttempt({ status: "COMPLETED", final_verdict: "ILE" });
  assert.equal(normalizeSubmissionVerdict(attempt), "ILE");
  const shown = normalizeAttemptForRunResult(attempt).status;
  assert.equal(resultSummary(shown).title, "Idleness limit exceeded");
  assert.equal(resultSummary(shown).tone, "failure");
  for (const table of [VERDICT_COLORS, VERDICT_BG, VERDICT_BORDER]) assert.ok(table.ILE);
  const client = roomSource();
  assert.match(client, /ILE: "Idleness limit exceeded",/);
  // An unknown verdict is still "judging never completed", never a pass.
  assert.equal(normalizeSubmissionVerdict(makeAttempt({ final_verdict: "??" })), "SE");
});

// B-15: `created_at` is the server's time, so the lock's age must be measured
// on the server's clock. A device clock four minutes fast used to drop the lock
// one second after a submit; four minutes slow held a stuck row for seven.
test("the Judging lock is measured on the server clock, whatever the device clock says", async () => {
  const serverNow = Date.parse("2026-12-15T10:00:01Z");
  const createdAt = "2026-12-15T10:00:00Z";

  // The room's own Submit button expression, run with a device clock four
  // minutes fast and a server clock one second after the submission.
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const ts = (await import("typescript")).default;
  const { deriveSubmitButton } = await import("./submit-button.ts");
  const client = roomSource();
  const from = client.indexOf("  const codeInEditor = () =>");
  const to = client.indexOf("\n  });", from) + "\n  });".length;
  assert.ok(from >= 0 && to > from);
  const { outputText } = ts.transpileModule(`${client.slice(from, to)}\nsubmitButton;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  const fastDate = class extends Date {
    static now() {
      return serverNow + 4 * 60_000;
    }
  };
  const button = vm.runInNewContext(outputText, {
    Date: fastDate,
    deriveSubmitButton,
    isUiBlockingPending,
    serverNow: () => serverNow,
    isSubmitting: false,
    submissionError: null,
    submissionFailure: null,
    shownOutcome,
    sessionId: "s1",
    isEditorEmpty: false,
    submissionsList: [makeAttempt({ status: "QUEUED", created_at: createdAt })],
    armedReplay: null,
    currentQId: "A",
    submitKeyRef: { current: null },
    staleReplayConfirmedRef: { current: null },
    currentCode: "",
  });
  assert.equal(button.label, "Judging…");
  assert.equal(button.disabled, true);

  assert.equal(isUiBlockingPending("QUEUED", createdAt, serverNow), true);
  // What the two skewed device clocks would have answered: the bug.
  assert.equal(isUiBlockingPending("QUEUED", createdAt, serverNow + 4 * 60_000), false);
  const stuck = serverNow + JUDGING_LOCKOUT_MAX_MS;
  assert.equal(isUiBlockingPending("QUEUED", createdAt, stuck), false);
  assert.equal(isUiBlockingPending("QUEUED", createdAt, stuck - 4 * 60_000), true);
});

// B-02: which refusals of a Submit retire its idempotency key.
test("submitRefusal retires a key only on an answer that is final for that key", async () => {
  const {
    submitRefusal,
    SUBMIT_NOT_COUNTED_MESSAGE,
    SUBMIT_NOT_STORED_MESSAGE,
    SUBMIT_UNKNOWN_MESSAGE,
  } = await import("./submission-state.ts");
  assert.deepEqual(
    submitRefusal({ status: 503, code: "submission_failed", message: "Contact an invigilator." }),
    { retireKey: true, probe: false, message: SUBMIT_NOT_COUNTED_MESSAGE }
  );
  assert.deepEqual(submitRefusal({ status: 503, code: "submission_storage_unavailable" }), {
    retireKey: true,
    probe: false,
    message: SUBMIT_NOT_STORED_MESSAGE,
  });
  // After an earlier send of the same key ended unknown, that request may still
  // store the row: the key is kept and the outcome stays unknown.
  // The same for every definitive-looking refusal of such a key: it asks for
  // history to settle it (V-02). submission_failed is final for the key itself.
  for (const error of [
    { status: 503, code: "submission_storage_unavailable" },
    { status: 409, message: "session is abandoned, not accepting submissions" },
    { status: 422, message: "bad" },
  ])
    assert.deepEqual(submitRefusal(error, true), {
      retireKey: false,
      probe: false,
      message: SUBMIT_UNKNOWN_MESSAGE,
      resolve: true,
    });
  assert.equal(submitRefusal({ status: 503, code: "submission_failed" }, true).retireKey, true);
  for (const error of [
    { status: 503, code: "", message: "no queue is configured for dispatch" },
    { status: 503, message: "Request failed (503)." },
    { status: 503, code: "something_new" },
  ])
    assert.deepEqual(submitRefusal(error), {
      retireKey: false,
      probe: true,
      message: SUBMIT_UNKNOWN_MESSAGE,
    });
  for (const text of [
    SUBMIT_NOT_COUNTED_MESSAGE,
    SUBMIT_NOT_STORED_MESSAGE,
    SUBMIT_UNKNOWN_MESSAGE,
  ])
    assert.doesNotMatch(text, /was recorded|\u2014/);
  // The unknown case is a pool or proxy failure as often as a judge one: it
  // names the exam server, says the submission was not confirmed, and that a
  // second press cannot count twice.
  assert.match(SUBMIT_UNKNOWN_MESSAGE, /exam server did not confirm this submission/);
  assert.match(SUBMIT_UNKNOWN_MESSAGE, /not be counted twice/);
  assert.doesNotMatch(SUBMIT_UNKNOWN_MESSAGE, /judge/i);
  for (const status of [400, 403, 404, 409, 413, 422])
    assert.deepEqual(submitRefusal({ status, message: "the server's sentence" }), {
      retireKey: true,
      probe: false,
      message: "the server's sentence",
    });
  // Pressed in the last second: what the candidate needs to know is whether it counts.
  for (const message of ["contest is not running", "this contest has ended"]) {
    assert.deepEqual(submitRefusal({ status: 409, message }, false, true), {
      retireKey: true,
      probe: false,
      message: "The contest ended before your code arrived. It was not counted.",
    });
    // An earlier send of it may have arrived in time.
    const again = submitRefusal({ status: 409, message }, true, true);
    assert.equal(again.message, SUBMIT_UNKNOWN_MESSAGE);
    // The server says the same of a contest that was moved, archived or set back
    // to draft. There is time left then: nothing has ended.
    assert.deepEqual(submitRefusal({ status: 409, message }, false, false), {
      retireKey: true,
      probe: false,
      message,
    });
  }
  // The end explains no other refusal.
  assert.equal(
    submitRefusal({ status: 409, message: "session is" }, false, true).message,
    "session is"
  );
  // Anything else is uncertain: the key stays and nothing is replayed unasked.
  // Without an answer the candidate reads that pressing again is safe.
  for (const [status, message] of [
    ...[0, 408, 500, 502, 504, undefined].map((status) => [status, SUBMIT_UNKNOWN_MESSAGE]),
    ...[401, 426].map((status) => [status, "The server's own words."]),
  ])
    assert.deepEqual(submitRefusal({ status, message: "The server's own words." }), {
      retireKey: false,
      probe: false,
      message,
    });
});

// B-09, and the cost at 10,000 candidates: quick while a verdict is likely,
// then slower with the submission's age, never two clients in step.
test("verdictPollDelayMs backs off with age and stops when nothing is pending", async () => {
  const { verdictPollDelayMs } = await import("./submission-state.ts");
  const NOW = Date.parse("2026-12-15T10:00:00Z");
  const row = (problem, status, ageMs) =>
    makeAttempt({ problem_id: problem, status, created_at: new Date(NOW - ageMs).toISOString() });
  // random 0.5 is the middle of the jitter: no change.
  const delay = (rows, active = "A", random = () => 0.5) =>
    verdictPollDelayMs(rows, active, NOW, new Set(), random);
  assert.equal(delay([]), 0);
  assert.equal(delay([row("A", "COMPLETED", 1_000)]), 0);
  assert.equal(delay([row("A", "QUEUED", 1_000)]), 1500);
  assert.equal(delay([row("A", "RUNNING", 15_000)]), 3000);
  assert.equal(delay([row("A", "RUNNING", 60_000)]), 5000);
  assert.equal(delay([row("A", "RUNNING", 5 * 60_000)]), 15_000);
  assert.equal(delay([row("A", "RUNNING", 60 * 60_000)]), 15_000);
  // Elsewhere: only the rail shows it, so never faster than 5 s, never off.
  assert.equal(delay([row("A", "QUEUED", 1_000)], "B"), 5000);
  assert.equal(delay([row("A", "RUNNING", 60 * 60_000)], "B"), 15_000);
  // The fastest reason wins when there are several.
  assert.equal(delay([row("A", "RUNNING", 60 * 60_000), row("B", "QUEUED", 1_000)], "B"), 1500);
  // A row with no readable time still settles, at the slow rate.
  assert.equal(delay([makeAttempt({ problem_id: "A", status: "QUEUED", created_at: "" })]), 15_000);
  // Jitter: 20 percent either way.
  assert.equal(
    delay([row("A", "QUEUED", 1_000)], "A", () => 0),
    1200
  );
  assert.equal(
    delay([row("A", "QUEUED", 1_000)], "A", () => 1),
    1800
  );
});

// Review F6: a pending row no read can reach (see refreshSubmissionHistory)
// does not drive the poll for ever.
test("verdictPollDelayMs skips rows marked unreachable", async () => {
  const { verdictPollDelayMs } = await import("./submission-state.ts");
  const NOW = Date.parse("2026-12-15T10:00:00Z");
  const stuck = makeAttempt({
    id: "old",
    problem_id: "A",
    status: "QUEUED",
    created_at: new Date(NOW - 60 * 60_000).toISOString(),
  });
  assert.equal(verdictPollDelayMs([stuck], "A", NOW, new Set(["old"])), 0);
  assert.notEqual(verdictPollDelayMs([stuck], "A", NOW, new Set()), 0);
});

// A failing API must get fewer requests, not the same number, and its own
// Retry-After is a floor.
test("failed verdict reads back off and honour the server's Retry-After", async () => {
  const { failedPollDelayMs } = await import("./submission-state.ts");
  const top = () => 1;
  assert.equal(failedPollDelayMs(1, 0, top), 6000);
  assert.equal(failedPollDelayMs(2, 0, top), 10_000);
  assert.equal(failedPollDelayMs(9, 0, top), 32_000);
  assert.equal(
    failedPollDelayMs(1, 40, () => 0),
    40_000
  );
  assert.ok(failedPollDelayMs(1, 0, () => 0) >= 2000);
});

// The submit rate limit: the candidate reads how long to wait and that the
// code is safe. Nothing is retried for them.
test("a 429 on Submit names the wait and says the code is kept", async () => {
  const { submitRefusal } = await import("./submission-state.ts");
  const limited = (message, retry_after) =>
    submitRefusal({
      status: 429,
      message,
      detail: retry_after === undefined ? null : { detail: message, retry_after },
    });
  const told = limited("You are submitting too fast. Wait 12 seconds and submit again.", 12);
  assert.equal(
    told.message,
    "You are submitting too fast. Wait 12 seconds and submit again. Your code is still in the editor."
  );
  assert.equal(told.probe, false, "a rate limit is never retried by the room");
  assert.equal(told.retireKey, true, "the next press sends the code then in the editor");
  // The server's sentence without a number: the wait comes from Retry-After.
  assert.match(limited("Too many submissions.", 1).message, /Try again in 1 second\./);
  // No sentence at all, as from a proxy.
  const bare = limited("Request failed (429).", 30).message;
  assert.match(bare, /too quickly/);
  assert.match(bare, /Try again in 30 seconds\./);
  assert.doesNotMatch(bare, /Request failed/);
  assert.match(limited("Request failed (429).").message, /Wait a moment/);
  // An earlier send still unknown: the key is kept, as for any refusal.
  const kept = submitRefusal({ status: 429, message: "Too many.", detail: null }, true);
  assert.equal(kept.retireKey, false);
  assert.equal(kept.resolve, true);
});

// Review round 5, F3 (and mutation N10): "Send earlier code again" is derived
// from the room's state on every render: an announced kept key for this
// problem whose code differs from the editor's.
test("the armed label shows only while an announced kept key differs from the editor", async () => {
  const { readFileSync } = await import("node:fs");
  const vm = await import("node:vm");
  const ts = (await import("typescript")).default;
  const { deriveSubmitButton } = await import("./submit-button.ts");
  const { keptRetryRecord, replayArmed, sendableDraft } = await import("./submission-state.ts");
  const { workspaceFromFiles } = await import("./source-workspace.ts");
  const client = roomSource();
  const from = client.indexOf("  const codeInEditor = () =>");
  const to = client.indexOf("\n  });", from) + "\n  });".length;
  const { outputText } = ts.transpileModule(`${client.slice(from, to)}\nsubmitButton;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  const label = (overrides) =>
    vm.runInNewContext(outputText, {
      deriveSubmitButton,
      isUiBlockingPending,
      serverNow: () => 0,
      isSubmitting: false,
      submissionError: null,
      submissionFailure: null,
      shownOutcome,
      sessionId: "s1",
      isEditorEmpty: false,
      submissionsList: [],
      armedReplay: "A",
      currentQId: "A",
      submitKeyRef: {
        current: {
          sessionId: "s1",
          problemLabel: "A",
          idempotencyKey: "k",
          source: "earlier",
          language: "cpp17",
        },
      },
      staleReplayConfirmedRef: { current: { key: "k", at: 0 } },
      currentCode: "edited",
      selectedLanguage: "cpp17",
      toLanguageId: (value) => value,
      currentQuestion: { id: "A" },
      editorFiles: [],
      questionEntrypoints: {},
      workspaceFromFiles,
      retryStore: { getItem: (key) => stored.get(key) ?? null },
      acknowledgedSubmitKeysRef: { current: {} },
      keptRetryRecord,
      replayArmed,
      sendableDraft,
      ...overrides,
    }).label;
  const stored = new Map();
  assert.equal(label({}), "Send earlier code again");
  assert.equal(label({ currentQId: "B" }), "Submit", "another problem");
  assert.equal(label({ currentCode: "earlier" }), "Submit", "edited back to the kept code");
  assert.equal(label({ submitKeyRef: { current: null } }), "Submit", "the key was retired");
  assert.equal(label({ staleReplayConfirmedRef: { current: null } }), "Submit", "not announced");
  assert.equal(label({ armedReplay: null }), "Submit");
  // The label reads A's stored retry record, not the last pressed key, which
  // may be another problem's (review of 39743e4, PROBE D5).
  const keptA = {
    sessionId: "s1",
    problemLabel: "A",
    idempotencyKey: "k",
    source: "earlier",
    language: "cpp17",
  };
  stored.set("ams_pending_submission:s1:A", JSON.stringify(keptA));
  const keyOfB = { ...keptA, problemLabel: "B", idempotencyKey: "kb" };
  assert.equal(label({ submitKeyRef: { current: keyOfB } }), "Send earlier code again");
  assert.equal(label({ submitKeyRef: { current: null } }), "Send earlier code again");
  assert.equal(
    label({ selectedLanguage: "py3", currentCode: "earlier" }),
    "Send earlier code again"
  );
  assert.equal(
    label({
      submitKeyRef: { current: null },
      acknowledgedSubmitKeysRef: { current: { "ams_pending_submission:s1:A": "k" } },
    }),
    "Submit",
    "an acknowledged key is not replayed"
  );
});

test("the Submit lock is drawn away when it runs out, without waiting for another draw", () => {
  const NOW = Date.parse("2026-07-04T10:00:00Z");
  const sent = (status, secondsAgo) => ({
    status,
    created_at: new Date(NOW - secondsAgo * 1000).toISOString(),
  });
  assert.equal(judgingLockLeftMs([], NOW), 0);
  assert.equal(judgingLockLeftMs([sent("AC", 1), sent("QUEUED", 180)], NOW), 0);
  assert.equal(judgingLockLeftMs([sent("QUEUED", 170), sent("RUNNING", 60)], NOW), 120_000);
  const client = roomSource();
  assert.match(client, /const left = judgingLockLeftMs\(submissionsList, serverNow\(\)\);/);
  assert.match(client, /setTimeout\(\(\) => drawAgain\(\(n\) => n \+ 1\), left \+ 50\)/);
});

test("a clock that a reply has put back does not leave Submit locked", () => {
  // With whole-second Date headers the server's clock moves back a little all the
  // time. The timer then fires too early, and a poll without news draws nothing.
  const client = roomSource();
  const from = client.indexOf("  const [lockDraws, drawAgain] = useState(0);");
  assert.ok(from > 0);
  const code = client.slice(from, client.indexOf("  const latestAttempt = ", from));
  let clock = 0;
  let draws = 0;
  let last;
  const timers = [];
  const draw = () =>
    new Function(
      "useState",
      "useEffect",
      "judgingLockLeftMs",
      "serverNow",
      "submissionsList",
      "setTimeout",
      "clearTimeout",
      code
    )(
      () => [draws, (next) => (draws = next(draws))],
      (effect, deps) => {
        if (last && deps.every((value, i) => Object.is(value, last[i]))) return;
        last = deps;
        effect();
      },
      (_attempts, now) => Math.max(0, 1000 - now),
      () => clock,
      attempts,
      (work, ms) => timers.push({ work, ms }),
      () => {}
    );
  const attempts = [];
  draw();
  assert.deepEqual(
    timers.map((timer) => timer.ms),
    [1050]
  );
  clock = 400; // 1,050 ms later the clock says 400
  timers[0].work();
  draw();
  assert.deepEqual(
    timers.map((timer) => timer.ms),
    [1050, 650]
  );
  clock = 1050;
  timers[1].work();
  draw();
  assert.equal(timers.length, 2, "over: no further timer");
});
