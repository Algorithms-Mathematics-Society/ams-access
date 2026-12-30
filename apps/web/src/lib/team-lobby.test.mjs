import test from "node:test";
import assert from "node:assert/strict";
import {
  parseTeamLobby,
  countdownMs,
  createTeamLobbyController,
  classifyTeamRoundProbe,
  probeTeamRound,
  startTeamRoundProbeLoop,
  contestStartRemaining,
  watchContestStart,
  TEAM_CHOOSING_DETAIL,
  TEAM_CHOOSING_MESSAGE,
} from "./team-lobby.ts";
const board = () => ({
  team: { uid: "team", number: 1, name: "Team 1" },
  members: [{ display_name: "Me", is_me: true, part_label: null, assigned_by: null }],
  parts: [
    {
      label: "1",
      problem_label: "P1",
      holder: null,
      holder_is_me: false,
      revision: null,
      submission_status: null,
      verdict: null,
    },
  ],
  phase: {
    name: "choosing",
    voice_open: true,
    selection_opens_at: "2026-01-01T00:00:00Z",
    claims_open_at: "2026-01-01T00:02:00Z",
    prompt: "Discuss",
    discussion_seconds: 120,
  },
  allocation: { locked: false, locks_at: "2026-01-01T00:03:00Z" },
  server_time: "2026-01-01T00:02:00Z",
});
const flush = () => new Promise((resolve) => setImmediate(resolve));
test("projection rejects oversized/ambiguous membership and invalid dates", () => {
  assert.equal(parseTeamLobby(board()).parts[0].label, "1");
  assert.equal(
    "integration" in parseTeamLobby({ ...board(), integration: { large: "discard" } }),
    false
  );
  for (const alter of [
    (b) => (b.members = Array(6).fill(b.members[0])),
    (b) => b.members.push({ ...b.members[0] }),
    (b) => (b.server_time = "bad"),
    (b) => b.parts.push({ ...b.parts[0] }),
  ]) {
    const b = board();
    alter(b);
    assert.throws(() => parseTeamLobby(b));
  }
});
test("countdown uses server sample plus monotonic elapsed, never wall time", () => {
  assert.equal(countdownMs(board(), 1000, 21000), 40000);
  assert.equal(countdownMs(board(), 1000, 100000), 0);
});
test("claim is single flight and never optimistic; 409 refreshes holder and preserves detail", async () => {
  let release;
  let calls = [];
  let state;
  const fresh = board();
  fresh.parts[0].holder = "Other member";
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (state = s),
    request: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) return Response.json(board(), { headers: { ETag: "v1" } });
      if (calls.length === 2) {
        await new Promise((r) => (release = r));
        return Response.json({ detail: "part already held" }, { status: 409 });
      }
      return Response.json(fresh);
    },
  });
  await flush();
  controller.claim("1");
  controller.claim("1");
  assert.equal(calls.length, 2);
  assert.equal(state.board.parts[0].holder, null);
  release();
  await flush();
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(state.board.parts[0].holder, "Other member");
  assert.equal(state.error, "part already held");
  assert.equal(calls[1].init.body, '{"part_label":"1"}');
  controller.stop();
});
test("stop fences late async responses and aborts request", async () => {
  let resolve;
  let signal;
  let emissions = 0;
  const controller = createTeamLobbyController({
    apiBase: "",
    contestUid: "c",
    headers: () => ({}),
    hidden: () => false,
    onState: () => emissions++,
    request: (_url, init) => {
      signal = init.signal;
      return new Promise((r) => (resolve = r));
    },
  });
  controller.stop();
  assert.equal(signal.aborted, true);
  const count = emissions;
  resolve(Response.json(board()));
  await flush();
  assert.equal(emissions, count);
});
test("discussion cannot issue a claim and terminal auth clears board", async () => {
  let calls = 0,
    clock = 0,
    state;
  const b = board();
  b.phase.name = "discussion";
  const controller = createTeamLobbyController({
    apiBase: "",
    contestUid: "c",
    headers: () => ({}),
    hidden: () => true,
    now: () => clock,
    onState: (s) => (state = s),
    request: async () =>
      ++calls === 1 ? Response.json(b) : Response.json({ detail: "Unauthorized" }, { status: 401 }),
  });
  await flush();
  controller.claim("1");
  assert.equal(calls, 1);
  controller.refresh();
  await flush();
  clock = 5000;
  controller.refresh();
  await flush();
  assert.equal(state.board, null);
  assert.equal(state.status, "denied");
  controller.refresh();
  assert.equal(calls, 3);
  controller.stop();
});

// Runs a controller under a fake clock installed as the global timers, so a
// scheduled poll can be fired on demand instead of waited for.
async function withFakeTimers(body) {
  const clock = fakeClock();
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  try {
    return await body(clock);
  } finally {
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
  }
}
const wrongContest = () =>
  Response.json({ detail: "this token is for another contest" }, { status: 403 });

test("a wrong-contest 403 on the first GET is its own terminal status with no error", async () => {
  await withFakeTimers(async (clock) => {
    const calls = [];
    const states = [];
    const controller = createTeamLobbyController({
      apiBase: "",
      contestUid: "c",
      headers: () => ({}),
      hidden: () => false,
      random: () => 0,
      onState: (s) => states.push(s),
      request: async (url, init) => {
        calls.push(init.method);
        return wrongContest();
      },
    });
    await flush();
    await flush();
    const state = states.at(-1);
    assert.equal(state.status, "wrong-contest");
    assert.equal(state.board, null);
    assert.equal(state.error, null);
    assert.equal(state.pending, false);
    assert.ok(
      states.every((s) => s.status !== "error" && s.error === null),
      "no error status or text is ever emitted"
    );
    assert.deepEqual(clock.pending(), [], "no poll is scheduled");
    clock.advance(60000);
    controller.refresh();
    controller.claim("1");
    controller.release();
    await flush();
    await flush();
    assert.deepEqual(calls, ["GET"], "no further request is ever made");
    controller.stop();
  });
});

test("a wrong-contest 403 on claim is the same terminal status and stops polling", async () => {
  await withFakeTimers(async (clock) => {
    const calls = [];
    let state;
    const controller = createTeamLobbyController({
      apiBase: "",
      contestUid: "c",
      headers: () => ({}),
      hidden: () => false,
      random: () => 0,
      onState: (s) => (state = s),
      request: async (url, init) => {
        calls.push(init.method);
        return calls.length === 1 ? Response.json(board()) : wrongContest();
      },
    });
    await flush();
    assert.equal(state.status, "team");
    controller.claim("1");
    await flush();
    await flush();
    assert.equal(state.status, "wrong-contest");
    assert.equal(state.board, null);
    assert.equal(state.error, null);
    assert.equal(state.pending, false);
    assert.deepEqual(clock.pending(), [], "no poll is scheduled");
    clock.advance(60000);
    controller.refresh();
    await flush();
    assert.deepEqual(calls, ["GET", "POST"], "no further request is ever made");
    controller.stop();
  });
});

// A 403 with a sentence of our server can be put right while the student waits
// (a team, an account), so it is asked again slowly. "This token is for another
// contest" and a revoked login cannot: both need another sign-in.
test("a revoked login is final and says so", async () => {
  for (const [status, detail] of [[401, "This login has been revoked."]]) {
    await withFakeTimers(async (clock) => {
      let calls = 0;
      let state;
      const controller = createTeamLobbyController({
        apiBase: "",
        contestUid: "c",
        headers: () => ({}),
        hidden: () => false,
        random: () => 0,
        onState: (s) => (state = s),
        request: async () => {
          calls++;
          return Response.json({ detail }, { status });
        },
      });
      await flush();
      await flush();
      assert.equal(state.status, "denied", `${status} ${detail}`);
      assert.equal(state.board, null);
      assert.match(state.error, /login was revoked/);
      assert.deepEqual(clock.pending(), [], "terminal: no poll is scheduled");
      clock.advance(60000);
      controller.refresh();
      await flush();
      assert.equal(calls, 1);
      controller.stop();
    });
  }
});

