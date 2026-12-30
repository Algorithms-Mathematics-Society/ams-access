// One answer decides the Resume button, its sentence and the contest's card.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as practice from "./practice-card.ts";
import * as dates from "../../../lib/date-time-format.ts";
import * as storageKeys from "../../../constants/storage-keys.ts";
import { readinessStatusForOutcome } from "./readiness-status.ts";

function load(path, modules) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  new Function("require", "exports", "setInterval", "clearInterval", outputText)(
    (name) => modules[name] ?? {},
    exports,
    modules.setInterval,
    modules.clearInterval
  );
  return exports;
}
// The real contest rules, so that the button agrees with the card.
const utils = load("./utils.ts", {
  "@/lib/date-time-format": dates,
  "@/lib/api-base": { resolveApiBase: () => "", allowlistHostFor: () => "" },
  "@/constants/storage-keys": storageKeys,
  "./practice-card": practice,
  "./readiness-status": { readinessStatusForOutcome },
});

const NOW = Date.parse("2026-10-24T10:00:00Z");
const at = (minutes) => new Date(NOW + minutes * 60_000).toISOString();
const contest = (over) => ({
  id: "contest",
  status: "ACTIVE",
  start_at: at(-60),
  end_at: at(60),
  ...over,
});

/** The real hook on a clock the test moves. */
function home(over = {}) {
  let now = NOW;
  let ref;
  let effect;
  let deps;
  let cleanup;
  let tick = null;
  let refreshes = 0;
  const { useCanGoBackIn } = load("./use-can-go-back-in.ts", {
    react: {
      useRef: (initial) => (ref ??= { current: initial }),
      useReducer: () => [0, () => refreshes++],
      useEffect: (fn, next) => {
        if (deps?.every((dep, i) => Object.is(dep, next[i]))) return;
        [effect, deps] = [fn, next];
      },
    },
    "@/lib/proctor-api": { serverNow: () => now },
    "./utils": utils,
    setInterval: (fn) => ((tick = fn), 1),
    clearInterval: () => (tick = null),
  });
  const facts = {
    session: { id: "s", contest_id: "contest" },
    verification: "verified",
    approvalUnavailable: false,
    busy: false,
    window: { phase: "running", ends_at: at(60) },
    contest: contest(),
    ...over,
  };
  const render = () => {
    const answer = useCanGoBackIn(facts);
    if (effect) {
      cleanup?.();
      cleanup = effect();
      effect = null;
    }
    return answer;
  };
  return {
    render: (change) => {
      Object.assign(facts, change);
      return render();
    },
    watching: () => tick !== null,
    /** Whether Home would draw again after `minutes` with nobody touching it. */
    wait: (minutes) => {
      now += minutes * 60_000;
      const before = refreshes;
      tick?.();
      return refreshes > before;
    },
  };
}
const session = (status) => ({ id: "s", contest_id: "contest", resume_request_status: status });

test("a verified session in a running contest leads back in", () => {
  for (const [name, over] of [
    ["no request", {}],
    ["approved", { session: session("APPROVED") }],
    ["approval used", { session: session("consumed") }],
    ["list not loaded yet", { contest: undefined }],
    ["checking in", { contest: contest({ start_at: at(5) }) }],
    [
      "practice, whatever its dates",
      {
        contest: contest({ is_practice: true, end_at: at(-60) }),
        window: { phase: "running", ends_at: null },
      },
    ],
  ])
    assert.equal(home(over).render(), true, name);
});

test("nothing else does", () => {
  for (const [name, over] of [
    ["no session", { session: null }],
    ["not verified yet", { verification: "unverified" }],
    ["checking", { verification: "checking" }],
    ["could not verify", { verification: "retryable" }],
    ["not confirmed", { verification: "invalid" }],
    ["approval unknown", { approvalUnavailable: true }],
    ["waiting for approval", { session: session("PENDING") }],
    ["declined", { session: session("rejected") }],
    ["request expired", { session: session("EXPIRED") }],
    ["server says over", { window: { phase: "ended", ends_at: at(60) }, contest: undefined }],
    ["session time over", { window: { phase: "running", ends_at: at(-1) }, contest: undefined }],
    ["contest over", { contest: contest({ end_at: at(-1) }) }],
    ["contest closed early", { contest: contest({ status: "ENDED" }) }],
    ["contest archived", { contest: contest({ status: "ARCHIVED" }) }],
  ])
    assert.equal(home(over).render(), false, name);
});

test("the answer changes by itself when the contest ends while Home is open", () => {
  for (const [name, over] of [
    ["both known", {}],
    ["only the session", { contest: undefined }],
    ["only the contest", { window: null }],
  ]) {
    const page = home(over);
    assert.equal(page.render(), true, name);
    assert.equal(page.wait(59), false, `${name}: no needless drawing`);
    assert.equal(page.wait(1), true, name);
    assert.equal(page.render(), false, name);
    assert.equal(page.wait(1), false, `${name}: settled`);
  }
  const idle = home({ session: null, verification: "none" });
  idle.render();
  assert.equal(idle.watching(), false);
});

