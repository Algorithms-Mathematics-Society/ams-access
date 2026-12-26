import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { ProctorApiError } from "../../../lib/proctor-api.ts";
import * as machine from "./email-sign-in.ts";

const compile = (path) =>
  ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
const formCode = compile("./EmailSignIn.tsx");
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((r, j) => ((resolve = r), (reject = j)));
  return { promise, resolve, reject };
};

/** Runs the real component with a minimal React: enough to press its buttons. */
function harness({ notice = null } = {}) {
  const cells = [];
  const calls = [];
  const told = [];
  let index = 0;
  let clock = 1_000;
  let effects = [];
  const cell = (initial) => {
    const i = index++;
    if (!(i in cells)) cells[i] = initial();
    return i;
  };
  const useState = (initial) => {
    const i = cell(() => (typeof initial === "function" ? initial() : initial));
    return [cells[i], (next) => (cells[i] = typeof next === "function" ? next(cells[i]) : next)];
  };
  const react = {
    useState,
    useRef: (initial) => cells[cell(() => ({ current: initial }))],
    useReducer: (reducer, arg, init) => {
      const i = cell(() => init(arg));
      return [cells[i], (event) => (cells[i] = reducer(cells[i], event))];
    },
    useEffect: (fn, deps) => {
      const i = cell(() => null);
      if (cells[i] && deps?.every((dep, n) => Object.is(dep, cells[i].deps[n]))) return;
      const previous = cells[i];
      cells[i] = { deps };
      effects.push(() => {
        previous?.cleanup?.();
        cells[i].cleanup = fn();
      });
    },
  };
  const jsx = (type, props, key) => ({ type, props, key });
  const replies = { send: deferred(), check: deferred() };
  const api =
    (kind) =>
    (...args) => {
      calls.push([kind, ...args]);
      replies[kind] = deferred();
      return replies[kind].promise;
    };
  const context = {
    exports: {},
    performance: { now: () => clock },
    setInterval: () => 1,
    clearInterval: () => {},
    require(name) {
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "next/navigation") return { useRouter: () => router };
      if (name.endsWith("proctor-api")) return { ProctorApiError };
      if (name.endsWith("email-sign-in-api"))
        return { requestEmailCode: api("send"), emailLogin: api("check") };
      if (name.endsWith("email-sign-in")) return machine;
      return new Proxy({}, { get: (_, key) => (key === "default" ? {} : key) });
    },
  };
  const router = { prefetch: () => {} };
  vm.runInNewContext(formCode, context);
  const problems = [];
  const tell = (name) => (value) => void told.push([name, value]);
  const props = {
    notice,
    onSignedIn: tell("signed-in"),
    onUnavailable: tell("unavailable"),
    onUpgrade: tell("upgrade"),
    onUnreachable: tell("unreachable"),
    onProblem: (error) => problems.push(error?.status ?? null),
    onUsePassword: tell("password"),
  };
  const render = () => {
    index = 0;
    const tree = context.exports.EmailSignIn(props);
    const run = effects;
    effects = [];
    run.forEach((fn) => fn());
    return tree;
  };
  const nodes = (tree = render(), out = []) => {
    if (Array.isArray(tree)) tree.forEach((child) => nodes(child, out));
    else if (tree && typeof tree === "object") {
      out.push(tree);
      nodes(tree.props?.children ?? null, out);
    }
    return out;
  };
  const byId = (id) => nodes().find((node) => node.props?.id === id);
  return {
    calls,
    told,
    problems,
    replies,
    byId,
    tick: (ms) => {
      clock += ms;
      const now = cells.findIndex((value) => typeof value === "number");
      cells[now] = clock;
    },
    input: () => nodes().find((node) => node.type === "input").props,
    button: (label) =>
      nodes().find((node) => node.type === "Button" && node.props.label === label)?.props,
    submitButton: () => nodes().find((node) => node.props?.type === "submit").props,
    alert: () => nodes().find((node) => node.props?.role === "alert"),
    type: (value) =>
      nodes()
        .find((node) => node.type === "input")
        .props.onChange({ target: { value } }),
    submit: () =>
      nodes()
        .find((node) => node.type === "form")
        .props.onSubmit({ preventDefault() {} }),
    unmount: () => cells.forEach((value) => value?.cleanup?.()),
  };
}
const answer = { challengeId: "c1", expiresIn: 600, resendAfter: 60 };
async function atCode(options) {
  const h = harness(options);
  h.type("ada@college.test");
  h.submit();
  h.replies.send.resolve(answer);
  await flush();
  return h;
}