test("visibility refresh overlapping a GET bypasses restored ETag and reanchors server time", async () => {
  let release;
  let count = 0;
  const headers = [];
  let state;
  const fresh = { ...board(), server_time: "2026-01-01T00:02:30Z" };
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => true,
    onState: (value) => {
      state = value;
    },
    request: async (_, init) => {
      headers.push(init.headers);
      if (++count === 1) {
        await new Promise((resolve) => {
          release = resolve;
        });
        return Response.json(board(), { headers: { ETag: "stale-before-sleep" } });
      }
      return Response.json(fresh, { headers: { ETag: "fresh-after-sleep" } });
    },
  });
  controller.refresh();
  release();
  await flush();
  await flush();
  assert.equal(count, 2);
  assert.equal(headers[1]["If-None-Match"], undefined);
  assert.equal(state.board.server_time, fresh.server_time);
  assert.equal(countdownMs(state.board, state.sampledAt, state.sampledAt), 30000);
  controller.stop();
});

test("team round probe classifier: only the exact not-a-team-round 404 is solo", () => {
  const cases = [
    [404, { detail: "this contest is not a team round" }, "solo"],
    [200, board(), "team"],
    [404, { detail: "teams have not been published yet" }, "team"],
    [403, { detail: "you are not on a team in this round" }, "team"],
    // A definite refusal that proves nothing defers to the normal load.
    // A token issued for another contest: only signing in again can help.
    [403, { detail: "this token is for another contest" }, "wrong-contest"],
    [403, { detail: "this token is for a different contest" }, "defer"],
    [403, { detail: "This token is for another contest" }, "defer"],
    [403, "this token is for another contest", "defer"],
    [401, { detail: "this token is for another contest" }, "defer"],
    [404, { detail: "this token is for another contest" }, "defer"],
    [404, { detail: "contest not found" }, "defer"],
    [404, null, "defer"],
    [404, "this contest is not a team round", "defer"],
    [404, { detail: "This contest is not a team round" }, "defer"],
    [403, null, "defer"],
    [401, { detail: "this contest is not a team round" }, "defer"],
    [401, null, "defer"],
    [400, { detail: "bad request" }, "defer"],
    [409, null, "defer"],
    [410, null, "defer"],
    [422, null, "defer"],
    [499, null, "defer"],
    // Transient or unknown answers are retried, never treated as solo.
    [408, null, "error"],
    [408, { detail: "this contest is not a team round" }, "error"],
    [429, null, "error"],
    [500, { detail: "this contest is not a team round" }, "error"],
    [500, null, "error"],
    [502, null, "error"],
    [503, null, "error"],
    [504, null, "error"],
    [204, null, "error"],
    [302, null, "error"],
  ];
  for (const [status, body, expected] of cases)
    assert.equal(
      classifyTeamRoundProbe(status, body),
      expected,
      `${status} ${JSON.stringify(body)}`
    );
});

test("team round probe issues one no-store GET with headers and signal, then classifies", async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const reply = (status, body) => async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  };
  const run = (request) =>
    probeTeamRound({
      apiBase: "https://api.example/",
      contestUid: "c 1",
      headers: { Authorization: "Bearer t", "X-Device-Id": "d" },
      signal,
      request,
    });
  assert.equal(await run(reply(404, { detail: "this contest is not a team round" })), "solo");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.example/participant/contests/c%201/team");
  assert.equal(calls[0].init.method, "GET");
  assert.deepEqual(calls[0].init.headers, { Authorization: "Bearer t", "X-Device-Id": "d" });
  assert.equal(calls[0].init.signal, signal);
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal("body" in calls[0].init, false);
  assert.equal(await run(reply(200, board())), "team");
  assert.equal(await run(reply(404, { detail: "teams have not been published yet" })), "team");
  assert.equal(await run(reply(401, { detail: "Unauthorized" })), "defer");
  assert.equal(
    await run(reply(403, { detail: "this token is for another contest" })),
    "wrong-contest"
  );
  assert.equal(await run(reply(403, { detail: "forbidden" })), "defer");
  assert.equal(await run(reply(404, { detail: "contest not found" })), "defer");
  assert.equal(await run(reply(400, null)), "defer");
  assert.equal(await run(reply(408, null)), "error");
  assert.equal(await run(reply(429, null)), "error");
  assert.equal(await run(reply(502, null)), "error");
  assert.equal(await run(async () => new Response("not json", { status: 404 })), "defer");
  assert.equal(await run(async () => new Response("not json", { status: 503 })), "error");
  assert.equal(
    await run(async () => {
      throw new TypeError("Load failed");
    }),
    "error"
  );
  assert.equal(
    await run(async () => {
      throw new DOMException("aborted", "AbortError");
    }),
    "error"
  );
  assert.equal(calls.length, 11);
});

// Deterministic timers for the probe loop: nothing fires until advanced.
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  const scheduled = [];
  return {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn, ms });
      scheduled.push(ms);
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    pending: () => [...timers.values()].map((t) => t.ms).sort((a, b) => a - b),
    scheduled,
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= until)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
  };
}
// A probe whose replies the test controls. Like probeTeamRound, an abort
// resolves "error" instead of throwing.
function fakeProbe() {
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const probe = (signal) =>
    new Promise((resolve) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const call = {
        signal,
        settled: false,
        resolve: (value) => {
          if (call.settled) return;
          call.settled = true;
          inFlight -= 1;
          resolve(value);
        },
      };
      signal.addEventListener("abort", () => call.resolve("error"));
      calls.push(call);
    });
  return { probe, calls, maxInFlight: () => maxInFlight, inFlight: () => inFlight };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
function startLoop({ round = 0, random = () => 0, isCurrent = () => true } = {}) {
  const clock = fakeClock();
  const fake = fakeProbe();
  const results = [];
  const stop = startTeamRoundProbeLoop({
    probe: fake.probe,
    round,
    isCurrent,
    onResult: (result) => results.push(result),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random,
  });
  return { clock, fake, results, stop };
}

test("probe loop: round 0 probes immediately and delivers a definite result once", async () => {
  const { clock, fake, results } = startLoop();
  assert.equal(fake.calls.length, 1, "first probe is synchronous on round 0");
  assert.deepEqual(clock.pending(), [8000], "only the per-request abort timer is armed");
  fake.calls[0].resolve("solo");
  await settle();
  assert.deepEqual(results, ["solo"]);
  assert.deepEqual(clock.pending(), [], "the abort timer is cleared when the request settles");
  assert.equal(fake.calls[0].signal.aborted, false);
  clock.advance(60_000);
  assert.equal(fake.calls.length, 1, "a definite result ends the loop");
  for (const result of ["team", "defer", "wrong-contest"]) {
    const loop = startLoop();
    loop.fake.calls[0].resolve(result);
    await settle();
    assert.deepEqual(loop.results, [result]);
    assert.deepEqual(loop.clock.pending(), []);
  }
});

