// A-02. serverNow() advances on performance.now(), which stops while the
// machine sleeps. Home and the pre-start wait make no request while the
// candidate waits, so nothing re-anchored the clock after a wake: cards stayed
// "Not open yet" and the workspace opened late by the length of the sleep.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { getContest, listContests, noteListServerTime, serverNow } from "./proctor-api.ts";
import { watchClockAfterSleep } from "./server-clock-wake.ts";
import {
  isArchivedContest,
  isPracticeContest,
  practiceEntryState,
} from "../app/home/components/practice-card.ts";

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

function clocks(t, wall, mono = 1_000, apis = ["setInterval"]) {
  const state = { wall, mono };
  t.mock.method(Date, "now", () => state.wall);
  t.mock.method(performance, "now", () => state.mono);
  t.mock.timers.enable({ apis });
  return {
    state,
    // Awake: both clocks and the timers advance together.
    async awake(ms) {
      for (let left = ms; left > 0; left -= 1_000) {
        const step = Math.min(left, 1_000);
        state.wall += step;
        state.mono += step;
        t.mock.timers.tick(step);
        await flush();
      }
    },
    // Asleep: the wall clock moves, the monotonic clock and timers do not.
    sleep(ms) {
      state.wall += ms;
    },
  };
}

// The real card decision, sliced from home/components/utils.ts (that module
// imports through the "@/" alias, which node cannot resolve).
function entryState() {
  const source = readFileSync(new URL("../app/home/components/utils.ts", import.meta.url), "utf8");
  const start = source.indexOf("export function formatDurationUntil(");
  const end = source.indexOf("export function getScheduledContestTickDelay(");
  assert.ok(start >= 0 && end > start);
  const code = ts
    .transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replaceAll("export ", "");
  const context = {
    DEFAULT_VERIFICATION_WINDOW_MINUTES: 20,
    isArchivedContest,
    isPracticeContest,
    practiceEntryState,
    dateTimeFormatter: (options) =>
      new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }),
    Intl,
    Date,
    Number,
    String,
    Math,
  };
  vm.runInNewContext(`${code}; globalThis.out = getContestEntryState;`, context);
  return context.out;
}

test("the pre-start wait recognises the start on time after a 10 minute suspend", async (t) => {
  const T0 = Date.parse("2026-12-15T10:00:00Z");
  const clock = clocks(t, T0 - 15 * 60_000);
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    return new Response(
      JSON.stringify({
        uid: "c",
        title: "t",
        starts_at: new Date(T0).toISOString(),
        ends_at: null,
        server_time: new Date(clock.state.wall).toISOString(),
        remaining_ms: null,
        phase: "verification",
        verification_window_minutes: 20,
        problems: [],
      }),
      { status: 200 }
    );
  });
  const index = await getContest("c", { includeReference: false });
  const startMs = new Date(index.starts_at).getTime();
  const waitMs = () => Math.max(0, startMs - serverNow());
  const stop = watchClockAfterSleep(() => getContest("c", { includeReference: false }));
  t.after(stop);

  await clock.awake(5 * 60_000);
  assert.equal(waitMs(), 10 * 60_000);
  assert.equal(requests, 1, "no request while the clocks agree");

  clock.sleep(10 * 60_000 - 5_000);
  await clock.awake(5_000);
  assert.equal(clock.state.wall, T0);
  assert.equal(waitMs(), 0, "contest has started; workspace should open now");
  assert.equal(requests, 2, "one re-anchor request for one sleep");

  await clock.awake(60_000);
  assert.equal(requests, 2, "re-anchored clocks do not ask again");
});

