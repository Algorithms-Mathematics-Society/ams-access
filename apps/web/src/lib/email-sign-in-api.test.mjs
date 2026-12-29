import test from "node:test";
import assert from "node:assert/strict";
import { STORAGE_KEYS } from "../constants/storage-keys.ts";
import * as proctor from "./proctor-api.ts";
import * as emailApi from "./email-sign-in-api.ts";

const TOKEN = "ams_participant_token_v5";
const uidA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const uidB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const tokenFor = (sub) => `${btoa(JSON.stringify({ sub }))}.sig`;

async function setup(t, answer) {
  const saved = new Map();
  const store = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => void saved.set(key, String(value)),
    removeItem: (key) => void saved.delete(key),
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  t.after(() => {
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete globalThis.localStorage;
  });
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({
      path: new URL(url).pathname,
      body: JSON.parse(init.body),
      headers: init.headers,
    });
    return answer(new URL(url).pathname);
  });
  // One module holds one token: every test starts signed out.
  proctor.logout();
  saved.clear();
  const api = { ...proctor, ...emailApi };
  return { api, saved, requests };
}
const json = (body, status = 200, headers) =>
  new Response(JSON.stringify(body), { status, headers });
const loginOut = (sub) => ({
  token: tokenFor(sub),
  expires_in: 3600,
  server_time: new Date().toISOString(),
  user: { uid: sub, display_name: "Ada", username: "ada" },
  contest: null,
});

test("requestEmailCode sends the trimmed address and returns the contract's fields", async (t) => {
  const h = await setup(t, () => json({ challenge_id: "c1", expires_in: 600, resend_after: 60 }));
  assert.deepEqual(await h.api.requestEmailCode(" Ada@College.test\n"), {
    challengeId: "c1",
    expiresIn: 600,
    resendAfter: 60,
  });
  assert.equal(h.requests[0].path, "/participant/email-code");
  assert.deepEqual(h.requests[0].body, { email: "Ada@College.test" });
  assert.ok(h.requests[0].headers["X-AMS-Client-Version"]);
  assert.equal(h.api.hasToken(), false);
});

test("emailLogin keeps the token exactly as a password sign-in does", async (t) => {
  const h = await setup(t, () => json(loginOut(uidA)));
  const result = await h.api.emailLogin("c1", "012345");
  assert.deepEqual(h.requests[0].body, { challenge_id: "c1", code: "012345" });
  assert.equal(h.requests[0].path, "/participant/email-login");
  assert.equal(result.user.display_name, "Ada");
  assert.equal(h.api.currentParticipantUid(), uidA);
  assert.equal(h.saved.get(TOKEN), tokenFor(uidA));
});

test("an answer without a sign-in in it signs nobody in, whichever way they came", async (t) => {
  const { user, ...nobody } = loginOut(uidA);
  assert.ok(user);
  for (const answer of [{}, null, [], { token: 5, user }, nobody])
    for (const signIn of ["studentLogin", "emailLogin"]) {
      const h = await setup(t, () => json(answer));
      await assert.rejects(h.api[signIn]("asha", "secret"), (error) => {
        assert.ok(error instanceof proctor.ProctorApiError, `${signIn}: ${error}`);
        assert.equal(error.code, "BAD_RESPONSE");
        assert.match(error.message, /did not come from the exam server/);
        return true;
      });
      assert.equal(h.saved.size, 0, `${signIn} stored something of ${JSON.stringify(answer)}`);
      assert.equal(h.api.hasToken(), false);
    }
});

for (const [who, sub, kept] of [
  ["the same person", uidA, true],
  ["someone else", uidB, false],
]) {
  test(`after an expired sign-in, ${who} ${kept ? "keeps" : "never sees"} the session record`, async (t) => {
    const h = await setup(t, () => json(loginOut(sub)));
    h.saved.set("ams_resume_owner", uidA);
    h.saved.set(STORAGE_KEYS.ACTIVE_SESSION, JSON.stringify({ id: "s1" }));
    // The launch gate's expired exit leaves a signed-out module behind.
    h.api.logout();
    await h.api.emailLogin("c1", "123456");
    assert.equal(h.saved.has(STORAGE_KEYS.ACTIVE_SESSION), kept);
  });
}

test("a refused code leaves nobody signed in", async (t) => {
  const h = await setup(t, () => json({ detail: "That code is wrong or has expired." }, 401));
  await assert.rejects(h.api.emailLogin("c1", "123456"), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.message, "That code is wrong or has expired.");
    return true;
  });
  assert.equal(h.api.hasToken(), false);
});

test("a 429 carries the server's wait", async (t) => {
  const h = await setup(t, () => json({ detail: "Too many." }, 429, { "Retry-After": "90" }));
  await assert.rejects(h.api.requestEmailCode("a@b.c"), { status: 429, retryAfterSeconds: 90 });
});

test("a network's own sign-in page is not mistaken for the server", async (t) => {
  const h = await setup(t, () => new Response("<html>Wi-Fi login</html>", { status: 200 }));
  await assert.rejects(h.api.requestEmailCode("a@b.c"), { code: "BAD_RESPONSE" });
  await assert.rejects(h.api.emailLogin("c1", "123456"), { code: "BAD_RESPONSE" });
  assert.equal(h.api.hasToken(), false);
  assert.equal(h.saved.has(TOKEN), false);
});