test("probe loop: a later round waits min(2000 * 2^(round-1), 15000) plus jitter first", async () => {
  const expected = [
    [1, 2000],
    [2, 4000],
    [3, 8000],
    [4, 15_000],
    [5, 15_000],
    [9, 15_000],
  ];
  for (const [round, base] of expected) {
    const { clock, fake } = startLoop({ round, random: () => 0.4567 });
    const delay = base + 456;
    assert.equal(fake.calls.length, 0, `round ${round}: nothing is sent before the delay`);
    assert.deepEqual(clock.pending(), [delay], `round ${round}: delay`);
    clock.advance(delay - 1);
    assert.equal(fake.calls.length, 0);
    clock.advance(1);
    assert.equal(fake.calls.length, 1, `round ${round}: probes once the delay elapses`);
    assert.deepEqual(clock.pending(), [8000]);
  }
});

test("probe loop: an error retries at 2 s, 4 s, 8 s, then 15 s, each plus jitter", async () => {
  const { clock, fake, results } = startLoop({ random: () => 0.999 });
  const retries = [2000, 4000, 8000, 15_000, 15_000, 15_000];
  for (let i = 0; i < retries.length; i++) {
    fake.calls[i].resolve("error");
    await settle();
    const delay = retries[i] + 999;
    assert.deepEqual(clock.pending(), [delay], `retry ${i + 1} is scheduled alone`);
    clock.advance(delay - 1);
    assert.equal(fake.calls.length, i + 1, `retry ${i + 1} waits its full delay`);
    clock.advance(1);
    assert.equal(fake.calls.length, i + 2);
  }
  fake.calls.at(-1).resolve("solo");
  await settle();
  assert.deepEqual(results, ["solo"], "errors are never delivered");
  assert.equal(fake.maxInFlight(), 1, "never two probes in flight");
});

test("probe loop: jitter is floor(random() * 1000)", async () => {
  for (const [random, jitter] of [
    [0, 0],
    [0.0009, 0],
    [0.5, 500],
    [0.9999, 999],
  ]) {
    const { clock, fake } = startLoop({ random: () => random });
    fake.calls[0].resolve("error");
    await settle();
    assert.deepEqual(clock.pending(), [2000 + jitter]);
  }
});

test("probe loop: the 8 s abort fires on a hung request, then the loop retries", async () => {
  const { clock, fake, results } = startLoop();
  clock.advance(7999);
  assert.equal(fake.calls[0].signal.aborted, false);
  clock.advance(1);
  assert.equal(fake.calls[0].signal.aborted, true, "the request is aborted at 8 s");
  await settle();
  assert.deepEqual(results, []);
  assert.deepEqual(clock.pending(), [2000], "the abort is an error and is retried");
  clock.advance(2000);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[1].signal.aborted, false, "each request has its own controller");
  assert.equal(fake.maxInFlight(), 1);
});

test("probe loop: never starts a second request while one is in flight", async () => {
  const { clock, fake } = startLoop({ random: () => 0.5 });
  // Time passes with the request hung just short of its abort: nothing new is sent.
  clock.advance(7000);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.inFlight(), 1);
  fake.calls[0].resolve("error");
  await settle();
  clock.advance(2500);
  assert.equal(fake.calls.length, 2);
  clock.advance(7999);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.maxInFlight(), 1);
});

test("probe loop: stop() cancels a pending delay and aborts an in-flight request", async () => {
  const delayed = startLoop({ round: 2 });
  delayed.stop();
  assert.deepEqual(delayed.clock.pending(), [], "the pending delay is cancelled");
  delayed.clock.advance(60_000);
  assert.equal(delayed.fake.calls.length, 0, "no probe is sent after stop()");

  const retrying = startLoop();
  retrying.fake.calls[0].resolve("error");
  await settle();
  retrying.stop();
  assert.deepEqual(retrying.clock.pending(), [], "a pending retry is cancelled");
  retrying.clock.advance(60_000);
  assert.equal(retrying.fake.calls.length, 1);

  const inFlight = startLoop();
  inFlight.stop();
  assert.equal(inFlight.fake.calls[0].signal.aborted, true, "stop() aborts the request");
  await settle();
  assert.deepEqual(inFlight.results, []);
  assert.deepEqual(inFlight.clock.pending(), [], "no retry follows an abort by stop()");
  inFlight.clock.advance(60_000);
  assert.equal(inFlight.fake.calls.length, 1);
});

test("probe loop: a result arriving after stop() is dropped", async () => {
  const clock = fakeClock();
  const results = [];
  let release;
  // A probe that ignores the abort and answers late.
  const stop = startTeamRoundProbeLoop({
    probe: () => new Promise((resolve) => (release = resolve)),
    round: 0,
    isCurrent: () => true,
    onResult: (result) => results.push(result),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    random: () => 0,
  });
  stop();
  release("solo");
  await settle();
  assert.deepEqual(results, []);
  assert.deepEqual(clock.pending(), []);
});

test("probe loop: a result for a changed identity is dropped and not retried", async () => {
  for (const result of ["solo", "team", "defer", "error"]) {
    let current = true;
    const { clock, fake, results } = startLoop({ isCurrent: () => current });
    current = false;
    fake.calls[0].resolve(result);
    await settle();
    assert.deepEqual(results, [], `${result}: not delivered`);
    assert.deepEqual(clock.pending(), [], `${result}: nothing is scheduled`);
    clock.advance(60_000);
    assert.equal(fake.calls.length, 1);
  }
});

test("locked lobby counts down to start using server time and unlocks at zero", () => {
  const locked = board();
  locked.phase.name = "locked";
  locked.allocation.locked = true;
  const start = "2026-01-01T00:04:00Z";
  assert.equal(contestStartRemaining(start, locked, 1000, 1000), 120000);
  assert.equal(contestStartRemaining(start, locked, 1000, 120000), 1000);
  assert.equal(contestStartRemaining(start, locked, 1000, 121000), 0);
  assert.equal(contestStartRemaining(start, locked, 1000, 130000), 0);
  assert.equal(contestStartRemaining(null, locked, 1000, 130000), null);
  assert.equal(contestStartRemaining("bad", locked, 1000, 130000), null);
});

test("a confirmed 401 gives a truthful next step and never retries", async () => {
  for (const status of [401]) {
    let calls = 0;
    let clock = 0;
    let current;
    const controller = createTeamLobbyController({
      apiBase: "",
      contestUid: "contest",
      headers: () => ({}),
      hidden: () => false,
      now: () => clock,
      onState: (s) => {
        current = s;
      },
      request: async () => {
        calls++;
        return Response.json({ detail: "internal error" }, { status });
      },
    });
    await flush();
    clock = 5000;
    controller.refresh();
    await flush();
    const asked = calls;
    assert.equal(current.status, "denied");
    assert.equal(current.board, null);
    assert.match(current.error, /sign in again/);
    assert.doesNotMatch(current.error, /internal error|Reconnecting/);
    controller.refresh();
    controller.claim("1");
    controller.release();
    await flush();
    assert.equal(calls, asked);
    controller.stop();
  }
});

test("waiting schedule refresh observes postponement and stops after confirmed start", async () => {
  let scheduled;
  let calls = 0;
  const values = [];
  const times = ["00:04:00", "00:10:00", "00:01:00"];
  const stop = watchContestStart({
    request: async () => ({
      starts_at: `2026-01-01T${times[calls++]}Z`,
      server_time: "2026-01-01T00:02:00Z",
    }),
    onValue: (...value) => values.push(value),
    onError: () => assert.fail("unexpected error"),
    random: () => 0,
    schedule: (callback, delay) => {
      scheduled = callback;
      assert.equal(delay, 30000);
      return 1;
    },
    cancel: () => {},
  });
  await flush();
  assert.equal(values[0][1], false);
  scheduled();
  await flush();
  assert.equal(values[1][0], "2026-01-01T00:10:00Z");
  const next = scheduled;
  scheduled = null;
  next();
  await flush();
  assert.equal(values[2][1], true);
  assert.equal(scheduled, null);
  assert.equal(calls, 3);
  stop();
});

