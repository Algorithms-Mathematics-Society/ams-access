// C-06: a session id remembered on this device is a hint, not the truth. It
// can belong to whoever sat this contest here before.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { STORAGE_KEYS } from "../../constants/storage-keys.ts";
import { loadForSession, rememberedSession, resultsErrorMessage } from "./session-lookup.ts";

function memoryStore(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
  };
}
const notFound = Object.assign(Error("session not found"), { status: 404 });
const record = (id, contest = "contest-X") => JSON.stringify({ id, contest_id: contest });

test("the remembered session is read for this contest only", () => {
  const store = memoryStore({
    [STORAGE_KEYS.LAST_SESSION]: record("old", "another-contest"),
    [STORAGE_KEYS.ACTIVE_SESSION]: record("mine"),
  });
  assert.deepEqual(rememberedSession(store, "contest-X"), {
    id: "mine",
    key: STORAGE_KEYS.ACTIVE_SESSION,
  });
  assert.equal(rememberedSession(memoryStore({ [STORAGE_KEYS.LAST_SESSION]: "{" }), "c"), null);
});

test("a remembered session the server does not know is dropped and the participant's own is used", async () => {
  const store = memoryStore({ [STORAGE_KEYS.LAST_SESSION]: record("session-of-A") });
  const asked = [];
  const result = await loadForSession({
    store,
    contestId: "contest-X",
    lookup: async () => "session-of-B",
    load: async (sessionId) => {
      asked.push(sessionId);
      if (sessionId === "session-of-A") throw notFound;
      return `submissions of ${sessionId}`;
    },
  });
  assert.deepEqual(asked, ["session-of-A", "session-of-B"]);
  assert.equal(result, "submissions of session-of-B");
  assert.equal(
    store.getItem(STORAGE_KEYS.LAST_SESSION),
    null,
    "the stale record must not be asked again"
  );
});

test("a remembered session that works is used without asking the server which it is", async () => {
  const store = memoryStore({ [STORAGE_KEYS.LAST_SESSION]: record("mine") });
  let lookups = 0;
  const result = await loadForSession({
    store,
    contestId: "contest-X",
    lookup: async () => (lookups++, "other"),
    load: async (sessionId) => sessionId,
  });
  assert.equal(result, "mine");
  assert.equal(lookups, 0);
});

test("other failures are not mistaken for a stale record, and no session at all is reported as such", async () => {
  const store = memoryStore({ [STORAGE_KEYS.LAST_SESSION]: record("mine") });
  const offline = Object.assign(Error("offline"), { status: 0 });
  await assert.rejects(
    loadForSession({
      store,
      contestId: "contest-X",
      lookup: async () => "other",
      load: async () => {
        throw offline;
      },
    }),
    offline
  );
  assert.match(store.getItem(STORAGE_KEYS.LAST_SESSION), /mine/);
  assert.equal(
    await loadForSession({
      store: memoryStore(),
      contestId: "contest-X",
      lookup: async () => null,
      load: async () => assert.fail("nothing to load"),
    }),
    null
  );
});

test("only a failure to reach the server is described as a connection problem", () => {
  assert.match(
    resultsErrorMessage(Object.assign(Error("x"), { status: 0 })),
    /check your connection/i
  );
  assert.match(resultsErrorMessage(new TypeError("Load failed")), /check your connection/i);
  for (const status of [404, 409, 500, 503]) {
    const message = resultsErrorMessage(Object.assign(Error("x"), { status }));
    assert.doesNotMatch(message, /connection/i);
    assert.match(message, /try again|refresh/i);
    assert.doesNotMatch(message, /last successful update/);
    assert.equal(
      resultsErrorMessage(Object.assign(Error("x"), { status }), true),
      `${message} Any results below are from the last successful update.`
    );
    assert.doesNotMatch(message, /\u2014/);
  }
});

test("the results page loads through the fallback", () => {
  const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
  assert.match(page, /loadForSession\(/);
  assert.match(page, /resultsErrorMessage\(caught, /);
  assert.doesNotMatch(page, /function resolveSessionId/);
});
