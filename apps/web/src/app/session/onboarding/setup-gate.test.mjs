// A-04. The pre-setup gate has three states that are not "ready": checking,
// approval, unavailable. Its heading only told "checking" apart, so every
// failure (server unreachable, contest ended, check-in not open, not
// registered, expired sign-in) was headed "Organizer approval before setup",
// with approval advice underneath, and the candidate went looking for an
// approval that was never the problem. A gate refused as too early also showed
// no countdown and never retried, although the stages promise automatic entry.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { setupGateFooter, setupGateTitle, setupRefusal } from "./setup-gate.ts";
import * as gate from "./setup-gate.ts";

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const api = (status, message) => Object.assign(new Error(message), { status });

// What ams-api answers POST /participant/sessions with (services/sessions.py,
// routes/participant.py, student_auth.py) and what proctor-api.ts turns a dead
// network into.
const failures = [
  [api(409, "this contest has ended"), /^This contest has ended\./],
  [api(409, "this contest has not opened for check-in yet"), /^Check-in has not opened yet\./],
  [api(403, "not registered for this contest"), /^You are not registered for this contest\./],
  [api(403, "account is suspended"), /^This account is not active\./],
  [api(401, "invalid or expired token"), /^Your sign-in has expired\. Go back to contests/],
  [api(401, "This login has been revoked."), /^Your login was revoked\. Contact the organisers\.$/],
  [api(0, "Cannot reach the exam server."), /^Cannot reach the exam server\.$/],
  [api(0, "The server did not respond in time."), /^The server did not respond in time\.$/],
  [api(426, "Update AMS Access to continue."), /^Update AMS Access to continue\.$/],
];
for (const [error, expected] of failures) {
  test(`a setup refusal is worded for the candidate and never headed as approval: ${error.message}`, () => {
    const refusal = setupRefusal(error, error.message);
    const title = setupGateTitle({ kind: "unavailable", ...refusal });
    assert.match(refusal.message, expected);
    assert.doesNotMatch(title, /approval/i, `candidate sees: "${title}" / "${refusal.message}"`);
    assert.doesNotMatch(setupGateFooter("unavailable"), /approval/i);
    assert.match(refusal.message, /^[A-Z]/, "a sentence, not the server's raw lower-case detail");
  });
}

test("only a check-in refusal is marked for the countdown and automatic retry", () => {
  assert.equal(
    setupRefusal(api(409, "this contest has not opened for check-in yet"), "x").reason,
    "too_early"
  );
  assert.equal(setupRefusal(api(409, "this contest has ended"), "x").reason, undefined);
  // The same sentence from another status is not the server's check-in answer.
  assert.equal(
    setupRefusal(api(500, "this contest has not opened for check-in yet"), "x").reason,
    undefined
  );
  assert.equal(
    setupGateTitle({ kind: "unavailable", reason: "too_early" }),
    "Check-in has not opened yet"
  );
});

test("the approval and checking states keep their own headings, and approval its advice", () => {
  assert.equal(setupGateTitle({ kind: "checking" }), "Checking permission to start setup");
  assert.equal(setupGateTitle({ kind: "approval" }), "Organizer approval before setup");
  assert.match(setupGateFooter("approval"), /automatic approval updates/);
  assert.match(setupGateFooter("approval"), /does not pause the contest clock/);
  assert.doesNotMatch(setupGateFooter("checking"), /approval/i);
});

test("an unknown failure keeps the text the gate already showed", () => {
  assert.equal(setupRefusal(new Error("boom"), "boom").message, "boom");
  assert.equal(setupRefusal(null, "fallback").message, "fallback");
});