test("schedule watcher cancels timers and ignores in-flight completion after cleanup", async () => {
  let resolve;
  let values = 0;
  const stop = watchContestStart({
    request: () =>
      new Promise((r) => {
        resolve = r;
      }),
    onValue: () => values++,
    onError: () => assert.fail("unexpected error"),
    schedule: () => assert.fail("scheduled after stop"),
  });
  stop();
  resolve({ starts_at: "2026-01-01T00:04:00Z", server_time: "2026-01-01T00:02:00Z" });
  await flush();
  assert.equal(values, 0);
  let cancelled;
  const stopTimer = watchContestStart({
    request: async () => ({
      starts_at: "2026-01-01T00:02:01Z",
      server_time: "2026-01-01T00:02:00Z",
    }),
    onValue: () => {},
    onError: () => assert.fail("unexpected error"),
    random: () => 0,
    schedule: (_, delay) => {
      assert.equal(delay, 1250);
      return 42;
    },
    cancel: (timer) => {
      cancelled = timer;
    },
  });
  await flush();
  stopTimer();
  assert.equal(cancelled, 42);
});

test("projected start follows schedule changes and supersedes fallback metadata", () => {
  const original = board();
  original.phase.starts_at = "2026-01-01T00:04:00Z";
  const parsed = parseTeamLobby(original);
  assert.equal(parsed.phase.starts_at, original.phase.starts_at);
  assert.equal(contestStartRemaining(null, parsed, 1000, 1000), 120000);
  original.phase.starts_at = "2026-01-01T00:10:00Z";
  const postponed = parseTeamLobby(original);
  assert.equal(contestStartRemaining(parsed.phase.starts_at, postponed, 1000, 121000), 360000);
  assert.equal(contestStartRemaining(null, postponed, 1000, 481000), 0);
  original.phase.starts_at = "invalid";
  assert.throws(() => parseTeamLobby(original));
  delete original.phase.starts_at;
  assert.equal(parseTeamLobby(original).phase.starts_at, undefined);
});

test("stable roster member IDs survive parsing and duplicates are rejected", () => {
  const value = board();
  value.members[0].member_uid = "member-1";
  assert.equal(parseTeamLobby(value).members[0].member_uid, "member-1");
  value.members.push({ ...value.members[0], is_me: false });
  assert.throws(() => parseTeamLobby(value));
});

test("part descriptions preserve bounded authored metadata and legacy fallback", () => {
  const b = board();
  b.parts[0].title = "Shared name <script> stays plain text";
  b.parts[0].summary = "Organize the queue.";
  const part = parseTeamLobby(b).parts[0];
  assert.equal(part.title, b.parts[0].title);
  assert.equal(part.summary, b.parts[0].summary);
  assert.equal("title" in parseTeamLobby(board()).parts[0], false);
  assert.equal("summary" in parseTeamLobby(board()).parts[0], false);
  for (const bad of [null, 7, {}, "", "   ", "x".repeat(401)]) {
    b.parts[0].title = bad;
    b.parts[0].summary = bad;
    const parsed = parseTeamLobby(b).parts[0];
    assert.equal("title" in parsed, false);
    assert.equal("summary" in parsed, false);
    assert.equal(parsed.problem_label, "P1");
  }
  b.parts[0].title = "😀".repeat(300);
  b.parts[0].summary = "😀".repeat(400);
  assert.equal(parseTeamLobby(b).parts[0].title, b.parts[0].title);
  assert.equal(parseTeamLobby(b).parts[0].summary, b.parts[0].summary);
});

const votingBoard = (revision = 1, mine = false) => ({
  ...board(),
  allocation: { locked: true, locks_at: null },
  revision,
  vote: { votes: mine ? 1 : 0, needed: 1, mine, deadline: "2026-01-01T01:00:00Z" },
  submitted_revision: null,
  submitted_by: null,
  integration: null,
  last_result: null,
});
test("vote binds displayed revision, serializes double click and trusts authoritative submission", async () => {
  let state, finish;
  const calls = [];
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    now: () => 0,
    onState: (s) => (state = s),
    request: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) return Response.json(votingBoard());
      await new Promise((r) => (finish = r));
      return Response.json({
        ...votingBoard(1, true),
        submitted_revision: 1,
        submitted_by: "vote",
      });
    },
  });
  await flush();
  controller.approve(0);
  assert.equal(calls.length, 1);
  controller.approve(1);
  controller.approve(1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, '{"revision":1}');
  assert.equal(calls[1].url, "https://example.test/participant/contests/contest/team/vote");
  finish();
  await flush();
  controller.approve(1);
  controller.withdraw(1);
  assert.equal(calls.length, 2);
  assert.equal(state.board.submission.submitted_revision, 1);
  controller.stop();
});
test("stale vote refreshes once without retrying approval or exposing error detail", async () => {
  let state;
  const calls = [];
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (state = s),
    request: async (url, init) => {
      calls.push({ url, init });
      return calls.length === 1
        ? Response.json(votingBoard())
        : calls.length === 2
          ? Response.json({ detail: "revision 1 is stale; internal detail" }, { status: 409 })
          : Response.json(votingBoard(2));
    },
  });
  await flush();
  controller.approve(1);
  await flush();
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(calls[2].init.method, "GET");
  assert.equal(state.board.submission.revision, 2);
  assert.match(state.error, /Review the updated count/);
  assert.doesNotMatch(state.error, /internal detail/);
  controller.stop();
});
test("withdraw sends shown revision in query; deadline and stale projections forbid mutations", async () => {
  let state;
  const calls = [];
  let elapsed = 0;
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    now: () => elapsed,
    onState: (s) => (state = s),
    request: async (url, init) => {
      calls.push({ url, init });
      return Response.json(votingBoard(3, calls.length === 1));
    },
  });
  await flush();
  controller.withdraw(2);
  assert.equal(calls.length, 1);
  controller.withdraw(3);
  await flush();
  assert.equal(calls[1].init.method, "DELETE");
  assert.match(calls[1].url, /vote\?revision=3$/);
  elapsed = 3600000;
  controller.approve(3);
  assert.equal(calls.length, 2);
  controller.stop();
});
test("vote projection retains only bounded authoritative fields and remains optional", () => {
  const b = votingBoard();
  b.integration = { revision: 1, status: "completed", verdict: "AC", parts: { secret: "large" } };
  const parsed = parseTeamLobby(b);
  assert.deepEqual(parsed.submission.integration, {
    revision: 1,
    status: "completed",
    verdict: "AC",
    details: null,
  });
  for (const change of [
    (b) => (b.vote.needed = 6),
    (b) => (b.vote.votes = 2),
    (b) => (b.vote.deadline = "bad"),
    (b) => (b.revision = -1),
  ]) {
    const b = votingBoard();
    change(b);
    assert.equal(parseTeamLobby(b).submission, undefined);
  }
});
test("integration metadata preserves substitutions and separates suite verdict", async () => {
  const { parseTeamVote } = await import("./team-vote.ts");
  const input = {
    revision: 4,
    submitted_revision: 4,
    submitted_by: "vote",
    vote: { votes: 5, needed: 5, mine: true, deadline: "2030-01-01T00:00:00Z" },
    integration: null,
    last_result: {
      revision: 4,
      status: "completed",
      verdict: "AC",
      integration_verdict: "WA",
      passed_count: 4,
      total_count: 5,
      project_failure: false,
      failing_parts: ["2"],
      substitutions: [{ label: "3", origin: "reference", reason: "not supplied" }],
      parts: {
        1: { verdict: "AC", passed_count: 2, total_count: 2, origin: "submission" },
        3: { verdict: "AC", origin: "reference", substituted: "reference" },
      },
    },
  };
  const details = parseTeamVote(input).last_result.details;
  assert.equal(details.integration_verdict, "WA");
  assert.equal(details.parts.find((p) => p.label === "3").substituted, true);
  assert.equal(details.parts.find((p) => p.label === "1").substituted, false);
  assert.deepEqual(details.failing_parts, ["2"]);
  input.last_result.substitutions = [];
  assert.equal(parseTeamVote(input).last_result.details.substitutions[0].label, "3");
  input.last_result.parts["3"].origin = "submission";
  assert.equal(parseTeamVote(input).last_result.details.parts[1].substituted, true);
  input.last_result.substitutions = "invalid";
  assert.equal(parseTeamVote(input).last_result.details, null);
  input.last_result.substitutions = [];
  input.last_result.parts = Object.fromEntries(
    Array.from({ length: 6 }, (_, i) => [String(i), {}])
  );
  assert.equal(parseTeamVote(input).last_result.details, null);
});

