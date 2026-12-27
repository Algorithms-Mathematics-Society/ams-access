import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";

let moduleId = 0;
const fresh = async () => {
  const id = ++moduleId;
  const update = await import(`./client-update.ts?offer=${id}`);
  const { watchEmailSignIn } = await import("./email-sign-in-offer.ts");
  return { ...update, watchEmailSignIn };
};
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const answer = (body) => new Response(JSON.stringify(body), { status: 200 });

test("the app remembers whether the server offers email sign-in", async (t) => {
  const { fetchClientVersion, knownEmailSignIn } = await fresh();
  let body = { latest: "6.0.1" };
  t.mock.method(globalThis, "fetch", async () => {
    if (!body) throw new Error("offline");
    return answer(body);
  });
  assert.equal(knownEmailSignIn(), null);
  // A server from before the feature says nothing about it.
  assert.equal((await fetchClientVersion("https://api.test")).email_sign_in, false);
  assert.equal(knownEmailSignIn(), false);
  for (const [value, offered] of [
    [true, true],
    [false, false],
    ["true", false],
    [1, false],
  ]) {
    body = { latest: "6.0.1", email_sign_in: value };
    assert.equal((await fetchClientVersion("https://api.test")).email_sign_in, offered);
    assert.equal(knownEmailSignIn(), offered);
  }
  // A failed check says nothing, so the last answer stands.
  body = { latest: "6.0.1", email_sign_in: true };
  await fetchClientVersion("https://api.test");
  body = null;
  assert.equal(await fetchClientVersion("https://api.test"), null);
  assert.equal(knownEmailSignIn(), true);
});

function watcher(replies) {
  const timers = [];
  const answers = [];
  let asked = 0;
  return {
    timers,
    answers,
    asked: () => asked,
    deps: {
      ask: async () => {
        asked++;
        const reply = replies.shift();
        return reply === undefined ? null : { email_sign_in: reply };
      },
      random: () => 0.5,
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: (id) => void (timers[id - 1] && (timers[id - 1].fn = () => {})),
    },
  };
}

test("an answer is given once and nothing is asked again", async () => {
  const { watchEmailSignIn } = await fresh();
  for (const offered of [true, false]) {
    const w = watcher([offered]);
    watchEmailSignIn((value) => w.answers.push(value), w.deps);
    await flush();
    assert.deepEqual(w.answers, [offered]);
    assert.equal(w.asked(), 1);
    assert.equal(w.timers.length, 0);
  }
});

test("with no answer the password form shows and the question is repeated, less and less often", async () => {
  const { watchEmailSignIn } = await fresh();
  const w = watcher([]);
  watchEmailSignIn((value) => w.answers.push(value), w.deps);
  for (let i = 0; i < 20; i++) {
    await flush();
    w.timers[i]?.fn();
  }
  await flush();
  assert.ok(w.asked() <= 9, `asked ${w.asked()} times`);
  assert.deepEqual([...new Set(w.answers)], [null]);
  assert.ok(w.timers[0].ms >= 5_000);
  assert.ok(w.timers.at(-1).ms > w.timers[0].ms);
});

test("a later answer still arrives, and leaving the page stops the asking", async () => {
  const { watchEmailSignIn } = await fresh();
  const late = watcher([undefined, true]);
  watchEmailSignIn((value) => late.answers.push(value), late.deps);
  await flush();
  late.timers[0].fn();
  await flush();
  assert.deepEqual(late.answers, [null, true]);

  const left = watcher([undefined, true]);
  const stop = watchEmailSignIn((value) => left.answers.push(value), left.deps);
  stop();
  await flush();
  assert.deepEqual(left.answers, []);
  assert.equal(left.timers.length, 0);
});

test("two screens that ask at the same time share one question", async (t) => {
  const { fetchClientVersion, versionQuestionAgeMs, knownEmailSignIn } = await fresh();
  let reply;
  const fetch = t.mock.method(globalThis, "fetch", () => new Promise((r) => (reply = r)));
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  assert.equal(versionQuestionAgeMs(), 0);
  const launch = fetchClientVersion("https://api.test");
  now = 3_500;
  assert.equal(versionQuestionAgeMs(), 2_500);
  const login = fetchClientVersion("https://api.test");
  assert.equal(fetch.mock.callCount(), 1);
  reply(answer({ latest: "6.2.0", email_sign_in: true }));
  assert.equal((await login).latest, "6.2.0");
  assert.equal(await launch, await login);
  assert.equal(knownEmailSignIn(), true);
  assert.equal(versionQuestionAgeMs(), 0);
  // A later question is a new one.
  const later = fetchClientVersion("https://api.test");
  assert.equal(fetch.mock.callCount(), 2);
  reply(answer({ latest: "6.2.0" }));
  await later;
});

test("the login screen waits only for what is left of 3 s", async () => {
  const { offerWaitLeft } = await import("./email-sign-in-offer.ts");
  assert.deepEqual([0, 1_000, 3_000, 5_000].map(offerWaitLeft), [3_000, 2_000, 0, 0]);
  const page = readFileSync(new URL("../app/login/page.tsx", import.meta.url), "utf8");
  assert.match(page, /offerWaitLeft\(versionQuestionAgeMs\(\)\)/);
});

