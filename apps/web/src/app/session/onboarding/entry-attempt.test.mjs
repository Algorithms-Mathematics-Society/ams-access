import assert from "node:assert/strict";
import test from "node:test";

import {
  EntryCancelledError,
  EntryTimeoutError,
  createEntryAttemptController,
  entryMediaFacts,
  refreshEntryValue,
} from "./entry-attempt.ts";

function fakeClock() {
  let nextId = 0;
  const timers = new Map();
  return {
    clock: {
      setTimeout(callback, ms) {
        const id = ++nextId;
        timers.set(id, { callback, ms });
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    fireNext() {
      const next = timers.entries().next().value;
      assert.ok(next, "expected a pending deadline");
      const [id, timer] = next;
      timers.delete(id);
      timer.callback();
      return timer.ms;
    },
    size() {
      return timers.size;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

test("attempt ownership requires activation and permits one active generation", () => {
  const controller = createEntryAttemptController();
  assert.equal(controller.begin(), null);
  controller.activate();
  const first = controller.begin();
  assert.equal(first, 1);
  assert.equal(controller.begin(), null);
  assert.equal(controller.current(first), true);
  controller.commit(first);
  controller.finish(first);
  assert.equal(controller.current(first), false);
  assert.equal(controller.begin(), 2);
});

test("deadline rejects UI wait while retaining the pending native key until actual settlement", async () => {
  const time = fakeClock();
  const controller = createEntryAttemptController(time.clock);
  const native = deferred();
  controller.activate();
  const attempt = controller.begin();
  const first = controller.run(
    attempt,
    "native scan",
    () => native.promise,
    8_000,
    "scan timed out"
  );
  await Promise.resolve();
  assert.equal(time.fireNext(), 8_000);
  await assert.rejects(
    first,
    (error) => error instanceof EntryTimeoutError && error.message === "scan timed out"
  );
  await assert.rejects(
    controller.run(attempt, "native scan", async () => "overlap", 8_000, "timeout"),
    /previous native scan is still finishing/
  );

  native.resolve("late result");
  await native.promise;
  await Promise.resolve();
  assert.equal(
    await controller.run(attempt, "native scan", async () => "fresh result", 8_000, "timeout"),
    "fresh result"
  );
  assert.equal(time.size(), 0);
});

test("cancellation rejects immediately and a late native result cannot regain ownership", async () => {
  const time = fakeClock();
  const controller = createEntryAttemptController(time.clock);
  const native = deferred();
  controller.activate();
  const attempt = controller.begin();
  const run = controller.run(attempt, "enumeration", () => native.promise, 2_000, "timeout");
  await Promise.resolve();
  controller.cancel();
  await assert.rejects(run, EntryCancelledError);
  assert.equal(controller.current(attempt), false);
  assert.equal(time.size(), 0);
  native.resolve(["late"]);
  await native.promise;
  await Promise.resolve();
  await assert.rejects(
    controller.run(attempt, "enumeration", async () => [], 2_000, "timeout"),
    EntryCancelledError
  );
});

test("operation failures propagate while owned and clear their deadline", async () => {
  const time = fakeClock();
  const controller = createEntryAttemptController(time.clock);
  controller.activate();
  const attempt = controller.begin();
  await assert.rejects(
    controller.run(
      attempt,
      "enumeration",
      async () => {
        throw new Error("media API failed");
      },
      2_000,
      "timeout"
    ),
    /media API failed/
  );
  assert.equal(time.size(), 0);
});

test("advisory timeout preserves entry ownership and cleans up a late success after cancellation", async () => {
  const time = fakeClock();
  const controller = createEntryAttemptController(time.clock);
  const native = deferred();
  const cleaned = [];
  controller.activate();
  const attempt = controller.begin();
  const run = controller.runAdvisory(
    attempt,
    "network lockdown",
    () => native.promise,
    8_000,
    "network lockdown timed out",
    () => cleaned.push("cleanup")
  );
  await Promise.resolve();
  assert.equal(time.fireNext(), 8_000);
  const outcome = await run;
  assert.equal(outcome.status, "timed_out");
  assert.match(outcome.error.message, /timed out/);
  assert.equal(controller.current(attempt), true);
  controller.cancel();
  await Promise.resolve();
  assert.deepEqual(cleaned, ["cleanup"], "cancellation invalidates native work immediately");
  native.resolve(true);
  await native.promise;
  await Promise.resolve();
  assert.deepEqual(cleaned, ["cleanup"], "late settlement does not clean up twice");
});

test("failed entry cleans late advisory success while committed entry transfers ownership", async () => {
  for (const committed of [false, true]) {
    const time = fakeClock();
    const controller = createEntryAttemptController(time.clock);
    const native = deferred();
    const cleaned = [];
    controller.activate();
    const attempt = controller.begin();
    const run = controller.runAdvisory(
      attempt,
      "network lockdown",
      () => native.promise,
      8_000,
      "slow",
      () => cleaned.push("cleanup")
    );
    await Promise.resolve();
    time.fireNext();
    await run;
    if (committed) controller.commit(attempt);
    controller.finish(attempt);
    native.resolve(true);
    await native.promise;
    await Promise.resolve();
    assert.deepEqual(cleaned, committed ? [] : ["cleanup"]);
  }
});

// macOS goes on trying to protect the network only while the candidate goes in.
test("a cleanup can tell a failed step from the end of the attempt", async () => {
  for (const end of ["finish", "cancel"]) {
    const controller = createEntryAttemptController(fakeClock().clock);
    const goesOn = [];
    controller.activate();
    const attempt = controller.begin();
    const outcome = await controller.runAdvisory(
      attempt,
      "network lockdown",
      () => Promise.reject(new Error("pf is switched off")),
      8_000,
      "slow",
      () => goesOn.push(controller.current(attempt)),
      true
    );
    assert.equal(outcome.status, "failed");
    assert.deepEqual(goesOn, [true]);
    controller[end](attempt);
    await new Promise(setImmediate);
    assert.deepEqual(goesOn, [true, false], end);
  }
});

test("committed advisory ownership survives late settlement and route cancellation in either order", async () => {
  for (const cancelBeforeSettlement of [false, true]) {
    const time = fakeClock();
    const controller = createEntryAttemptController(time.clock);
    const native = deferred();
    const cleaned = [];
    controller.activate();
    const attempt = controller.begin();
    const run = controller.runAdvisory(
      attempt,
      "network lockdown",
      () => native.promise,
      8_000,
      "slow",
      () => cleaned.push("cleanup"),
      true
    );
    await Promise.resolve();
    time.fireNext();
    await run;
    controller.commit(attempt);
    controller.finish(attempt);
    if (cancelBeforeSettlement) controller.cancel();
    native.resolve(true);
    await native.promise;
    await Promise.resolve();
    if (!cancelBeforeSettlement) controller.cancel();
    assert.deepEqual(cleaned, []);
  }
});

test("late-settlement cleanup mode keeps the key pending until cleanup completes", async () => {
  const time = fakeClock();
  const controller = createEntryAttemptController(time.clock);
  const native = deferred();
  const cleanupOne = deferred();
  const cleanupTwo = deferred();
  let cleanups = 0;
  let freshStarts = 0;
  controller.activate();
  const firstAttempt = controller.begin();
  const run = controller.runAdvisory(
    firstAttempt,
    "network lockdown",
    () => native.promise,
    8_000,
    "slow",
    () => {
      cleanups += 1;
      return cleanups === 1 ? cleanupOne.promise : cleanupTwo.promise;
    },
    true
  );
  await Promise.resolve();
  time.fireNext();
  await run;
  controller.finish(firstAttempt);
  assert.equal(cleanups, 1, "cancellation disables immediately");

  const retryAttempt = controller.begin();
  const pendingRetry = await controller.runAdvisory(
    retryAttempt,
    "network lockdown",
    async () => {
      freshStarts += 1;
      return true;
    },
    8_000,
    "slow"
  );
  assert.equal(pendingRetry.status, "timed_out");
  assert.equal(freshStarts, 0);

  native.resolve(true);
  await native.promise;
  await Promise.resolve();
  cleanupOne.resolve();
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
  assert.equal(cleanups, 2, "late settlement disables again after the first disable");
  cleanupTwo.resolve();
  for (let index = 0; index < 20; index += 1) await Promise.resolve();

  const fresh = await controller.runAdvisory(
    retryAttempt,
    "network lockdown",
    async () => {
      freshStarts += 1;
      return true;
    },
    8_000,
    "slow"
  );
  assert.deepEqual(fresh, { status: "completed", value: true });
  assert.equal(freshStarts, 1);
});

test("cancelled advisory invalidates native work even when its promise never settles", async () => {
  const time = fakeClock();
  const controller = createEntryAttemptController(time.clock);
  const native = deferred();
  let cleanups = 0;
  controller.activate();
  const attempt = controller.begin();
  const run = controller.runAdvisory(
    attempt,
    "network lockdown",
    () => native.promise,
    8_000,
    "slow",
    () => {
      cleanups += 1;
    }
  );
  await Promise.resolve();
  time.fireNext();
  await run;
  controller.finish(attempt);
  assert.equal(cleanups, 1);
});

test("rejected advisory immediately invalidates possibly partial native work", async () => {
  const controller = createEntryAttemptController();
  let cleanups = 0;
  controller.activate();
  const attempt = controller.begin();
  const result = await controller.runAdvisory(
    attempt,
    "network lockdown",
    async () => {
      throw new Error("partial apply");
    },
    8_000,
    "slow",
    () => {
      cleanups += 1;
    }
  );
  assert.equal(result.status, "failed");
  assert.equal(cleanups, 1);
});

test("failed entry releases an advisory resource that completed before later failure", async () => {
  const controller = createEntryAttemptController();
  const cleaned = [];
  controller.activate();
  const attempt = controller.begin();
  const result = await controller.runAdvisory(
    attempt,
    "network lockdown",
    async () => true,
    8_000,
    "slow",
    () => cleaned.push("cleanup")
  );
  assert.deepEqual(result, { status: "completed", value: true });
  controller.finish(attempt);
  assert.deepEqual(cleaned, ["cleanup"]);
});

test("advisory refresh preserves cached entry value on failure or timeout", async () => {
  const cached = [{ kind: "camera", action: "waive" }];
  assert.equal(
    await refreshEntryValue(cached, async () => ({
      status: "failed",
      error: new Error("offline"),
    })),
    cached
  );
  assert.equal(
    await refreshEntryValue(cached, async () => ({
      status: "timed_out",
      error: new EntryTimeoutError("slow"),
    })),
    cached
  );
  const fresh = [{ kind: "external_display", action: "waive" }];
  assert.equal(
    await refreshEntryValue(cached, async () => ({ status: "completed", value: fresh })),
    fresh
  );
});

test("media facts require delivered camera frames and preserve unknown enumeration", () => {
  assert.deepEqual(
    entryMediaFacts({ cameraDelivering: true, cameraAttempted: true, devices: [] }),
    { cameraAvailable: true, microphoneAvailable: false }
  );
  assert.deepEqual(
    entryMediaFacts({
      cameraDelivering: false,
      cameraAttempted: true,
      devices: [{ kind: "videoinput" }, { kind: "audioinput" }],
    }),
    { cameraAvailable: false, microphoneAvailable: true },
    "enumerated camera hardware must not turn a failed camera attempt into a pass"
  );
  assert.deepEqual(
    entryMediaFacts({ cameraDelivering: false, cameraAttempted: false, devices: null }),
    { cameraAvailable: null, microphoneAvailable: null }
  );
});

// A-06. The final eligibility check wraps getContest, a request sized to wait
// ENTRY_TIMEOUT_MS because a loaded server answers a hall entering together in
// tens of seconds. Its UI deadline was 15 s: a later answer was thrown away,
// the candidate was told to retry, and the retry was refused while the first
// request was still in flight. The UI must not give up on a request it cannot
// cancel before that request gives up on itself.
{
  const { readFileSync } = await import("node:fs");
  const { ENTRY_TIMEOUT_MS } = await import("../../../lib/proctor-api.ts");
  assert.ok(Number.isFinite(ENTRY_TIMEOUT_MS), "the request timeout is exported for its callers");
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
  const call = page.indexOf(
    '"contest eligibility check",',
    page.indexOf("const gate = await wait(")
  );
  const close = page.indexOf("\n      );", call);
  assert.ok(call > 0 && close > call);
  // The deadline is the last argument of that wait() call, as the page wrote it.
  const expression = page.slice(page.lastIndexOf(",\n", close) + 1, close).trim();
  const eligibilityDeadlineMs = new Function("ENTRY_TIMEOUT_MS", `return (${expression});`)(
    ENTRY_TIMEOUT_MS
  );
  const flush = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };

  test("the eligibility deadline outlasts the request it wraps", () => {
    assert.equal(typeof eligibilityDeadlineMs, "number");
    assert.ok(
      eligibilityDeadlineMs > ENTRY_TIMEOUT_MS,
      `UI gives up at ${eligibilityDeadlineMs} ms, the request at ${ENTRY_TIMEOUT_MS} ms`
    );
    assert.match(expression, /ENTRY_TIMEOUT_MS/, "derived from the request timeout, not a copy");
  });

  for (const answerMs of [20_000, ENTRY_TIMEOUT_MS - 1_000]) {
    test(`an eligibility answer that arrives after ${answerMs / 1000} s is used, not discarded`, async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const attempts = createEntryAttemptController();
      attempts.activate();
      const attempt = attempts.begin();
      const outcome = attempts
        .run(
          attempt,
          "contest eligibility check",
          () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), answerMs)),
          eligibilityDeadlineMs,
          "contest eligibility check timed out. Retry contest entry."
        )
        .then(
          (value) => value,
          (error) => error.message
        );
      await flush();
      t.mock.timers.tick(answerMs);
      await flush();
      assert.deepEqual(await outcome, { ok: true });
    });
  }

  test("when the request itself gives up, Retry is accepted at once", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const attempts = createEntryAttemptController();
    attempts.activate();
    // What evaluateEntryGateFromServer returns once getContest times out.
    const closed = { ok: false, reason: "Unable to validate contest entry window." };
    const requestGivesUp = () =>
      new Promise((resolve) => setTimeout(() => resolve(closed), ENTRY_TIMEOUT_MS));
    const first = attempts.begin();
    const outcome = attempts.run(
      first,
      "contest eligibility check",
      requestGivesUp,
      eligibilityDeadlineMs,
      "x"
    );
    await flush();
    t.mock.timers.tick(ENTRY_TIMEOUT_MS);
    await flush();
    assert.equal(await outcome, closed, "the request's own answer, not a UI timeout");
    attempts.finish(first);

    const second = attempts.begin();
    const retry = attempts
      .run(
        second,
        "contest eligibility check",
        async () => ({ ok: true }),
        eligibilityDeadlineMs,
        "x"
      )
      .then(
        (value) => value,
        (error) => error.message
      );
    await flush();
    assert.deepEqual(await retry, { ok: true }, "no 'previous check is still finishing' refusal");
  });
}