test("progress strip cannot advertise raw AC without confirmed non-substituted detail", async () => {
  const { integrationPartStatus } = await import("./team-vote.ts");
  assert.equal(
    integrationPartStatus({ details: null, verdict: "AC" }, "3"),
    "Result details unavailable"
  );
  assert.equal(
    integrationPartStatus({ details: { substitutions: [], parts: [] } }, "3"),
    "Result details unavailable"
  );
  assert.equal(
    integrationPartStatus(
      {
        details: {
          substitutions: [{ label: "3" }],
          parts: [{ label: "3", verdict: "AC", substituted: false }],
        },
      },
      "3"
    ),
    "Substituted · no score"
  );
  assert.equal(
    integrationPartStatus(
      {
        details: { substitutions: [], parts: [{ label: "3", verdict: "AC", substituted: false }] },
      },
      "3"
    ),
    "AC"
  );
});

const readinessBoard = () => {
  const b = board();
  b.phase.starts_at = "2026-01-01T00:02:00Z";
  b.readiness_supported = true;
  b.readiness = { ready: 0, needed: 1, mine: false, can_ready: true };
  b.members[0] = { ...b.members[0], part_label: "1", ready: false, ready_at: null };
  b.parts[0] = { ...b.parts[0], holder: "Me", holder_is_me: true };
  return b;
};

test("readiness is capability gated, bounded and consistent with the published roster", () => {
  const parsed = parseTeamLobby(readinessBoard());
  assert.deepEqual(parsed.readiness, { ready: 0, needed: 1, mine: false, can_ready: true });
  assert.equal(parsed.members[0].ready, false);
  assert.equal(parseTeamLobby(board()).readiness_supported, undefined);
  for (const alter of [
    (b) => delete b.readiness,
    (b) => (b.readiness.ready = 2),
    (b) => (b.readiness.needed = 2),
    (b) => (b.readiness.mine = true),
    (b) => (b.members[0].ready_at = "invalid"),
    (b) => (b.members[0].ready = true),
  ]) {
    const b = readinessBoard();
    alter(b);
    assert.throws(() => parseTeamLobby(b), /readiness/);
  }
});

test("Ready is a single server mutation; its response alone confirms readiness and release", async () => {
  let state, finish;
  const calls = [];
  const b = readinessBoard();
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (state = s),
    request: async (url, init) => {
      calls.push({ url, init });
      if (calls.length === 1) return Response.json(b);
      await new Promise((resolve) => (finish = resolve));
      const locked = readinessBoard();
      locked.phase.name = "locked";
      locked.allocation.locked = true;
      locked.readiness = { ready: 1, needed: 1, mine: true, can_ready: false };
      locked.members[0].ready = true;
      locked.members[0].ready_at = locked.server_time;
      return Response.json(locked);
    },
  });
  await flush();
  controller.ready();
  controller.ready();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://example.test/participant/contests/contest/team/ready");
  assert.equal(calls[1].init.method, "POST");
  assert.equal(calls[1].init.body, undefined);
  assert.equal(state.pending, true);
  assert.equal(state.board.readiness.mine, false);
  assert.equal(state.board.allocation.locked, false);
  finish();
  await flush();
  assert.equal(state.pending, false);
  assert.equal(state.board.readiness.mine, true);
  assert.equal(state.board.phase.name, "locked");
  controller.ready();
  assert.equal(calls.length, 2);
  controller.stop();
});

test("Ready conflicts refresh once without replay or optimistic readiness", async () => {
  let state;
  const calls = [];
  const controller = createTeamLobbyController({
    apiBase: "",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (state = s),
    request: async (url, init) => {
      calls.push(init.method);
      if (init.method === "POST") return Response.json({ detail: "part changed" }, { status: 409 });
      return Response.json(readinessBoard());
    },
  });
  await flush();
  controller.ready();
  await flush();
  await flush();
  assert.deepEqual(calls, ["GET", "POST", "GET"]);
  assert.equal(state.board.readiness.mine, false);
  assert.equal(state.error, "part changed");
  controller.stop();
});

test("Ready never requests unsupported, unchosen, expired, unavailable or locked allocations", async () => {
  for (const alter of [
    (b) => {
      delete b.readiness_supported;
      delete b.readiness;
    },
    (b) => (b.members[0].part_label = null),
    (b) => (b.readiness.can_ready = false),
    (b) => (b.phase.name = "discussion"),
    (b) => (b.allocation.locked = true),
    (b) => (b.server_time = b.allocation.locks_at),
  ]) {
    const b = readinessBoard();
    alter(b);
    let calls = 0;
    const controller = createTeamLobbyController({
      apiBase: "",
      contestUid: "contest",
      headers: () => ({}),
      hidden: () => false,
      onState: () => {},
      request: async () => {
        calls++;
        return Response.json(b);
      },
    });
    await flush();
    controller.ready();
    assert.equal(calls, 1);
    controller.stop();
  }
});

// Edge cases for the 1 Dec team round: flaky campus networks and phase races.
// Stopped after every test, so a failing assertion cannot leave live poll timers.
const live = new Set();
test.afterEach(() => {
  for (const controller of live) controller.stop();
  live.clear();
});
const lobby = (request, extra = {}) => {
  const box = { state: null };
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (box.state = s),
    request,
    ...extra,
  });
  live.add(controller);
  return { box, controller };
};
// What fetch rejects with when there is no HTTP response at all, per engine.
const offline = [
  new TypeError("Failed to fetch"),
  new TypeError("Load failed"),
  new TypeError("NetworkError when attempting to fetch resource."),
];

test("offline first poll explains the server is unreachable instead of raw fetch text", async () => {
  for (const failure of offline) {
    const { box, controller } = lobby(async () => {
      throw failure;
    });
    await flush();
    assert.equal(box.state.status, "error");
    assert.equal(box.state.board, null);
    assert.equal(box.state.error, "Cannot reach the exam server.");
    controller.stop();
  }
});