test("a pressed Resume keeps its look until the check ends, then the real answer counts", () => {
  const pressed = { busy: true, verification: "checking" };
  for (const [name, result, answer] of [
    ["confirmed", { verification: "verified" }, true],
    ["not reached", { verification: "retryable" }, false],
    ["gone", { verification: "invalid", session: null }, false],
    ["over by now", { verification: "verified", window: { phase: "ended", ends_at: null } }, false],
    ["now waiting", { verification: "verified", session: session("PENDING") }, false],
  ]) {
    const page = home();
    assert.equal(page.render(), true, name);
    assert.equal(page.render(pressed), true, `${name}: while checking`);
    assert.equal(page.render(), true, `${name}: drawn again while checking`);
    assert.equal(page.render({ busy: false, ...result }), answer, name);
  }
  // A retry was not the main button, and does not become it while it runs.
  const retry = home({ verification: "retryable" });
  assert.equal(retry.render(), false);
  assert.equal(retry.render(pressed), false);
  assert.equal(retry.render({ busy: false, verification: "verified" }), true);
  // The first check, on opening Home, is nobody's press.
  assert.equal(home({ verification: "checking" }).render(), false);
});

test("Home gives the same answer to the panel and to the contest list", () => {
  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  assert.equal(page.match(/useCanGoBackIn\(/g).length, 1);
  assert.match(page, /busy: resumeBusy,/);
  assert.match(page, /goesBackIn=\{goesBackIn\}/);
  assert.match(page, /resumeContestId=\{goesBackIn \? activeSession\?\.contest_id : null\}/);
});

test("the section of a pressed Resume does not move below the contests", () => {
  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  const [, rule] = page.match(/const prioritizeRecovery = Boolean\(([\s\S]*?)\n  \);/);
  const rules = new Function(
    "goesBackIn",
    "resumeVerification",
    "activeSession",
    "practiceWaits",
    `return Boolean(${rule})`
  );
  const first = (...facts) => rules(...facts, false);
  assert.equal(first(true, "verified", session()), true);
  assert.equal(first(true, "checking", session()), true);
  // As before for everything else.
  assert.equal(first(false, "checking", session()), false);
  assert.equal(first(false, "retryable", session()), true);
  assert.equal(first(false, "verified", session("PENDING")), false);
  assert.equal(first(false, "verified", session("REJECTED")), true);
  // An open practice session stays below a real exam, whatever its state.
  for (const verification of ["verified", "retryable", "checking"])
    assert.equal(rules(true, verification, session(), true), false, verification);
});

test("an open practice session gives way to a real exam, and only to that", () => {
  const { practiceGivesWay } = load("./use-can-go-back-in.ts", {
    react: {},
    "@/lib/proctor-api": { serverNow: () => NOW },
    "./utils": utils,
  });
  const saved = { id: "s", contest_id: "practice" };
  const practice = contest({ id: "practice", is_practice: true });
  const exam = (over) => contest({ id: "exam", ...over });
  const waits = (over = {}) =>
    practiceGivesWay(
      { session: saved, contests: [practice, exam()], loading: false, ...over },
      NOW
    );
  assert.equal(waits(), true, "the exam runs");
  assert.equal(waits({ contests: [practice, exam({ start_at: at(300), end_at: at(400) })] }), true);
  for (const [name, contests] of [
    ["only the practice contest", [practice]],
    ["a second practice contest", [practice, contest({ id: "p2", is_practice: true })]],
    ["the exam is over", [practice, exam({ end_at: at(-1) })]],
    ["the exam is finished", [practice, exam({ session_finished: true })]],
    ["the list could not be loaded", []],
  ])
    assert.equal(waits({ contests }), false, name);
  // Before the list is there the server's answer about the session says that it is
  // practice: it has no end. The panel must not jump away under a finger.
  const early = { contests: [], loading: true };
  assert.equal(waits({ ...early, window: { phase: "running", ends_at: null } }), true);
  assert.equal(waits({ ...early, window: { phase: "running", ends_at: at(60) } }), false);
  assert.equal(waits({ ...early, window: null }), false);
  // A saved session of the exam itself, or none.
  assert.equal(waits({ session: { id: "s", contest_id: "exam" } }), false);
  assert.equal(waits({ session: null }), false);
});

test("Home gives that answer to the order and to the button of the panel", () => {
  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  assert.match(page, /const practiceWaits = practiceGivesWay\(/);
  assert.match(page, /contests: contestsWithFinishStatus,/);
  assert.match(page, /quiet=\{practiceWaits\}/);
});