test("the page renders the gate through these rules", () => {
  assert.match(page, /title=\{setupGateTitle\(setupGate\)\}/);
  assert.match(page, /\{setupGateFooter\(setupGate\.kind\)\}/);
  assert.match(
    page,
    /setSetupGate\(\{ kind: "unavailable", \.\.\.setupRefusal\(error, readinessErrorText\(error\)\) \}\)/
  );
  assert.doesNotMatch(page, /"Organizer approval before setup"/);
  // The countdown the stages show is reachable from a too-early gate.
  assert.match(
    page,
    /tooEarlyGate && isTooEarly[^?]*\?\s*`Opens in \$\{formatCountdown\(verifyOpensInMs\)\}\. /
  );
});

// The real effect, sliced from the page. Once the page sees check-in open
// (or never got the contest answer at all), a gate still refused as too early
// is asked again after 5, 15 and 30 s, then never again by itself: a server
// that keeps refusing cannot be asked in a loop, and the wording stops
// promising automatic entry once the retries are spent.
function tooEarlyHarness(state) {
  const marker = page.indexOf("// A gate refused as too early keeps the stages' promise");
  const start = page.indexOf("  useEffect(", marker);
  const close = "}, [tooEarlyGate, isTooEarly, authorizeSetup]);";
  const end = page.indexOf(close, start) + close.length;
  assert.ok(marker > 0 && start > marker && end > start + close.length);
  // Every effect from the marker to the retry effect, with their real deps.
  const code = ts.transpileModule(page.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const timers = [];
  const hooks = [];
  const h = {
    asked: 0,
    timers,
    // React's rule: an effect re-runs (after its cleanup) only when a dep changed.
    render() {
      let index = 0;
      const context = {
        useEffect: (effect, deps) => {
          const i = index++;
          const prev = hooks[i];
          if (prev && deps.every((dep, k) => Object.is(dep, prev.deps[k]))) return;
          prev?.cleanup?.();
          hooks[i] = { deps, cleanup: effect() };
        },
        tooEarlyGate: state.gate,
        isTooEarly: state.isTooEarly,
        contestIndex: state.contestIndex,
        tooEarlyTriesRef: state.ref,
        tooEarlyRetryDelay: gate.tooEarlyRetryDelay,
        authorizeSetup: async () => {
          h.asked++;
          // The gate goes checking, then (unless the server admits) too early again.
          state.gate = false;
          h.render();
          if (state.admit) return void (state.entered = true);
          state.gate = true;
          h.render();
        },
        setTimeout: (fn, ms) => {
          const t = { fn, ms, live: true };
          timers.push(t);
          return t;
        },
        clearTimeout: (t) => {
          if (t) t.live = false;
        },
      };
      new Function(...Object.keys(context), code)(...Object.values(context));
    },
    // Fire every pending timer, in order, until none is left (bounded).
    drain() {
      const delays = [];
      for (let i = 0; i < 100; i++) {
        const t = timers.find((x) => x.live);
        if (!t) return delays;
        t.live = false;
        delays.push(t.ms);
        t.fn();
      }
      assert.fail("the retry schedule did not stop");
    },
  };
  return h;
}

for (const [name, contestIndex] of [
  ["check-in looks open here but the server refused again", { phase: "verification" }],
  ["the contest answer never arrived", null],
]) {
  test(`a gate refused as too early retries after 5, 15 and 30 s, then stops: ${name}`, () => {
    const state = { gate: true, isTooEarly: false, contestIndex, ref: { current: 0 } };
    const h = tooEarlyHarness(state);
    h.render();
    assert.deepEqual(h.drain(), [5_000, 15_000, 30_000]);
    assert.equal(h.asked, 3);
    h.render();
    h.render();
    assert.deepEqual(h.drain(), [], "spent: no further automatic retry, however often it renders");
    assert.equal(h.asked, 3);
    assert.equal(gate.tooEarlyRetryDelay(state.ref.current), null);
  });
}

test("the too-early retries wait while the countdown runs and never touch other failures", () => {
  const state = { gate: true, isTooEarly: true, contestIndex: {}, ref: { current: 0 } };
  const h = tooEarlyHarness(state);
  h.render();
  assert.deepEqual(h.drain(), [], "still too early: the countdown poll owns the wait");
  state.gate = false;
  state.isTooEarly = false;
  h.render();
  assert.deepEqual(h.drain(), [], "other failures are never retried automatically");
  assert.equal(h.asked, 0);
});

test("the retry schedule is bounded for any count", () => {
  assert.deepEqual([0, 1, 2].map(gate.tooEarlyRetryDelay), [5_000, 15_000, 30_000]);
  for (const n of [3, 4, 10, 1e9, -1, Number.NaN]) assert.equal(gate.tooEarlyRetryDelay(n), null);
});

test("once retries are spent the gate stops promising automatic entry and names Retry", () => {
  assert.match(gate.TOO_EARLY_SPENT ?? "", /Retry/);
  assert.doesNotMatch(gate.TOO_EARLY_SPENT ?? "automatically", /automatic/);
  assert.match(
    page,
    /tooEarlyRetryDelay\(tooEarlyTriesRef\.current\) === null\s*\?\s*TOO_EARLY_SPENT/
  );
});

// A-04 follow-up. A contest with verification_window_minutes: 0 has no
// check-in time to count down to (verificationOpensAtMs is null), so the gate
// read "Opens in 00:00:00." until the start. The real expression, sliced.
test("a gate with no check-in window shows no 00:00:00 countdown", () => {
  const start = page.indexOf("tooEarlyGate && isTooEarly");
  const end = page.indexOf(': ""', start) + ': ""'.length;
  assert.ok(start > 0 && end > start);
  const prefix = new Function(
    "tooEarlyGate",
    "isTooEarly",
    "verifyOpensInMs",
    "formatCountdown",
    `return (${page.slice(start, end)});`
  );
  const clock = (ms) => `${ms / 1000}s`;
  assert.equal(prefix(true, true, 0, clock), "", "nothing rather than Opens in 00:00:00");
  assert.equal(prefix(true, true, 90_000, clock), "Opens in 90s. ");
  assert.equal(prefix(true, false, 90_000, clock), "");
});

// Re-review of the follow-up: the counter lived for the whole page, so once
// spent (say the first contest fetch failed) a countdown that later appeared
// and reached zero was never followed by a retry. A countdown, or a new
// contest answer, starts a fresh budget; a plain re-render does not.
test("a countdown that appears after the retries are spent still lets the candidate in", () => {
  const state = { gate: true, isTooEarly: false, contestIndex: null, ref: { current: 0 } };
  const h = tooEarlyHarness(state);
  h.render();
  assert.deepEqual(h.drain(), [5_000, 15_000, 30_000]);
  h.render();
  assert.deepEqual(h.drain(), [], "spent, and a re-render with the same answer does not reset it");
  // A fresh contest answer: check-in is still ahead, so a countdown shows.
  state.contestIndex = { phase: "before_window" };
  state.isTooEarly = true;
  h.render();
  assert.deepEqual(h.drain(), [], "the countdown owns the wait");
  // The countdown poll sees check-in open; this time the server admits.
  state.contestIndex = { phase: "verification" };
  state.isTooEarly = false;
  state.admit = true;
  h.render();
  assert.deepEqual(h.drain(), [5_000]);
  assert.equal(state.entered, true);
  assert.equal(h.asked, 4);
});

// The real strip at the top of setup, as plain text.
function contextStrip(props, known) {
  const source = readFileSync(
    new URL("./components/SetupContestContext.tsx", import.meta.url),
    "utf8"
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const jsx = (type, { children }) => [children].flat(9).filter((c) => typeof c === "string");
  const modules = {
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@/lib/date-time-format": { dateTimeFormatter: () => ({ format: (d) => d.toISOString() }) },
    "@/lib/api-client": { cachedQuery: () => known },
    "@/app/home/components/invited-contests": { INVITED_CONTESTS_KEY: "contests" },
  };
  const exports = {};
  new Function("require", "exports", outputText)((name) => modules[name] ?? {}, exports);
  return exports
    .SetupContestContext({ contestId: "c1", contest: null, dryRun: false, failed: false, ...props })
    .join("|");
}

test("setup does not call the contest unavailable while its details are on the way", () => {
  const home = [
    { id: "c0", title: "Another", start_at: "2026-12-29T10:00:00.000Z" },
    { id: "c1", title: "Coding round", start_at: "2026-12-30T10:00:00.000Z" },
  ];
  const known = contextStrip({}, home);
  assert.match(known, /Coding round/);
  assert.match(known, /Scheduled start · 2026-12-30T10:00:00\.000Z/);
  assert.match(contextStrip({}, [{ ...home[1], is_practice: true }]), /Practice · untimed/);
  for (const list of [undefined, [home[0]]]) {
    const unknown = contextStrip({}, list);
    assert.doesNotMatch(unknown, /unavailable|Another|Scheduled/);
    assert.match(unknown, /Setting up for\|\u00a0/, "the line keeps its room");
  }
  // It could not be loaded: as before, unless Home knows it.
  const failed = contextStrip({ failed: true }, undefined);
  assert.match(failed, /Contest details unavailable/);
  assert.match(failed, /Scheduled start · Start time unavailable/);
  // The answer of the server goes before what Home knew.
  const contest = {
    uid: "c1",
    title: "Coding round 2",
    starts_at: "2026-12-30T11:00:00.000Z",
    ends_at: "2026-12-30T12:00:00.000Z",
    phase: "running",
  };
  const loaded = contextStrip({ contest }, home);
  assert.match(loaded, /Coding round 2\|Scheduled start · 2026-12-30T11.*Contest in progress/);
});