test("a poll outage keeps the last good board, then recovery clears the error", async () => {
  for (const fail of [
    () => Response.json({ detail: "Team service is restarting." }, { status: 503 }),
    () => Promise.reject(new TypeError("Failed to fetch")),
    () => new Response("<html>Campus Wi-Fi sign-in</html>", { status: 200 }),
  ]) {
    let mode = "ok",
      posts = 0;
    const { box, controller } = lobby(async (_url, init) => {
      if (init.method !== "GET") posts++;
      return mode === "ok" ? Response.json(board()) : fail();
    });
    await flush();
    assert.equal(box.state.status, "team");
    mode = "fail";
    controller.refresh();
    await flush();
    await flush();
    assert.equal(box.state.status, "error");
    assert.equal(box.state.board.team.name, "Team 1", "stale board is retained");
    assert.doesNotMatch(box.state.error, /Failed to fetch|Load failed|NetworkError/);
    // Claims are not sent from a stale board.
    const counted = box.state;
    controller.claim("1");
    assert.equal(box.state, counted, "no request and no state change");
    mode = "ok";
    controller.refresh();
    await flush();
    await flush();
    assert.equal(box.state.status, "team");
    assert.equal(box.state.error, null);
    assert.equal(posts, 0);
    controller.stop();
  }
});

test("an offline claim never shows raw fetch text and leaves the board authoritative", async () => {
  let calls = 0;
  const { box, controller } = lobby(async (_url, init) => {
    calls++;
    if (init.method === "POST") throw new TypeError("Load failed");
    return Response.json(board());
  });
  await flush();
  controller.claim("1");
  assert.equal(box.state.pending, true);
  await flush();
  await flush();
  assert.equal(box.state.pending, false);
  assert.equal(box.state.status, "team");
  assert.equal(box.state.board.parts[0].holder, null, "never optimistic");
  assert.equal(
    box.state.error,
    "Cannot reach the exam server. Check the updated team status, then try again."
  );
  assert.equal(calls, 2);
  controller.stop();
});

test("parts locking while a claim is in flight settles on the locked board with one POST", async () => {
  let release;
  const calls = [];
  const locked = () => {
    const b = board();
    b.phase.name = "locked";
    b.allocation = { locked: true, locks_at: null };
    b.parts[0] = { ...b.parts[0], holder: "Other member" };
    return b;
  };
  const { box, controller } = lobby(async (url, init) => {
    calls.push(init.method);
    if (calls.length === 1) return Response.json(board());
    if (init.method === "POST") {
      await new Promise((r) => (release = r));
      return Response.json({ detail: "parts are locked" }, { status: 409 });
    }
    return Response.json(locked());
  });
  await flush();
  controller.claim("1");
  // The scheduled poll fires while the claim is pending; it is queued, not parallel.
  controller.refresh();
  assert.deepEqual(calls, ["GET", "POST"]);
  release();
  await flush();
  await flush();
  assert.deepEqual(calls, ["GET", "POST", "GET"]);
  assert.equal(box.state.pending, false);
  assert.equal(box.state.board.phase.name, "locked");
  assert.equal(box.state.board.allocation.locked, true);
  assert.equal(box.state.error, "parts are locked");
  controller.claim("1");
  controller.release();
  assert.equal(calls.length, 3, "nothing is sent once locked");
  controller.stop();
});

test("a phase deadline wakes one poll just after it, and a failed wake falls back to polling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const calls = [];
  let fail = false;
  const waiting = () => {
    const b = board();
    b.phase.name = "waiting";
    b.phase.selection_opens_at = "2026-01-01T00:02:01Z"; // 1 s after server_time
    return b;
  };
  const { box, controller } = lobby(
    async () => {
      calls.push(clock);
      if (fail) throw new TypeError("Failed to fetch");
      return Response.json(waiting());
    },
    { now: () => clock, random: () => 0 }
  );
  await flush();
  assert.equal(calls.length, 1);
  fail = true;
  clock = 1099;
  t.mock.timers.tick(1099);
  await flush();
  assert.equal(calls.length, 1, "no poll before the boundary");
  clock = 1100;
  t.mock.timers.tick(1);
  await flush();
  await flush();
  assert.equal(calls.length, 2, "one wake 100 ms after the deadline");
  assert.equal(box.state.status, "error");
  assert.equal(box.state.board.phase.name, "waiting", "stale board kept");
  // The same deadline does not wake again; the regular 3 s poll recovers.
  clock = 4099;
  t.mock.timers.tick(2999);
  await flush();
  assert.equal(calls.length, 2);
  clock = 4100;
  t.mock.timers.tick(1);
  await flush();
  assert.equal(calls.length, 3);
  controller.stop();
});

test("lobby countdowns and contest start ignore a device clock several minutes off", () => {
  const b = parseTeamLobby({
    ...board(),
    phase: { ...board().phase, starts_at: "2026-01-01T00:10:00Z" },
  });
  for (const skew of [-7 * 60_000, 0, 7 * 60_000]) {
    const wall = Date.now;
    Date.now = () => wall() + skew;
    try {
      assert.equal(countdownMs(b, 1000, 11_000), 50_000);
      assert.equal(contestStartRemaining(null, b, 1000, 11_000), 470_000);
    } finally {
      Date.now = wall;
    }
  }
});

test("failed polls back off with jitter, honour Retry-After, and reset on success", async () => {
  await withFakeTimers(async (clock) => {
    const replies = [
      () => Response.json({ detail: "busy" }, { status: 503, headers: { "Retry-After": "10" } }),
      () => Response.json({ error: "internal server error" }, { status: 500 }),
      () => Response.json(board()),
    ];
    let calls = 0;
    const controller = createTeamLobbyController({
      apiBase: "",
      contestUid: "c",
      headers: () => ({}),
      hidden: () => false,
      random: () => 0.5,
      onState: () => {},
      request: async () => replies[calls++](),
    });
    await flush();
    await flush();
    // Retry-After 10 s is the floor; the first failure adds half of 3 s.
    assert.deepEqual(clock.pending(), [11_500]);
    clock.advance(11_500);
    await flush();
    await flush();
    // No Retry-After: 3 s floor plus half of a doubled 6 s window.
    assert.deepEqual(clock.pending(), [6000]);
    clock.advance(6000);
    await flush();
    await flush();
    // Success returns to the ordinary 3-5 s cadence.
    assert.equal(calls, 3);
    assert.deepEqual(clock.pending(), [4000]);
    controller.stop();
  });
});
test("absent members are kept and an absent-member 409 gets its own message", async () => {
  const b = votingBoard();
  b.members[0] = { ...b.members[0], absent: true };
  assert.equal(parseTeamLobby(b).members[0].absent, true);
  let state;
  let n = 0;
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (state = s),
    request: async () =>
      ++n === 2
        ? Response.json({ detail: "an absent member cannot change an approval" }, { status: 409 })
        : Response.json(votingBoard()),
  });
  await flush();
  controller.approve(1);
  await flush();
  assert.match(state.error, /marked absent/);
  controller.stop();
});
test("a revoked login on 401 is not reported as an expired sign-in", async () => {
  let state;
  const controller = createTeamLobbyController({
    apiBase: "https://example.test",
    contestUid: "contest",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (state = s),
    request: async () => Response.json({ detail: "This login has been revoked." }, { status: 401 }),
  });
  await flush();
  assert.match(state.error, /login was revoked/);
  controller.stop();
});