test("a card left on Home across an overnight suspend opens check-in on time", async (t) => {
  const getContestEntryState = entryState();
  const start = Date.parse("2026-12-15T10:00:00Z");
  const clock = clocks(t, Date.parse("2026-12-14T22:00:00Z"), 5_000);
  const contest = {
    uid: "c",
    title: "Round 1",
    description: "",
    status: "scheduled",
    starts_at: new Date(start).toISOString(),
    ends_at: new Date(start + 2 * 3600_000).toISOString(),
    is_practice: false,
    frozen: false,
    organization_name: "AMS",
    verification_window_minutes: 20,
    problems: [],
  };
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        JSON.stringify([{ ...contest, server_time: new Date(clock.state.wall).toISOString() }]),
        { status: 200 }
      )
  );
  // Home's list load, which is also what its wake refresh repeats.
  const load = async () => {
    const rows = await listContests();
    noteListServerTime(rows);
    return rows;
  };
  const [row] = await load();
  const card = {
    id: row.uid,
    title: row.title,
    description: null,
    start_at: row.starts_at,
    end_at: row.ends_at,
    status: row.status,
    org_name: "AMS",
    question_count: 0,
    verification_window_minutes: 20,
    is_practice: false,
  };
  const stop = watchClockAfterSleep(load);
  t.after(stop);

  // Lid closed overnight, then a minute awake at 09:50. Check-in opened 09:40.
  clock.state.wall = start - 11 * 60_000;
  await clock.awake(60_000);

  const state = getContestEntryState(card, serverNow());
  assert.equal(
    state.phase,
    "verification_open",
    `card shows: ${state.ctaLabel} / ${state.timingLabel}`
  );
  assert.equal(state.canEnter, true);
});

test("the native wake event asks at once, as the contest room does; other events do not", async (t) => {
  clocks(t, 0);
  let asked = 0;
  let handler;
  let unlistened = 0;
  const stop = watchClockAfterSleep(
    async () => void asked++,
    async (next) => {
      handler = next;
      return () => unlistened++;
    }
  );
  await flush();
  handler({ kind: "system_sleep" });
  handler(null);
  assert.equal(asked, 0);
  handler({ kind: "system_woke" });
  assert.equal(asked, 1);
  await flush();
  stop();
  await flush();
  assert.equal(unlistened, 1);
  handler({ kind: "system_woke" });
  assert.equal(asked, 1, "nothing is asked after the screen has gone");
});

test("a wake before the network is back keeps asking, less often, until it succeeds", async (t) => {
  const clock = clocks(t, 0);
  const asked = [];
  let online = false;
  const stop = watchClockAfterSleep(async () => {
    asked.push(clock.state.mono);
    if (!online) throw new Error("offline");
  });
  t.after(stop);
  clock.sleep(3_600_000);
  await clock.awake(120_000);
  const offline = asked.length;
  assert.ok(offline >= 3, "retries while offline");
  assert.ok(offline <= 6, `backs off instead of asking every tick (asked ${offline} times)`);
  online = true;
  await clock.awake(65_000);
  const settled = asked.length;
  assert.ok(settled > offline, "asks again once online");
  await clock.awake(120_000);
  assert.equal(asked.length, settled, "stops once the clock has been re-anchored");
});

test("requests do not overlap, and a listener that cannot be installed is survivable", async (t) => {
  const clock = clocks(t, 0);
  let asked = 0;
  const stop = watchClockAfterSleep(
    () => {
      asked++;
      return new Promise(() => {});
    },
    () => Promise.reject(new Error("no bridge"))
  );
  clock.sleep(60_000);
  await clock.awake(60_000);
  assert.equal(asked, 1);
  stop();
  await flush();
});