const loginPage = readFileSync(new URL("../app/login/page.tsx", import.meta.url), "utf8");
/** The login screen's own effect, cut out of the page. */
const offerEffect = (() => {
  const ast = ts.createSourceFile("page.tsx", loginPage, 99, true, ts.ScriptKind.TSX);
  let found;
  (function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(ast) === "useEffect")
      if (node.arguments[0].getText(ast).includes("watchEmailSignIn("))
        found = node.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  })(ast);
  assert.ok(found);
  return ts.transpileModule(`const effect = ${found};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
})();

/**
 * The launch screen asks at 0 s and gives up waiting after 3 s; then the login
 * screen opens. The network comes up at `up`, an answer needs 300 ms more.
 * `during` is what the student does at a time. Returns when each form came.
 */
async function slowStart(t, { up, during = {}, focused = null }) {
  const { fetchClientVersion, versionQuestionAgeMs, versionQuestionIsOut } = await fresh();
  const { offerWaitLeft, signInFormIsFree, watchEmailSignIn } =
    await import("./email-sign-in-offer.ts");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(
    globalThis,
    "fetch",
    (_url, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("abort")));
        const reply = () => resolve(answer({ latest: "6.2.0", email_sign_in: true }));
        setTimeout(reply, Math.max(up - now, 0) + 300);
      })
  );
  const seen = { forms: [], button: null };
  const slip = { begun: { current: false }, focused };
  let method = null;
  let opened = false;
  const open = () => {
    if (opened) return;
    opened = true;
    const scope = {
      emailOffered: null,
      setMethod: (next) => {
        const value = typeof next === "function" ? next(method) : next;
        if (value !== method) seen.forms.push([(method = value), now]);
      },
      setEmailOffered: (value) => value && (seen.button ??= now),
      slipBegun: slip.begun,
      document: {
        get activeElement() {
          return slip.focused;
        },
      },
      resolveApiBase: () => "https://api.test",
      ...{ fetchClientVersion, versionQuestionAgeMs, versionQuestionIsOut },
      ...{ offerWaitLeft, signInFormIsFree, watchEmailSignIn },
    };
    new Function(...Object.keys(scope), `${offerEffect}\neffect();`)(...Object.values(scope));
  };
  void fetchClientVersion("https://api.test").then((info) => {
    // An answer in time: the login screen knows it from its first picture.
    if (info && !opened) {
      opened = true;
      seen.forms.push(["email", now]);
      seen.button = now;
    }
  });
  setTimeout(open, 3_000);
  for (; now < 30_000; ) {
    now += 50;
    t.mock.timers.tick(50);
    await flush();
    await flush();
    during[now]?.(slip);
  }
  return seen;
}

// What the app did when the launch screen still waited for the whole answer.
for (const [up, email] of [
  [1_000, 1_300],
  [3_500, 3_800],
  [5_000, 5_300],
  [6_500, 6_800],
])
  test(`a network that comes up after ${up / 1000} s: the email form is there at ${email / 1000} s`, async (t) => {
    const { forms, button } = await slowStart(t, { up });
    assert.deepEqual(forms.at(-1), ["email", email]);
    assert.equal(button, email);
    if (up > 3_000) assert.deepEqual(forms[0], ["password", 3_000]);
  });

test("a login ID form that somebody uses stays: a late answer only adds the button", async (t) => {
  const used = {
    "typed something": { during: { 4_000: (slip) => (slip.begun.current = true) } },
    "is somewhere else, as in the help window": {
      focused: { closest: () => null, ownerDocument: {} },
    },
  };
  for (const [what, options] of Object.entries(used)) {
    const { forms, button } = await slowStart(t, { up: 5_000, ...options });
    assert.deepEqual(forms, [["password", 3_000]], what);
    assert.equal(button, 5_300, what);
    t.mock.reset();
  }
});

test("each key, each paste and each press of Sign in count as begun", () => {
  assert.match(loginPage, /setLoginId=\{\(value\) => \{\s*slipBegun\.current = true;\s*setLoginId/);
  assert.match(
    loginPage,
    /setPassword=\{\(value\) => \{\s*slipBegun\.current = true;\s*setPassword/
  );
  assert.match(loginPage, /event\.preventDefault\(\);\s*slipBegun\.current = true;/);
});

test("the untouched form is free, with the cursor in it or nowhere", async () => {
  const { signInFormIsFree } = await import("./email-sign-in-offer.ts");
  const body = { closest: () => null };
  body.ownerDocument = { body };
  const field = { closest: (what) => (what === "[data-login-form]" ? {} : null) };
  field.ownerDocument = { body };
  const elsewhere = { closest: () => null, ownerDocument: { body } };
  assert.deepEqual(
    [null, body, field, elsewhere].map((focused) => signInFormIsFree(false, focused)),
    [true, true, true, false]
  );
  assert.equal(signInFormIsFree(true, field), false);
  const slip = readFileSync(
    new URL("../app/login/components/SlipForm.tsx", import.meta.url),
    "utf8"
  );
  assert.match(slip, /<form[^>]*data-login-form/);
});

test("a question that was only joined and stayed empty is asked again at once", async () => {
  const { watchEmailSignIn } = await fresh();
  const w = watcher([undefined, undefined, true]);
  let out = true;
  const stop = watchEmailSignIn((value) => w.answers.push(value), {
    ...w.deps,
    joins: () => out && !(out = false),
  });
  await flush();
  assert.equal(w.asked(), 2);
  assert.deepEqual(w.answers, [null], "only its own question says: not known");
  assert.equal(w.timers.length, 1, "its own failed question waits");
  assert.ok(w.timers[0].ms >= 5_000);
  stop();
});