// A paper load is refused with 409 for two unrelated reasons, and the contest
// page picks its message with this regex. The strings below are the API's own
// (participant.py and teams.py); if either is reworded, this fails rather than
// the live round quietly going back to "the contest has not started yet".
test("the team-choosing 409 is told apart from every other paper-load 409", () => {
  assert.match(
    "your team is choosing parts; everyone must be ready or wait for the deadline",
    TEAM_CHOOSING_DETAIL
  );
  for (const detail of [
    "this contest is not open — statements are not available yet",
    "the contest has ended — drafts are closed",
    "the teams have changed; reload your team",
    "part allocation is locked",
    "this team round is not open",
    "Request failed (409).",
  ])
    assert.doesNotMatch(detail, TEAM_CHOOSING_DETAIL);
  // It has to name what the candidate can do; "wait" alone is what failed.
  assert.match(TEAM_CHOOSING_MESSAGE, /choosing parts/);
  assert.match(TEAM_CHOOSING_MESSAGE, /absent/);
});

test("the absence rule is carried through when the server sends it", () => {
  // Said in the lobby rather than learned by messaging the organizer
  // mid-round, which is how it worked on 3 Dec.
  const notice = "Be in the lobby before the contest starts.";
  const parsed = parseTeamLobby({
    ...board(),
    phase: { ...board().phase, absence_notice: notice },
  });
  assert.equal(parsed.phase.absence_notice, notice);
});

test("a server that does not send the absence rule still parses", () => {
  // The desktop build outlives any one API deploy, so the field is optional.
  const parsed = parseTeamLobby(board());
  assert.equal(parsed.phase.absence_notice, undefined);
});

test("an over-long or non-string absence rule is refused, not rendered", () => {
  for (const bad of ["x".repeat(1001), 42, {}, null]) {
    assert.throws(() =>
      parseTeamLobby({ ...board(), phase: { ...board().phase, absence_notice: bad } })
    );
  }
});

/** The controller on a fake clock. `reply(n, method)` answers request number n. */
async function onClock(reply, body, options = {}) {
  await withFakeTimers(async (clock) => {
    let at = 0;
    const calls = [];
    const states = [];
    const controller = createTeamLobbyController({
      apiBase: "",
      contestUid: "c",
      headers: () => ({}),
      hidden: () => false,
      random: () => 0,
      now: () => at,
      wallNow: () => at,
      onState: (s) => states.push(s),
      request: async (url, init) => {
        calls.push({ url, method: init.method, headers: init.headers, body: init.body, at });
        return reply(calls.length, init.method);
      },
      ...options,
    });
    const settle = async () => {
      for (let i = 0; i < 6; i++) await flush();
    };
    await settle();
    await body({
      controller,
      calls,
      states,
      last: () => states.at(-1),
      next: () => clock.pending(),
      settle,
      wait: async (ms) => {
        at += ms;
        clock.advance(ms);
        await settle();
      },
    });
    controller.stop();
  });
}
const refuse = (status, detail) => () =>
  detail === undefined
    ? new Response("<html>refused</html>", { status })
    : Response.json({ detail }, { status });
const expired = refuse(401, "invalid or expired token");

test("one 401 keeps the board, and the next answer brings the team back", async () => {
  await onClock(
    (n) => (n === 2 ? expired() : Response.json(board(), { headers: { ETag: "v1" } })),
    async ({ last, states, calls, wait }) => {
      await wait(3000);
      assert.equal(calls.length, 2);
      assert.equal(last().status, "error");
      assert.equal(last().error, null, "no word about an expired sign-in");
      assert.ok(last().board);
      await wait(4999);
      assert.equal(calls.length, 2, "asked again no sooner than after the pause");
      await wait(1);
      assert.equal(calls.length, 3);
      assert.equal(calls[2].headers["If-None-Match"], undefined);
      assert.equal(last().status, "team");
      assert.ok(states.slice(1).every((s, i) => i === 0 || s.board !== null));
    }
  );
});

test("a solo contest whose first team question got one 401 still opens as solo", async () => {
  await onClock(
    (n) => (n === 1 ? expired() : refuse(404, "this contest is not a team round")()),
    async ({ last, wait }) => {
      assert.equal(last().status, "error");
      assert.equal(last().board, null);
      await wait(5000);
      assert.equal(last().status, "solo");
    }
  );
});

test("a second 401 after the pause ends it, and an answer in between starts anew", async () => {
  // The rule of auth-loss.ts: two in quick succession count as one.
  await onClock(
    (n) => (n === 1 ? Response.json(board()) : expired()),
    async ({ controller, last, calls, wait, next, settle }) => {
      await wait(3000);
      controller.refresh();
      await settle();
      assert.equal(calls.length, 3);
      assert.ok(last().board, "the second one came too soon to count");
      await wait(5000);
      assert.equal(last().status, "denied");
      assert.equal(last().board, null);
      assert.match(last().error, /expired\. Exit and sign in again/);
      assert.deepEqual(next(), []);
    }
  );
  for (const good of [
    () => Response.json(board()),
    refuse(404, "teams have not been published yet"),
  ])
    await onClock(
      (n) => (n === 2 ? good() : expired()),
      async ({ last, wait }) => {
        await wait(5000);
        await wait(3000);
        assert.notEqual(last().status, "denied");
      }
    );
  // A server that is down in between proves nothing about the sign-in.
  await onClock(
    (n) => (n === 2 ? refuse(503, "busy")() : expired()),
    async ({ last, wait }) => {
      await wait(5000);
      await wait(6000);
      assert.equal(last().status, "denied");
    }
  );
});

test("a hall that is refused together does not ask again together", async () => {
  const delays = [];
  for (const draw of [0, 0.5, 0.999])
    await onClock(expired, async ({ next }) => delays.push(...next()), { random: () => draw });
  assert.deepEqual(delays, [5000, 7500, 9995]);
});

test("a press that got a 401 is not done, keeps the board, and is checked again", async () => {
  for (const [make, act, text] of [
    [board, (c) => c.claim("1"), /^Team status unavailable\. Please try again\.$/],
    [readinessBoard, (c) => c.ready(), /^Team status unavailable\. Please try again\.$/],
    [votingBoard, (c) => c.approve(1), /^Could not update your approval\./],
  ]) {
    let good = false;
    await onClock(
      (n, method) => (method === "GET" && (n === 1 || good) ? Response.json(make()) : expired()),
      async ({ controller, last, calls, next, settle, wait }) => {
        act(controller);
        await settle();
        assert.deepEqual(
          calls.map((c) => c.method),
          ["GET", "POST"]
        );
        assert.equal(last().status, "team");
        assert.equal(last().pending, false);
        assert.match(last().error, text);
        assert.deepEqual(next(), [5000]);
        good = true;
        await wait(5000);
        assert.equal(last().status, "team");
        assert.equal(last().error, null);
        assert.equal(calls.filter((c) => c.method === "POST").length, 1, "never sent again");
      }
    );
    await onClock(
      (n) => (n === 1 ? Response.json(make()) : expired()),
      async ({ controller, last, settle, wait }) => {
        act(controller);
        await settle();
        await wait(5000);
        assert.equal(last().status, "denied");
        assert.equal(last().board, null);
      }
    );
  }
});

test("a 403 without a sentence of the server is a failed question, not a refusal", async () => {
  await onClock(
    (n) => (n === 2 ? refuse(403)() : Response.json(board())),
    async ({ last, wait }) => {
      await wait(3000);
      assert.equal(last().status, "error");
      assert.ok(last().board);
      await wait(3000);
      assert.equal(last().status, "team");
    }
  );
});

