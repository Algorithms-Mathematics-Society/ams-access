import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { bufferKey } from "../session/contest/answer-buffer.ts";
import { currentToken, logout, setToken, authGeneration } from "../../lib/proctor-api.ts";
import {
  beginSignOut,
  endParticipantSession,
  hasOwnUnsentWork,
  markSessionOwner,
} from "../../lib/participant-exit.ts";
import * as exit from "../../lib/participant-exit.ts";
const discardRecordedSessions = (...args) => exit.discardRecordedSessions(...args);

// Home's real signOut and sign-in banner, lifted from page.tsx.
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8").replaceAll(
  "\r\n",
  "\n"
);
function makeStorage() {
  const store = Object.create(null);
  Object.defineProperties(store, {
    getItem: { value: (key) => store[key] ?? null },
    setItem: { value: (key, value) => void (store[key] = String(value)) },
    removeItem: { value: (key) => void delete store[key] },
  });
  return store;
}
globalThis.window = {};
globalThis.localStorage = makeStorage();
globalThis.sessionStorage = makeStorage();
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const tokenFor = (uid) => `${Buffer.from(JSON.stringify({ sub: uid })).toString("base64url")}.sig`;

function signOutFn(extra = {}) {
  const start = source.indexOf("  async function signOut() {");
  const end = source.indexOf("\n  // Match the existing resume guards", start);
  const js = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const calls = { timers: [], navigation: [], signingOut: [] };
  const context = {
    setConfirmDiscardOpen() {},
    setSigningOut: (v) => calls.signingOut.push(v),
    setActiveNav() {},
    setResumeStatus() {},
    clearQueryCache() {},
    recoveryEpochRef: { current: 0 },
    signOutInFlightRef: { current: false },
    beginSignOut,
    logout,
    authGeneration,
    discardRecordedSessions,
    endParticipantSession: (kind, clear) => endParticipantSession(kind, clear, localStorage),
    hasNativeBridge: () => true,
    window: {},
    invoke: async () => {},
    withTelemetryTimeout: (p) => p,
    flushNativeEvents: async () => {},
    setTimeout: (f) => calls.timers.push(f),
    router: { push: (p) => calls.navigation.push(p) },
    ...extra,
  };
  // discardRecordedSessions reads the global device storage.
  context.discardRecordedSessions = (owner) => discardRecordedSessions(owner, localStorage);
  vm.runInNewContext(js, context);
  return { signOut: context.signOut, calls };
}

function reset() {
  for (const key of Object.keys(localStorage)) localStorage.removeItem(key);
  logout();
}
function seed(uid, session) {
  setToken(tokenFor(uid), 3600);
  markSessionOwner(session, localStorage);
  localStorage.setItem(bufferKey(session, "P1"), `${uid} work ${session}`);
}

test("a slow sign-out never lands on the next person who signs in", async () => {
  reset();
  seed(B, "B1");
  endParticipantSession("replaced", () => {}, localStorage);
  seed(A, "A1");
  let release;
  const flush = new Promise((r) => (release = r));
  const { signOut, calls } = signOutFn({ flushNativeEvents: () => flush });
  const pending = signOut();
  assert.equal(currentToken(), null);
  // Home's banner Sign in, then B signs in and works.
  endParticipantSession("expired", () => {}, localStorage);
  seed(B, "B2");
  const tokenB = currentToken();
  release();
  await pending;
  assert.equal(currentToken(), tokenB, "B is still signed in");
  assert.equal(localStorage.getItem(bufferKey("B1", "P1")), `${B} work B1`);
  assert.equal(localStorage.getItem(bufferKey("B2", "P1")), `${B} work B2`);
  assert.equal(localStorage.getItem("ams_session_owner:B1"), B);
  assert.equal(localStorage.getItem("ams_session_owner:B2"), B);
  assert.equal(localStorage.getItem(bufferKey("A1", "P1")), null, "A's own work is removed");
  assert.equal(localStorage.getItem("ams_session_owner:A1"), null);
  assert.equal(calls.navigation.length, 0);
  assert.equal(calls.timers.length, 0, "no delayed navigation");
});