// The watcher is only a fix where a silent screen installs it.
test("Home and the pre-start wait both install the wake watcher", () => {
  const home = readFileSync(new URL("../app/home/page.tsx", import.meta.url), "utf8");
  const onboarding = readFileSync(
    new URL("../app/session/onboarding/page.tsx", import.meta.url),
    "utf8"
  );
  // Home repeats the Refresh button's load (see the test below). No lockdown
  // runs on Home, so the native wake event is never raised there.
  assert.match(home, /watchClockAfterSleep\(/);
  // The wait re-asks the contest endpoint its own eligibility check used, and
  // also listens for the native wake event raised under lockdown.
  assert.match(
    onboarding,
    /watchClockAfterSleep\(\s*\(\) => getContest\(contestId, \{ includeReference: false \}\),\s*\(handler\) => listen\("lockdown-event", handler\)/
  );
});

// A-02 follow-up. Home's wake refetch called the query's mutate directly, so
// it skipped the finished-receipt check the Refresh button runs; a 401 was
// asked about again about every 65 s for ever; and a hall of laptops woken
// together asked in the same second.
test("a 401 stops the wake retries: a signed-out device is not asked about for ever", async (t) => {
  const clock = clocks(t, 0);
  let asked = 0;
  const stop = watchClockAfterSleep(async () => {
    asked++;
    throw Object.assign(new Error("invalid or expired token"), { status: 401 });
  });
  t.after(stop);
  clock.sleep(3_600_000);
  await clock.awake(15 * 60_000);
  assert.equal(asked, 1);
});

test("a wake-triggered request waits a random 0 to 3 s first", async (t) => {
  for (const [roll, delayMs] of [
    [0, 0],
    [0.5, 1_500],
    [0.999, 2_997],
  ]) {
    const clock = clocks(t, 0, 1_000, ["setInterval", "setTimeout"]);
    const asked = [];
    let handler;
    const stop = watchClockAfterSleep(
      async () => void asked.push(clock.state.mono),
      async (next) => {
        handler = next;
        return () => {};
      },
      3_000,
      () => roll
    );
    await flush();
    const woke = clock.state.mono;
    handler({ kind: "system_woke" });
    if (delayMs > 0) {
      t.mock.timers.tick(delayMs - 1);
      await flush();
      assert.deepEqual(asked, [], `roll ${roll}: not before ${delayMs} ms`);
    }
    clock.state.mono = woke + delayMs;
    t.mock.timers.tick(delayMs > 0 ? 1 : 0);
    await flush();
    assert.deepEqual(asked, [woke + delayMs], `roll ${roll}: asked once at ${delayMs} ms`);
    stop();
    t.mock.reset();
    t.mock.restoreAll();
  }
});

test("Home's wake refresh is the Refresh button's load, jittered, and passes a 401 to the watcher", async () => {
  const home = readFileSync(new URL("../app/home/page.tsx", import.meta.url), "utf8");
  const start = home.indexOf("  useEffect(", home.indexOf("const loadContestsRef"));
  const end = home.indexOf("\n    []\n  );", start) + "\n    []\n  );".length;
  assert.ok(home.indexOf("const loadContestsRef") > 0 && start > 0 && end > start + 20);
  assert.match(home, /loadContestsRef\.current = loadContests;/);
  const code = ts.transpileModule(home.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let installed;
  const calls = [];
  const expired = Object.assign(new Error("invalid or expired token"), { status: 401 });
  let result;
  const context = {
    useEffect: (effect) => effect(),
    watchClockAfterSleep: (reanchor, listenWake, jitterMs) => {
      installed = { reanchor, listenWake, jitterMs };
      return () => {};
    },
    loadContestsRef: {
      current: async (mode) => {
        calls.push(mode);
        return result;
      },
    },
  };
  vm.runInNewContext(code, context);
  assert.equal(installed.jitterMs, 3_000);
  await installed.reanchor();
  assert.deepEqual(calls, [undefined], "the same call the Refresh button makes");
  result = expired;
  await assert.rejects(installed.reanchor(), (error) => error === expired);
  // And the load hands its failure back, which it did not before.
  const load = home.slice(home.indexOf("const loadContests = useCallback("));
  assert.match(load.slice(0, load.indexOf("finally {")), /return error;/);
});

// Re-review: a wake during a manual Refresh found loadContests busy, got
// undefined back and counted that as a re-anchor, so the clock stayed behind
// until the next sleep. A skipped load must read as "not anchored yet".
test("a wake that finds Refresh already running asks again on the normal backoff", async (t) => {
  const home = readFileSync(new URL("../app/home/page.tsx", import.meta.url), "utf8");
  const from = home.indexOf("  const loadContests = useCallback(");
  const to = home.indexOf("\n  );", from) + "\n  );".length;
  const effectStart = home.indexOf("  useEffect(", home.indexOf("const loadContestsRef"));
  const effectEnd = home.indexOf("\n    []\n  );", effectStart) + "\n    []\n  );".length;
  assert.ok(from > 0 && to > from && effectStart > 0 && effectEnd > effectStart);
  const code = ts.transpileModule(
    `${home.slice(from, to)}\nloadContestsRef.current = loadContests;\n${home.slice(effectStart, effectEnd)}`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
  ).outputText;
  const clock = clocks(t, 0);
  const asked = [];
  const context = {
    useCallback: (fn) => fn,
    useEffect: (effect) => effect(),
    invitedContestsQuery: {},
    appendSecurityEvent() {},
    contestRefreshInFlightRef: { current: true },
    loadContestsRef: { current: null },
    watchClockAfterSleep: (reanchor) => {
      const stop = watchClockAfterSleep(async () => {
        asked.push(clock.state.mono);
        return reanchor();
      });
      t.after(stop);
      return stop;
    },
  };
  vm.runInNewContext(code, context);
  clock.sleep(3_600_000);
  await clock.awake(6_000);
  assert.equal(asked.length, 1, "the wake found Refresh running");
  // Refresh finishes; the next load succeeds (stands in for the full load).
  context.contestRefreshInFlightRef.current = false;
  context.loadContestsRef.current = async () => undefined;
  await clock.awake(30_000);
  assert.ok(asked.length >= 2, "not counted as anchored: asked again");
  const settled = asked.length;
  await clock.awake(60_000);
  assert.equal(asked.length, settled, "and stops once a load has gone through");
});

// V-08. A device clock that was fast and is corrected backward at wake moves
// the wall clock back by more than the sleep added: the wall-minus-monotonic
// gap is negative, and a positive-only trigger never asked the server.
test("a sleep hidden by a backward clock correction still asks the server", async (t) => {
  const clock = clocks(t, 3 * 3_600_000); // the device clock runs 3 h fast
  let asked = 0;
  const stop = watchClockAfterSleep(async () => {
    asked++;
  });
  t.after(stop);
  clock.sleep(600_000); // 10 min asleep
  clock.state.wall -= 3 * 3_600_000; // corrected at wake
  await clock.awake(120_000);
  assert.equal(asked, 1, "re-anchors once after the wake");
});

test("a forward clock correction while awake asks once, then settles", async (t) => {
  const clock = clocks(t, 0);
  let asked = 0;
  const stop = watchClockAfterSleep(async () => {
    asked++;
  });
  t.after(stop);
  clock.state.wall += 3 * 3_600_000;
  await clock.awake(120_000);
  assert.equal(asked, 1);
});

test("a backward wake that finds the network down keeps asking, with backoff, until it succeeds", async (t) => {
  const clock = clocks(t, 3 * 3_600_000);
  let online = false;
  let asked = 0;
  const stop = watchClockAfterSleep(async () => {
    asked++;
    if (!online) throw new Error("offline");
  });
  t.after(stop);
  clock.sleep(600_000);
  clock.state.wall -= 3 * 3_600_000;
  await clock.awake(120_000);
  const offline = asked;
  assert.ok(offline >= 3 && offline <= 6, `retries with backoff (asked ${offline} times)`);
  online = true;
  await clock.awake(65_000);
  const settled = asked;
  assert.ok(settled > offline);
  await clock.awake(120_000);
  assert.equal(asked, settled, "stops once re-anchored");
});

test("a backward wake answered 401 stops asking", async (t) => {
  const clock = clocks(t, 3 * 3_600_000);
  let asked = 0;
  const stop = watchClockAfterSleep(async () => {
    asked++;
    throw Object.assign(new Error("signed out"), { status: 401 });
  });
  t.after(stop);
  clock.sleep(600_000);
  clock.state.wall -= 3 * 3_600_000;
  await clock.awake(300_000);
  assert.equal(asked, 1);
});

test("steady clocks while awake never poll", async (t) => {
  const clock = clocks(t, 1_000_000);
  let asked = 0;
  const stop = watchClockAfterSleep(async () => {
    asked++;
  });
  t.after(stop);
  await clock.awake(600_000);
  assert.equal(asked, 0);
});