test("which 403 keeps asking: a student who is put on a team later gets in", async () => {
  for (const detail of ["you are not on a team in this round", "account is suspended"]) {
    let placed = false;
    await onClock(
      () => (placed ? Response.json(board()) : refuse(403, detail)()),
      async ({ last, calls, wait, next, controller, settle }) => {
        assert.equal(last().status, "denied");
        assert.equal(last().board, null);
        assert.match(last().error, /^You do not have access to this team .* Use Help/);
        assert.deepEqual(next(), [15_000]);
        controller.claim("1");
        await settle();
        assert.equal(calls.length, 1);
        await wait(15_000);
        assert.equal(calls.length, 2);
        assert.equal(last().status, "denied");
        placed = true;
        await wait(15_000);
        assert.equal(last().status, "team");
        assert.equal(last().error, null);
        assert.ok(last().board);
      }
    );
  }
  await onClock(wrongContest, async ({ last, next }) => {
    assert.equal(last().status, "wrong-contest");
    assert.deepEqual(next(), []);
  });
});

test("a student taken off the team loses the board at once, and a bad line in between changes no words", async () => {
  const lost = refuse(403, "you are not on a team in this round");
  await onClock(
    (n) => (n === 1 ? Response.json(board()) : n === 3 ? refuse(503, "busy")() : lost()),
    async ({ last, states, wait, next }) => {
      await wait(3000);
      assert.equal(last().status, "denied");
      assert.equal(last().board, null);
      const before = states.length;
      await wait(15_000);
      assert.ok(states.slice(before).every((s) => s.status === "denied" && /Help/.test(s.error)));
      assert.ok(next()[0] >= 15_000);
    }
  );
});

test("the slow question of many computers is spread", async () => {
  const delays = [];
  for (const draw of [0, 0.999])
    await onClock(
      refuse(403, "you are not on a team in this round"),
      async ({ next }) => delays.push(...next()),
      { random: () => draw }
    );
  assert.deepEqual(delays, [15_000, 19_995]);
});

/** Holds back the lobby's own question number 2 and lets the test press meanwhile. */
async function pressDuringPoll(first, press, { second = first, before, options } = {}, body) {
  let answer;
  await onClock(
    (n) => {
      if (n === 1) return Response.json(first());
      if (n === 2) return new Promise((done) => (answer = done));
      return Response.json(second());
    },
    async (world) => {
      await world.wait(3000);
      assert.equal(world.calls.length, 2);
      press(world.controller, world);
      assert.equal(world.calls.length, 2, "the press does not race the question");
      await before?.(world);
      answer(second instanceof Response ? second : Response.json(second()));
      await world.settle();
      await body({ ...world, sent: world.calls.filter((c) => c.method !== "GET") });
    },
    options
  );
}

test("a press while the lobby asks is shown at once and sent once after the answer", async () => {
  const done = () => votingBoard(1, true);
  for (const [make, press, method, url, sentBody] of [
    [board, (c) => c.claim("1"), "POST", "/team/claim", '{"part_label":"1"}'],
    [readinessBoard, (c) => c.release(), "POST", "/team/release", undefined],
    [readinessBoard, (c) => c.ready(), "POST", "/team/ready", undefined],
    [votingBoard, (c) => c.approve(1), "POST", "/team/vote", '{"revision":1}'],
    [done, (c) => c.withdraw(1), "DELETE", "/team/vote?revision=1", undefined],
  ])
    await pressDuringPoll(
      make,
      (controller, { last }) => {
        press(controller);
        assert.equal(last().pending, true);
        assert.equal(last().error, null);
        press(controller);
      },
      {},
      ({ sent, last }) => {
        assert.equal(sent.length, 1, url);
        assert.equal(sent[0].method, method);
        assert.ok(sent[0].url.endsWith(url), sent[0].url);
        assert.equal(sent[0].body, sentBody);
        assert.equal(last().pending, false);
      }
    );
});

test("a remembered press is not sent when it no longer fits what the student saw", async () => {
  const edit = (make, change) => () => {
    const b = make();
    change(b);
    return b;
  };
  const claim = (c) => c.claim("1");
  for (const [name, first, press, second, says] of [
    [
      "taken meanwhile",
      board,
      claim,
      edit(board, (b) => (b.parts[0].holder = "Ravi")),
      "part '1' is already held by another member",
    ],
    [
      "locked meanwhile",
      board,
      claim,
      edit(board, (b) => ((b.phase.name = "locked"), (b.allocation.locked = true))),
      null,
    ],
    [
      "the selection time is over",
      board,
      claim,
      edit(board, (b) => (b.server_time = "2026-01-01T00:03:00Z")),
      null,
    ],
    [
      "another part than the one to lock in",
      readinessBoard,
      (c) => c.ready(),
      edit(readinessBoard, (b) => (b.members.find((m) => m.is_me).part_label = "9")),
      null,
    ],
    [
      "a new revision",
      votingBoard,
      (c) => c.approve(1),
      () => votingBoard(2),
      "The team revision or approval changed. Review the updated count before approving again.",
    ],
    ["already approved", votingBoard, (c) => c.approve(1), () => votingBoard(1, true), null],
    // The organizer moved the student: the new team's part 1 is not what they pressed.
    ["another team", board, claim, edit(board, (b) => (b.team.uid = "team-2")), null],
    [
      "another team, part taken there",
      board,
      claim,
      edit(board, (b) => ((b.team.uid = "team-2"), (b.parts[0].holder = "Ravi"))),
      null,
    ],
    [
      "another team at the same revision",
      votingBoard,
      (c) => c.approve(1),
      edit(votingBoard, (b) => (b.team.uid = "team-2")),
      null,
    ],
  ])
    await pressDuringPoll(first, press, { second }, ({ sent, last }) => {
      assert.deepEqual(sent, [], name);
      assert.equal(last().pending, false, name);
      assert.equal(last().error, says, name);
    });
});

test("a remembered press is dropped after leaving, a failed question or a long wait", async () => {
  const claim = (c) => c.claim("1");
  await pressDuringPoll(board, claim, { before: ({ controller }) => controller.stop() }, (w) =>
    assert.deepEqual(w.sent, [])
  );
  // The computer slept with the question on its way.
  let wall = 0;
  await pressDuringPoll(
    board,
    claim,
    { before: () => (wall = 60_000), options: { wallNow: () => wall } },
    ({ sent, last }) => {
      assert.deepEqual(sent, []);
      assert.equal(last().pending, false);
      assert.match(last().error, /Try again in a moment/);
    }
  );
  for (const [status, detail] of [
    [503, "busy"],
    [401, "invalid or expired token"],
    [403, "you are not on a team in this round"],
    [403, "this token is for another contest"],
    [404, "teams have not been published yet"],
  ]) {
    let good = false;
    await onClock(
      (n) => {
        if (n === 1 || good) return Response.json(board());
        return new Promise((done) =>
          setImmediate(() => setImmediate(() => done(Response.json({ detail }, { status }))))
        );
      },
      async ({ controller, calls, last, settle, wait }) => {
        controller.refresh();
        controller.claim("1");
        assert.equal(last().pending, true);
        await settle();
        assert.equal(last().pending, false, detail);
        good = true;
        await wait(30_000);
        assert.ok(
          calls.every((c) => c.method === "GET"),
          detail
        );
      }
    );
  }
});

test("a press that does not fit the board on the screen is not remembered", async () => {
  const taken = () => {
    const b = board();
    b.parts[0].holder = "Ravi";
    return b;
  };
  await pressDuringPoll(
    taken,
    (c) => c.claim("1"),
    { second: board },
    ({ sent, last }) => {
      assert.deepEqual(sent, []);
      assert.equal(last().pending, false);
    }
  );
});
