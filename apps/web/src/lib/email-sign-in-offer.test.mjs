import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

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
  void fetchClientVersion("https://api.test");
  assert.equal(fetch.mock.callCount(), 2);
});

test("the login screen waits only for what is left of 3 s", async () => {
  const { offerWaitLeft } = await import("./email-sign-in-offer.ts");
  assert.deepEqual([0, 1_000, 3_000, 5_000].map(offerWaitLeft), [3_000, 2_000, 0, 0]);
  const page = readFileSync(new URL("../app/login/page.tsx", import.meta.url), "utf8");
  assert.match(page, /offerWaitLeft\(versionQuestionAgeMs\(\)\)/);
});
