import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { STORAGE_KEYS } from "../../../constants/storage-keys.ts";

const KEPT_CASES_KEY = STORAGE_KEYS.OWN_CASES;

const code = ts.transpileModule(readFileSync(new URL("./kept-cases.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const item = (input, expected = null) => ({ id: `case-${input.slice(0, 8)}`, input, expected });

/** The window's storage; it outlives the page. */
function makeWindow() {
  const kept = new Map();
  return {
    kept,
    full: false,
    getItem: (key) => kept.get(key) ?? null,
    setItem(key, value) {
      if (this.full) throw Error("QuotaExceededError");
      kept.set(key, value);
    },
    removeItem: (key) => kept.delete(key),
  };
}

/** One page of the room: `change` is what the candidate does, `wait` lets the time pass. */
function openPage(sessionStorage, session = "s1") {
  const slots = [];
  const timers = new Map();
  let at = 0;
  let next = 1;
  let forget;
  const slot = () => (slots[at++] ??= {});
  const same = (a, b) => a && a.every((value, i) => Object.is(value, b[i]));
  const context = {
    exports: {},
    sessionStorage,
    setTimeout: (work) => (timers.set(next, work), next++),
    clearTimeout: (id) => timers.delete(id),
    require: (name) =>
      name === "react"
        ? {
            useRef: (first) => ((s) => (s.ref ??= { current: first }))(slot()),
            useCallback: (made) => made,
            useEffect(effect, deps) {
              const s = slot();
              if (same(s.deps, deps)) return;
              s.deps = deps;
              pending.push(() => {
                s.undo?.();
                s.undo = effect();
              });
            },
          }
        : { STORAGE_KEYS, MAX_CUSTOM_CASES: 20 },
  };
  vm.runInNewContext(code, context);
  let pending = [];
  const page = {
    cases: {},
    session,
    draw() {
      do {
        at = 0;
        pending = [];
        page.again = false;
        forget = context.exports.useKeptCases(page.session, page.cases, (update) => {
          page.cases = update(page.cases);
          page.again = true;
        });
        for (const effect of pending) effect();
      } while (page.again);
      return page;
    },
    change(cases) {
      page.cases = cases;
      return page.draw();
    },
    wait() {
      for (const [id, work] of [...timers]) (timers.delete(id), work());
      return page;
    },
    forget: () => forget(),
  };
  return page.draw();
}
const plain = (value) => JSON.parse(JSON.stringify(value));

test("the own cases are there again after the page loaded again, also in another problem", () => {
  const store = makeWindow();
  const cases = { A: [item("1 2", "3"), item("5")], B: [item("x\ny")] };
  openPage(store).change(cases).wait();
  assert.deepEqual(plain(openPage(store).cases), cases);
  assert.deepEqual(plain(openPage(store, "s2").cases), {}, "not in another session");
});

test("a case that was removed stays removed", () => {
  const store = makeWindow();
  openPage(store)
    .change({ A: [item("1")] })
    .wait()
    .change({ A: [] })
    .wait();
  assert.equal(store.kept.size, 0);
  assert.deepEqual(plain(openPage(store).cases), {});
});

test("opening the room does not remove what is kept", () => {
  const store = makeWindow();
  openPage(store)
    .change({ A: [item("1")] })
    .wait();
  const before = store.kept.get(KEPT_CASES_KEY);
  openPage(store).wait();
  assert.deepEqual(JSON.parse(store.kept.get(KEPT_CASES_KEY)), JSON.parse(before));
  // The room knows its session only after a moment.
  const late = openPage(store, null).wait();
  late.session = "s1";
  assert.equal(late.draw().cases.A.length, 1);
});

test("once the exam is finished nothing is kept, also not by a write that was waiting", () => {
  const store = makeWindow();
  const page = openPage(store)
    .change({ A: [item("1")] })
    .wait()
    .change({ A: [item("2")] });
  page.forget();
  page
    .wait()
    .change({ A: [item("3")] })
    .wait();
  assert.equal(store.kept.size, 0);
});

test("it takes little room: large cases are left out, small ones stay", () => {
  const store = makeWindow();
  const large = Array.from({ length: 20 }, (_, i) => item(`${i} ${"9\n".repeat(30_000)}`));
  openPage(store)
    .change({ A: [...large, item("small")], B: [item("7")] })
    .wait();
  assert.ok(store.kept.get(KEPT_CASES_KEY).length < 260_000);
  const { A, B } = openPage(store).cases;
  assert.equal(A.at(-1).input, "small");
  assert.equal(B.length, 1);
});

test("a full or damaged storage costs nothing but the cases", () => {
  const store = makeWindow();
  const page = openPage(store)
    .change({ A: [item("1")] })
    .wait();
  store.full = true;
  page.change({ A: [item("2")] }).wait();
  assert.equal(store.kept.size, 0, "an older copy would be the wrong one, and its room is free");
  for (const damaged of [
    "{",
    "null",
    '{"session":"s1"}',
    '{"session":"s1","cases":{"A":"x"}}',
    '{"session":"s1","cases":{"A":[{"id":"1","input":2,"expected":null}, null]}}',
  ]) {
    store.kept.set(KEPT_CASES_KEY, damaged);
    assert.deepEqual(plain(openPage(store).cases), {}, damaged);
  }
});

test("the room's own way to sign-in ends it too, and only that way", () => {
  const body = /const signOut = \(\) => \{[\s\S]*?\n    \};/.exec(roomSource())?.[0];
  assert.ok(body);
  const calls = (destination) => {
    const called = [];
    const run = new Function(
      "destination",
      "endParticipantSession",
      "forgetCases",
      `let signedOut = false; const clearQueryCache = null; ${body}; signOut(); signOut();`
    );
    run(
      destination,
      (kind) => called.push(kind),
      () => called.push("forgotten")
    );
    return called;
  };
  assert.deepEqual(calls("/login"), ["expired", "forgotten"]);
  assert.deepEqual(calls("/home"), []);
});