// A-06 follow-up, same class. Session creation wraps startSession, which also
// waits ENTRY_TIMEOUT_MS (75 s) and is never retried by the client: a create
// that times out may have landed. A 60 s UI deadline told the candidate it
// had failed while the server's answer was still on its way.
{
  const { readFileSync } = await import("node:fs");
  const { ENTRY_TIMEOUT_MS } = await import("../../../lib/proctor-api.ts");
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
  const call = page.indexOf('"session creation",', page.indexOf("const body = await wait("));
  const close = page.indexOf("\n        );", call);
  assert.ok(call > 0 && close > call);
  assert.match(page.slice(call, close), /startSession\(/, "the wait wraps startSession");
  const expression = page.slice(page.lastIndexOf(",\n", close) + 1, close).trim();
  const creationDeadlineMs = new Function("ENTRY_TIMEOUT_MS", `return (${expression});`)(
    ENTRY_TIMEOUT_MS
  );

  test("the session-creation deadline outlasts the request it wraps", () => {
    assert.equal(typeof creationDeadlineMs, "number");
    assert.ok(
      creationDeadlineMs > ENTRY_TIMEOUT_MS,
      `UI gives up at ${creationDeadlineMs} ms, the request at ${ENTRY_TIMEOUT_MS} ms`
    );
    assert.match(expression, /ENTRY_TIMEOUT_MS/, "derived from the request timeout, not a copy");
  });

  test("a session-creation answer that arrives after 70 s is used, not discarded", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const attempts = createEntryAttemptController();
    attempts.activate();
    const attempt = attempts.begin();
    const answerMs = ENTRY_TIMEOUT_MS - 5_000;
    const outcome = attempts
      .run(
        attempt,
        "session creation",
        () => new Promise((resolve) => setTimeout(() => resolve({ uid: "s" }), answerMs)),
        creationDeadlineMs,
        "session creation timed out. Retry contest entry."
      )
      .then(
        (value) => value,
        (error) => error.message
      );
    for (let i = 0; i < 20; i++) await Promise.resolve();
    t.mock.timers.tick(answerMs);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.deepEqual(await outcome, { uid: "s" });
  });
}