test("email, code, in", async () => {
  const h = await atCode();
  assert.deepEqual(h.calls, [["send", "ada@college.test"]]);
  assert.equal(
    h.byId("email-sign-in-step").props.children,
    "If this email is registered, we’ve sent an 8-digit code. It works for 10 minutes."
  );
  assert.equal(h.input().autoComplete, "one-time-code");
  h.type("Your sign-in code is 01234567.");
  h.submit();
  h.replies.check.resolve({ token: "t" });
  await flush();
  assert.deepEqual(h.calls[1], ["check", "c1", "01234567"]);
  assert.deepEqual(h.told, [["signed-in", { token: "t" }]]);
  // On its way to Home: another Enter must not spend the used code.
  h.submit();
  assert.equal(h.calls.length, 2);
  assert.equal(h.submitButton().isDisabled, true);
});

test("the address box never keeps an address for the next person", () => {
  assert.equal(harness().input().autoComplete, "off");
});

test("pressing a button twice sends one request", async () => {
  const h = harness();
  h.type("ada@college.test");
  h.submit();
  h.submit();
  assert.equal(h.calls.length, 1);
  h.replies.send.resolve(answer);
  await flush();
  h.type("12345678");
  h.submit();
  h.submit();
  h.button("Send again in 60s").onClick();
  assert.equal(h.calls.length, 2);
});

test("an incomplete address or code is caught here, and tied to its field", async () => {
  const h = harness();
  h.submit();
  assert.equal(h.calls.length, 0);
  assert.equal(h.input()["aria-invalid"], true);
  assert.match(h.input()["aria-describedby"], /email-sign-in-error/);
  const c = await atCode();
  c.type("123");
  c.submit();
  assert.equal(c.calls.length, 1);
  assert.equal(
    c.alert().props.title,
    "Enter the whole code: 8 digits from the email, or 10 digits from staff."
  );
});

test("the code can be sent again after the wait, not before", async () => {
  const h = await atCode();
  assert.equal(h.button("Send again in 60s").isDisabled, true);
  h.tick(60_000);
  h.button("Send the code again").onClick();
  assert.equal(h.calls.length, 2);
  h.replies.send.resolve({ challengeId: "c2", expiresIn: 540, resendAfter: 60 });
  await flush();
  assert.match(h.byId("email-sign-in-step").props.children, /sent the code again.*9 more minutes/);
  h.type("12345678");
  h.submit();
  assert.deepEqual(h.calls[2], ["check", "c2", "12345678"]);
});

test("an expired code turns the main button into a new one", async () => {
  const h = await atCode();
  h.tick(600_000);
  assert.match(h.alert().props.title, /expired/);
  assert.equal(h.submitButton().label, "Send a new code");
  h.submit();
  assert.equal(h.calls[1][0], "send");
});

test("after five wrong codes only a new code is offered", async () => {
  const h = await atCode();
  for (let i = 0; i < 5; i++) {
    h.type("11111111");
    h.submit();
    h.replies.check.reject(new ProctorApiError("That code is wrong or has expired.", 401));
    await flush();
  }
  assert.match(h.alert().props.title, /5 wrong codes/);
  assert.equal(h.submitButton().label, "Send a new code in 60s");
  assert.equal(h.submitButton().isDisabled, true);
});

test("switched off, out of date and offline go to the page", async () => {
  for (const [error, name] of [
    [new ProctorApiError("Not Found", 404), "unavailable"],
    [new ProctorApiError("Too old", 426), "upgrade"],
    [new ProctorApiError("Cannot reach the exam server.", 0, "UNREACHABLE"), "unreachable"],
  ]) {
    const h = harness();
    h.type("ada@college.test");
    h.submit();
    h.replies.send.reject(error);
    await flush();
    assert.equal(h.told[0][0], name);
    // Still theirs to try again.
    assert.equal(h.submitButton().isDisabled, false);
  }
});

test("the password is one press away, except while a code is being checked", async () => {
  const label = "Use a login ID and password instead";
  const h = harness();
  h.type("ada@college.test");
  h.submit();
  assert.equal(h.button(label).isDisabled, false);
  h.button(label).onClick();
  h.unmount();
  h.replies.send.reject(new ProctorApiError("Not Found", 404));
  await flush();
  // The abandoned request says nothing to the page they moved on to.
  assert.deepEqual(h.told, [["password", h.told[0][1]]]);
  const c = await atCode();
  c.type("12345678");
  c.submit();
  assert.equal(c.button(label).isDisabled, true);
});

test("a notice shows until the first try", () => {
  const h = harness({ notice: "Your login was revoked." });
  assert.equal(h.alert().props.title, "Your login was revoked.");
  h.type("ada@college.test");
  h.submit();
  assert.equal(h.alert(), undefined);
});

test("the page hears of the last failure, and that a new try has begun", async () => {
  const h = harness();
  h.type("ada@college.test");
  h.submit();
  h.replies.send.reject(new ProctorApiError("Cannot reach the exam server.", 0, "UNREACHABLE"));
  await flush();
  assert.deepEqual(h.problems, [null, 0]);
  h.submit();
  assert.deepEqual(h.problems, [null, 0, null]);
  h.replies.send.resolve(answer);
  await flush();
  assert.deepEqual(h.problems, [null, 0, null]);
});