test("the same person signing back in during a slow sign-out keeps the work", async () => {
  reset();
  seed(A, "A1");
  let release;
  const flush = new Promise((r) => (release = r));
  const { signOut, calls } = signOutFn({ flushNativeEvents: () => flush });
  const pending = signOut();
  endParticipantSession("expired", () => {}, localStorage);
  seed(A, "A1");
  const token = currentToken();
  release();
  await pending;
  assert.equal(currentToken(), token, "A is still signed in");
  assert.equal(localStorage.getItem(bufferKey("A1", "P1")), `${A} work A1`);
  assert.equal(localStorage.getItem("ams_session_owner:A1"), A);
  assert.equal(calls.navigation.length + calls.timers.length, 0);
});

test("the ordinary sign-out is unchanged", async () => {
  reset();
  seed(A, "A1");
  const { signOut, calls } = signOutFn();
  await signOut();
  assert.equal(currentToken(), null);
  assert.equal(localStorage.getItem(bufferKey("A1", "P1")), null);
  assert.equal(calls.timers.length, 1);
  calls.timers[0]();
  assert.deepEqual([...calls.navigation], ["/"]);
});

test("a failed cleanup keeps the saved work and can be retried", async () => {
  reset();
  seed(A, "A1");
  let fail = true;
  const { signOut, calls } = signOutFn({
    flushNativeEvents: async () => {
      if (fail) throw new Error("native");
    },
  });
  await signOut();
  assert.equal(localStorage.getItem(bufferKey("A1", "P1")), `${A} work A1`);
  assert.deepEqual([...calls.signingOut], [true, false]);
  assert.equal(calls.timers.length, 0);
  fail = false;
  await signOut();
  assert.equal(currentToken(), null);
  assert.deepEqual([...calls.signingOut], [true, false, true]);
  assert.equal(calls.timers.length, 1, "the retry finishes and navigates as before");
});

test("a cancelled confirm leaves the signed-in participant and the work alone", () => {
  reset();
  seed(A, "A1");
  assert.equal(hasOwnUnsentWork(localStorage, A), true);
  assert.equal(currentToken(), tokenFor(A));
  assert.equal(localStorage.getItem(bufferKey("A1", "P1")), `${A} work A1`);
  assert.match(
    source,
    /onClick=\{\(\) => setConfirmDiscardOpen\(false\)\}|setConfirmDiscardOpen\(false\)/
  );
});

test("the expired sign-in banner's Sign in is disabled while signing out", () => {
  assert.match(
    source,
    /label=\{signingOut \? "Signing out\.\.\." : "Sign in"\}\s+isDisabled=\{signingOut\}/
  );
});

test("someone who signs out is not told that their sign-in expired", () => {
  const start = source.indexOf("  const signInExpired =");
  const code = source.slice(start, source.indexOf(";\n", start) + 1);
  const wasExpired = { current: false };
  const shown = (signingOut, signedIn) =>
    new Function(
      "wasExpired",
      "signingOut",
      "identityHydrated",
      "hasToken",
      "invitedContestsQuery",
      "ProctorApiError",
      `${code}; return signInExpired;`
    )(wasExpired, signingOut, true, () => signedIn, {}, class {});
  assert.equal(shown(true, false), false, "the token goes first, the page a moment later");
  assert.equal(shown(false, false), true, "after a failed clean-up it shows as before");
  wasExpired.current = true;
  assert.equal(shown(true, false), true, "it had expired before: the notice stays");
  assert.equal(shown(false, true), false);
  // The list stays for that moment, and nothing in it leads into a contest.
  assert.match(source, /onPreflight=\{signingOut \? ignoreEntry : openPreflight\}/);
  assert.match(source, /const contestsForUpdate =\s+signingOut \|\|/);
});

test("discardRecordedSessions removes only the named participant's recorded sessions", () => {
  reset();
  seed(A, "A1");
  seed(B, "B1");
  localStorage.setItem("ams_active_session", JSON.stringify({ id: "B1" }));
  const tokenB = currentToken();
  discardRecordedSessions(A, localStorage);
  assert.equal(localStorage.getItem(bufferKey("A1", "P1")), null);
  assert.equal(localStorage.getItem("ams_session_owner:A1"), null);
  assert.equal(localStorage.getItem(bufferKey("B1", "P1")), `${B} work B1`);
  assert.equal(localStorage.getItem("ams_session_owner:B1"), B);
  assert.equal(localStorage.getItem("ams_active_session"), JSON.stringify({ id: "B1" }));
  assert.equal(currentToken(), tokenB);
  discardRecordedSessions(null, localStorage);
  assert.equal(localStorage.getItem(bufferKey("B1", "P1")), `${B} work B1`);
});
