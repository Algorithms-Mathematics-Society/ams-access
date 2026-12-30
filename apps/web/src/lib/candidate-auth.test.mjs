// Authenticated request headers.
//
// The previous version of this file passed while testing a storage key
// nothing wrote. `candidate-auth` kept its own token under
// `ams_candidate_token`; the slip login writes `ams_participant_token`. So
// every `authHeaders()` call went out with no `Authorization`, every
// authenticated route answered 401, and the suite was green throughout.
//
// These tests therefore assert against the key the login actually writes, and
// go through `proctor-api`, the token's single owner, rather than a private
// copy.

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

import { authHeaders, participantToken } from "./candidate-auth.ts";
import { createDeviceRelease, releaseRestoreStatus } from "./release-device-controls.ts";
import { endNativeWatchers, flushNativeEvents } from "../app/session/contest/proctor-signal.ts";
import { STORAGE_KEYS, finishedContestKey } from "../constants/storage-keys.ts";
import { bufferKey, isBufferKey } from "../app/session/contest/answer-buffer.ts";
import { AUTH_RECHECK_MS, onUnauthorized } from "../app/session/contest/auth-loss.ts";
import {
  authGeneration,
  currentToken,
  hasToken,
  listContests,
  logout,
  restoreToken,
  setToken,
  uploadIdentityPhoto,
} from "./proctor-api.ts";
import {
  beginSignOut,
  endParticipantSession,
  discardRecordedSessions,
  hasOwnUnsentWork,
  markSessionOwner,
} from "./participant-exit.ts";

const TOKEN_KEY = "ams_participant_token_v5";
const EXPIRY_KEY = "ams_participant_token_expires_at_v5";
const require = createRequire(import.meta.url);
const ts = require("typescript");

function makeLocalStorage() {
  const store = Object.create(null);
  Object.defineProperties(store, {
    getItem: {
      value(k) {
        return this[k] ?? null;
      },
      writable: true,
    },
    setItem: {
      value(k, v) {
        this[k] = String(v);
      },
    },
    removeItem: {
      value(k) {
        delete this[k];
      },
      writable: true,
    },
    clear: {
      value() {
        for (const key of Object.keys(this)) delete this[key];
      },
    },
  });
  return store;
}

beforeEach(() => {
  globalThis.window = {};
  globalThis.localStorage = makeLocalStorage();
  if (typeof globalThis.crypto === "undefined") {
    globalThis.crypto = { randomUUID: () => "test-device-uuid-1234" };
  }
  // A new sign-in clears a prior test's explicit logout guard.
  setToken("test-reset");
  setToken(null);
});

test("a token set by the login is visible to authHeaders", () => {
  setToken("slip-token");
  assert.equal(participantToken(), "slip-token");
  assert.equal(authHeaders()["Authorization"], "Bearer slip-token");
});

test("the token is read from the key the login actually writes", () => {
  // The regression this file exists for. A token present in storage under
  // the participant key must be picked up even with cold module state, a
  // hard reload of a deep route is exactly the crash case resume covers.
  localStorage.setItem(TOKEN_KEY, "restored-from-storage");
  assert.equal(participantToken(), "restored-from-storage");
  assert.equal(authHeaders()["Authorization"], "Bearer restored-from-storage");
});

test("no Authorization when nobody is signed in", () => {
  const headers = authHeaders();
  assert.equal(Object.prototype.hasOwnProperty.call(headers, "Authorization"), false);
});

test("every header map names the client version, signed in or not", () => {
  assert.equal(
    authHeaders()["X-AMS-Client-Version"],
    process.env.NEXT_PUBLIC_APP_VERSION ?? "2.0.0"
  );
  setToken("versioned");
  assert.ok(authHeaders()["X-AMS-Client-Version"]);
});

test("signing out drops the Authorization header", () => {
  setToken("temporary");
  setToken(null);
  assert.equal(Object.prototype.hasOwnProperty.call(authHeaders(), "Authorization"), false);
});

test("a fast device clock cannot discard a server-valid token on reload", () => {
  localStorage.setItem(TOKEN_KEY, "server-valid");
  localStorage.setItem(EXPIRY_KEY, String(Date.now() - 1000));
  assert.equal(participantToken(), "server-valid");
  assert.equal(authHeaders().Authorization, "Bearer server-valid");
});

test("a restored token still obeys the server's authentication rejection", async (t) => {
  localStorage.setItem(TOKEN_KEY, "expired-on-server");
  localStorage.setItem(EXPIRY_KEY, String(Date.now() - 1000));
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.headers.Authorization, "Bearer expired-on-server");
    return new Response(JSON.stringify({ detail: "Token expired" }), { status: 401 });
  });
  await assert.rejects(listContests(), (error) => error.status === 401);
});

test("a stored token with no recorded expiry is still used", () => {
  // The server is the authority and answers 401 if it disagrees. Discarding
  // it here would force a re-login for a token that still works.
  localStorage.setItem(TOKEN_KEY, "no-expiry-recorded");
  assert.equal(participantToken(), "no-expiry-recorded");
});

test("canonical logout drops the live token, expiry, headers and request bearer", async () => {
  setToken("temporary", 3600);
  assert.equal(hasToken(), true);
  assert.ok(localStorage.getItem(EXPIRY_KEY));
  logout();
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
  assert.equal(localStorage.getItem(EXPIRY_KEY), null);
  assert.equal(currentToken(), null);
  assert.equal(hasToken(), false);
  assert.equal(participantToken(), null);
  assert.equal("Authorization" in authHeaders(), false);
  assert.equal(restoreToken(), false);

  const originalFetch = globalThis.fetch;
  let headers;
  globalThis.fetch = async (_url, options) => {
    headers = options.headers;
    return { ok: true, text: async () => "{}" };
  };
  try {
    await listContests();
    assert.equal("Authorization" in headers, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed token removal cannot resurrect a signed-out token", () => {
  setToken("stuck", 3600);
  localStorage.removeItem = () => {
    throw Error("blocked removal");
  };
  logout();
  assert.equal(localStorage.getItem(TOKEN_KEY), "stuck");
  assert.equal(currentToken(), null);
  assert.equal(restoreToken(), false);
  assert.equal(hasToken(), false);
  assert.equal("Authorization" in authHeaders(), false);
  setToken(null); // Clearing test state is not a new login.
  assert.equal(currentToken(), null);
  setToken("fresh");
  assert.equal(authHeaders().Authorization, "Bearer fresh");
});

test("storage read failures return no token without throwing", () => {
  localStorage.setItem(TOKEN_KEY, "unreadable");
  localStorage.getItem = () => {
    throw Error("blocked read");
  };
  assert.equal(restoreToken(), false);
  assert.equal(currentToken(), null);
  assert.equal(participantToken(), null);
  logout();
  assert.equal(currentToken(), null);
  localStorage.getItem = function (key) {
    return this[key] ?? null;
  };
  assert.equal(restoreToken(), false);
  assert.equal(currentToken(), null);
});

test("a fresh module restores a persisted token on cold load", async () => {
  localStorage.setItem(TOKEN_KEY, "cold-token");
  window.location = { protocol: "tauri:", hostname: "localhost", port: "" };
  const cold = await import(`./proctor-api.ts?cold=${Date.now()}`);
  assert.equal(cold.restoreToken(), true);
  assert.equal(cold.currentToken(), "cold-token");
});

function homeSignOutHandler(context, name = "signOut") {
  const source = readFileSync(new URL("../app/home/page.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile(
    "page.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const imported = ast.statements.some(
    (node) =>
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier.text === "@/lib/proctor-api" &&
      node.importClause?.namedBindings?.elements?.some((element) => element.name.text === "logout")
  );
  assert.ok(imported, "Home must import the canonical logout");
  const home = ast.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "HomePage"
  );
  const handler = home?.body?.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === name
  );
  assert.ok(handler, "Home must wire the real sign-out handler");
  assert.ok(source.includes("onSignOut={handleSignOut}"));
  const js = ts.transpileModule(handler.getText(ast), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const bindings = {
    setConfirmDiscardOpen() {},
    clearQueryCache() {},
    hasNativeBridge: () => false,
    withTelemetryTimeout: (promise) => promise,
    setResumeStatus() {},
    setActiveNav() {},
    recoveryEpochRef: { current: 0 },
    signOutInFlightRef: { current: false },
    isBufferKey,
    hasOwnUnsentWork,
    beginSignOut,
    authGeneration,
    discardRecordedSessions,
    currentParticipantUid: () => null,
    window: {},
    flushNativeEvents: async () => {},
    ...context,
  };
  // The shared exit cleanup, against this fixture's cache and store.
  bindings.endParticipantSession = (kind, clearCache) =>
    endParticipantSession(kind, clearCache, bindings.localStorage);
  return new Function(...Object.keys(bindings), `${js}; return ${name};`)(
    ...Object.values(bindings)
  );
}

test("home sign-out asks first when the only local work is code kept aside", () => {
  setToken("draft-owner");
  const key = "ams_contest_answer_kept:session:question";
  localStorage.setItem(key, "code a newer server copy replaced");
  localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, '{"id":"session","contest_id":"c"}');
  let confirmed = false;
  const handler = homeSignOutHandler(
    {
      localStorage,
      setConfirmDiscardOpen: (value) => {
        confirmed = value;
      },
      signOut: () => {
        throw new Error("signed out without asking");
      },
    },
    "handleSignOut"
  );
  handler();
  assert.equal(confirmed, true);
  assert.equal(localStorage.getItem(key), "code a newer server copy replaced");
  localStorage.removeItem(key);
});

test("home sign-out preserves draft confirmation before credential teardown", () => {
  setToken("draft-owner");
  const key = bufferKey("session", "question");
  localStorage.setItem(key, "sole draft");
  localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, '{"id":"session","contest_id":"c"}');
  let confirmed = false;
  let signedOut = false;
  const handler = homeSignOutHandler(
    {
      localStorage,
      setConfirmDiscardOpen: (value) => {
        confirmed = value;
      },
      signOut: () => {
        signedOut = true;
      },
    },
    "handleSignOut"
  );
  handler();
  assert.equal(confirmed, true);
  assert.equal(signedOut, false);
  assert.equal(currentToken(), "draft-owner");
  assert.equal(localStorage.getItem(key), "sole draft");
});

test("confirmed sign-out preserves device keys and clears query caches", async () => {
  setToken("device-owner");
  localStorage.setItem(STORAGE_KEYS.DEVICE_ID, "stable-device");
  localStorage.setItem(STORAGE_KEYS.THEME, "dark");
  let cacheCleared = false;
  await homeSignOutHandler({
    localStorage,
    logout,
    clearQueryCache: () => {
      cacheCleared = true;
    },
    setSigningOut() {},
    setTimeout: (callback) => callback(),
    router: { push() {} },
  })();
  assert.equal(cacheCleared, true);
  assert.equal(currentToken(), null);
  assert.equal(localStorage.getItem(STORAGE_KEYS.DEVICE_ID), "stable-device");
  assert.equal(localStorage.getItem(STORAGE_KEYS.THEME), "dark");
});

test("home sign-out invokes shared logout before bulk cleanup and still navigates when removal fails", async () => {
  const calls = [];
  const router = { push: (path) => calls.push(`push:${path}`) };
  const setTimeout = (callback, delay) => {
    assert.equal(delay, 600);
    callback();
  };
  setToken("home-token", 3600);
  localStorage.setItem("ams_draft", "draft");
  localStorage.setItem("unrelated", "keep");
  const removeItem = localStorage.removeItem;
  localStorage.removeItem = function (key) {
    calls.push(`remove:${key}`);
    if (key === "ams_draft") throw Error("blocked draft removal");
    return removeItem.call(this, key);
  };
  const handlerFn = homeSignOutHandler({
    setSigningOut: (value) => calls.push(`signingOut:${value}`),
    logout: () => {
      calls.push("logout");
      logout();
    },
    localStorage,
    setTimeout,
    router,
  });
  await handlerFn();
  assert.deepEqual(calls.slice(0, 2), ["signingOut:true", "logout"]);
  assert.ok(calls.indexOf("remove:ams_draft") > calls.indexOf("logout"));
  assert.equal(calls.at(-1), "push:/");
  assert.equal(currentToken(), null);
  assert.equal(hasToken(), false);
  assert.equal("Authorization" in authHeaders(), false);
  assert.equal(restoreToken(), false);
  assert.equal(localStorage.getItem(TOKEN_KEY), null);
  assert.equal(localStorage.getItem(EXPIRY_KEY), null);
  assert.equal(localStorage.getItem("ams_draft"), "draft");
  assert.equal(localStorage.getItem("unrelated"), "keep");
});

test("home sign-out swallows inaccessible storage and cannot restore an old token later", async () => {
  const store = localStorage;
  setToken("still-persisted", 3600);
  const calls = [];
  const handler = homeSignOutHandler({
    setSigningOut: (value) => calls.push(`signingOut:${value}`),
    logout: () => {
      calls.push("logout");
      logout();
    },
    setTimeout: (callback, delay) => {
      assert.equal(delay, 600);
      callback();
    },
    router: { push: (path) => calls.push(`push:${path}`) },
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw Error("storage denied");
    },
  });
  try {
    await assert.doesNotReject(() => handler());
    assert.deepEqual(calls, ["signingOut:true", "logout", "push:/"]);
    assert.equal(currentToken(), null);
    assert.equal(hasToken(), false);
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: store,
    });
  }
  assert.equal(store.getItem(TOKEN_KEY), "still-persisted");
  assert.equal(restoreToken(), false);
  assert.equal(currentToken(), null);
  assert.equal("Authorization" in authHeaders(), false);
});

test("home sign-out navigates when storage enumeration throws", async () => {
  setToken("enumeration-token");
  const calls = [];
  const blocked = new Proxy(localStorage, {
    ownKeys() {
      throw Error("enumeration denied");
    },
  });
  const handler = homeSignOutHandler({
    setSigningOut: () => calls.push("signingOut"),
    logout: () => {
      calls.push("logout");
      logout();
    },
    localStorage: blocked,
    setTimeout: (callback) => callback(),
    router: { push: (path) => calls.push(`push:${path}`) },
  });
  await assert.doesNotReject(() => handler());
  assert.deepEqual(calls, ["signingOut", "logout", "push:/"]);
  assert.equal(currentToken(), null);
});

test("X-Device-Id is always present and stable", () => {
  const first = authHeaders();
  const second = authHeaders();
  assert.ok(first["X-Device-Id"].length > 0);
  assert.equal(first["X-Device-Id"], second["X-Device-Id"]);
});

test("extra headers merge, and win", () => {
  setToken("tok");
  const headers = authHeaders({ "X-Custom": "val", "X-Device-Id": "override" });
  assert.equal(headers["Authorization"], "Bearer tok");
  assert.equal(headers["X-Custom"], "val");
  assert.equal(headers["X-Device-Id"], "override");
});

test("nothing is emitted, and nothing throws, during SSR", () => {
  delete globalThis.window;
  assert.equal(participantToken(), null);
  const headers = authHeaders();
  assert.equal(Object.prototype.hasOwnProperty.call(headers, "Authorization"), false);
  assert.equal(headers["X-Device-Id"], undefined);
});

test("native sign-out awaits revocation before deleting recovery data or navigating", async () => {
  setToken("native-owner");
  localStorage.setItem("ams_active_session", "recoverable");
  const calls = [];
  let resolve;
  const pending = new Promise((done) => {
    resolve = done;
  });
  const handler = homeSignOutHandler({
    localStorage,
    logout,
    hasNativeBridge: () => true,
    setSigningOut() {},
    // What the native spool holds is sent before the uploader is disarmed.
    flushNativeEvents: async () => void calls.push("flush"),
    invoke: (command, args) => {
      assert.equal(command, "configure_event_stream");
      assert.deepEqual(args, { apiUrl: "", sessionId: null, token: null });
      calls.push("revoke");
      return pending;
    },
    setTimeout: (callback) => callback(),
    router: { push: () => calls.push("navigate") },
  });
  const signedOut = handler();
  assert.equal(currentToken(), null);
  await new Promise((done) => setImmediate(done));
  assert.equal(localStorage.getItem("ams_active_session"), "recoverable");
  assert.deepEqual(calls, ["flush", "revoke"]);
  resolve();
  await signedOut;
  assert.equal(localStorage.getItem("ams_active_session"), null);
  assert.deepEqual(calls, ["flush", "revoke", "navigate"]);
});

test("native sign-out failure retains recovery data and reports a retry instead of success", async () => {
  setToken("native-owner");
  localStorage.setItem("ams_active_session", "recoverable");
  const calls = [];
  await homeSignOutHandler({
    localStorage,
    logout,
    hasNativeBridge: () => true,
    setSigningOut: (value) => calls.push(value),
    invoke: async () => {
      throw Error("native unavailable");
    },
    setResumeStatus: (message) => calls.push(message),
    setTimeout: () => assert.fail("must not schedule navigation"),
    router: { push: () => assert.fail("must not navigate") },
  })();
  assert.equal(currentToken(), null);
  assert.equal(localStorage.getItem("ams_active_session"), "recoverable");
  assert.deepEqual(calls.slice(0, 2), [true, false]);
  assert.match(calls[2], /Native uploads may still be active/);
});

function contestExitHandlers(context) {
  const source = readFileSync(
    new URL("../app/session/contest/client.tsx", import.meta.url),
    "utf8"
  );
  const ast = ts.createSourceFile(
    "client.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const handlers = [];
  function visit(node) {
    if (
      ts.isFunctionDeclaration(node) &&
      ["withTimeout", "runExitTeardown", "redirectAfterRelease", "leaveMovedSession"].includes(
        node.name?.text
      )
    )
      handlers.push(node);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.equal(handlers.length, 4);
  const js = ts.transpileModule(handlers.map((handler) => handler.getText(ast)).join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(
    ...Object.keys(context),
    `${js}; return {runExitTeardown, redirectAfterRelease, leaveMovedSession};`
  )(...Object.values(context));
}

function contestExitFixture(fail = "", browser = false, hang = "") {
  const calls = [];
  let error = null;
  const context = {
    localStorage,
    logout,
    endParticipantSession,
    forgetCases() {},
    clearQueryCache() {},
    setTimeout: (callback, delay) => setTimeout(callback, hang ? 1 : delay),
    clearTimeout,
    ACTIVE_SESSION_KEY: "ams_active_session",
    MOVED_SESSION_HOME: "/home?handoff=complete",
    sessionId: "session-1",
    readStoredSession: () => {
      try {
        return JSON.parse(localStorage.getItem("ams_active_session"));
      } catch {
        return null;
      }
    },
    STORAGE_KEYS,
    finishedContestKey,
    currentParticipantUid: () => "participant-1",
    redirectInFlightRef: { current: false },
    leavingWorkspaceRef: { current: false },
    setLeaveConfirm() {},
    exitInFlightRef: { current: false },
    redirectSaveRef: {
      current: () => {
        calls.push("save");
        if (fail === "storage") throw Error("blocked");
      },
    },
    // The exit identity frame. Pushed to `calls` so the ordering assertion
    // below can prove it is taken before the camera is released -- after
    // that there is no stream left to photograph.
    exitPhotoRef: {
      current: async () => {
        calls.push("identity-photo");
      },
    },
    cameraClosedRef: { current: false },
    cameraStreamRef: { current: {} },
    cameraSession: { release: () => calls.push("camera") },
    setCameraStream() {},
    setPendingRedirect() {},
    setLoadError: (message) => {
      error = message;
    },
    setRestoreStatus() {},
    sittingOverRef: { current: false },
    focusLeaveRef: { current: null },
    staffEvents: { close() {}, seen() {}, clear() {}, good() {}, bad() {} },
    setViolationSession() {},
    setNativeStreamSession() {},
    endNativeWatchers,
    flushNativeEvents,
    router: { replace: (path) => calls.push(`redirect:${path}`) },
    window: browser
      ? {}
      : {
          __TAURI__: {
            window: {
              getCurrentWindow: () =>
                Object.fromEntries(
                  ["setFullscreen", "setAlwaysOnTop", "setDecorations"].map((method) => [
                    method,
                    async () => {
                      calls.push(method);
                      if (hang === method) return new Promise(() => {});
                      if (fail === method) throw Error("window failed");
                    },
                  ])
                ),
            },
            core: {
              invoke: async (command, args) => {
                calls.push(command);
                if (hang === command) return new Promise(() => {});
                if (command === fail) throw Error("native failed");
                if (command === "configure_event_stream")
                  // C-02: the binding goes too; nothing at Home is the sitting's.
                  assert.deepEqual(args, { apiUrl: "", sessionId: null, token: null });
                if (command === "get_platform") return { os: "linux" };
                if (command === "get_lockdown_restore_status")
                  return { pending: fail === "pending", items: [] };
              },
            },
          },
        },
  };
  context.releaseDeviceControls = createDeviceRelease(() => context.window.__TAURI__, 5);
  context.releaseRestoreStatus = releaseRestoreStatus;
  return { ...contestExitHandlers(context), calls, context, error: () => error };
}

test("a moved session saves drafts and releases the old device before navigation", async () => {
  localStorage.setItem("ams_active_session", JSON.stringify({ id: "session-1" }));
  const fixture = contestExitFixture();
  await fixture.leaveMovedSession("session-1");
  assert.equal(localStorage.getItem("ams_active_session"), null);
  assert.equal(fixture.calls[0], "save");
  assert.ok(fixture.calls.includes("unlock_desktop"));
  assert.ok(fixture.calls.includes("configure_event_stream"));
  assert.ok(!fixture.calls.includes("identity-photo"));
  assert.equal(fixture.calls.at(-1), "redirect:/home?handoff=complete");
});

test("exit releases native controls while the captured identity photo is still uploading", async () => {
  const fixture = contestExitFixture();
  let finishUpload;
  fixture.context.exitPhotoRef.current = () => {
    fixture.calls.push("identity-photo");
    return new Promise((resolve) => {
      finishUpload = resolve;
    });
  };
  const exiting = fixture.runExitTeardown(true);
  await new Promise((resolve) => setImmediate(resolve));
  const releasedBeforeUpload = fixture.calls.includes("get_lockdown_restore_status");
  finishUpload();
  await exiting;
  assert.equal(releasedBeforeUpload, true);
  assert.ok(fixture.calls.indexOf("identity-photo") < fixture.calls.indexOf("camera"));
});

test("login redirect captures authenticated evidence before logout without awaiting delivery", async () => {
  setToken("exit-photo-token", 3600);
  const fixture = contestExitFixture();
  const originalFetch = globalThis.fetch;
  let uploadHeaders;
  let finishUpload;
  let uploadStarted;
  const started = new Promise((resolve) => {
    uploadStarted = resolve;
  });
  const pending = new Promise((resolve) => {
    finishUpload = resolve;
  });
  globalThis.fetch = async (_url, options) => {
    uploadHeaders = options.headers;
    uploadStarted();
    await pending;
    return { ok: true, text: async () => "{}" };
  };
  fixture.context.exitPhotoRef.current = () =>
    uploadIdentityPhoto("session", "exit", "photo", 1).then(() => {});
  try {
    const exiting = fixture.redirectAfterRelease("/login");
    await started;
    assert.equal(uploadHeaders.Authorization, "Bearer exit-photo-token");
    assert.equal(currentToken(), null);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(fixture.calls.includes("get_lockdown_restore_status"));
    // Local recovery must not wait for optional evidence delivery.
    await exiting;
    assert.ok(fixture.calls.includes("redirect:/login"));
    finishUpload();
    await exiting;
    assert.equal(currentToken(), null);
    assert.equal(fixture.calls.at(-1), "redirect:/login");
  } finally {
    finishUpload?.();
    globalThis.fetch = originalFetch;
  }
});

test("failed device release still discards login credentials after the photo attempt", async () => {
  setToken("exit-photo-token", 3600);
  const fixture = contestExitFixture("unlock_desktop");
  await fixture.redirectAfterRelease("/login");
  assert.equal(currentToken(), null);
  assert.ok(!fixture.calls.includes("redirect:/login"));
  assert.match(fixture.error(), /cleanup could not be confirmed/);
});

test("a server-expired token cannot make the exit photo appear delivered", async () => {
  setToken("rejected-token", 3600);
  const fixture = contestExitFixture();
  const originalFetch = globalThis.fetch;
  let delivered;
  let authorization;
  globalThis.fetch = async (_url, options) => {
    authorization = options.headers.Authorization;
    return { ok: false, status: 401, text: async () => '{"detail":"expired"}' };
  };
  fixture.context.exitPhotoRef.current = async () => {
    delivered = await uploadIdentityPhoto("session", "exit", "photo", 1);
  };
  try {
    await fixture.redirectAfterRelease("/login");
    assert.equal(authorization, "Bearer rejected-token");
    assert.equal(delivered, false);
    assert.equal(currentToken(), null);
    assert.equal(fixture.calls.at(-1), "redirect:/login");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("auth redirect releases all native controls before navigation and retains recovery", async () => {
  setToken("expired-but-cached");
  localStorage.setItem("ams_active_session", "recoverable");
  localStorage.setItem(bufferKey("session", "question"), "draft");
  const fixture = contestExitFixture();
  await fixture.redirectAfterRelease("/login");
  assert.deepEqual(fixture.calls, [
    "save",
    // Before "camera": the exit frame has to be taken while there is still
    // a stream to take it from.
    "identity-photo",
    // Watchers fall silent before the window leaves full screen.
    "end_proctoring_watchers",
    "camera",
    "get_platform",
    "setFullscreen",
    "setAlwaysOnTop",
    "setDecorations",
    "unlock_desktop",
    "disable_keyboard_intercept",
    "disable_network_lockdown",
    "get_lockdown_restore_status",
    // Then what is spooled is sent, and only then is the uploader disarmed.
    "flush_event_stream",
    "configure_event_stream",
    "redirect:/login",
  ]);
  assert.equal(localStorage.getItem("ams_active_session"), "recoverable");
  assert.equal(localStorage.getItem(bufferKey("session", "question")), "draft");
  assert.equal(localStorage.getItem(STORAGE_KEYS.LAST_SESSION), null);
  assert.equal(fixture.context.cameraClosedRef.current, true);
  assert.equal(currentToken(), null);
});

test("every cleanup failure still tries native unlock and exposes retry without redirect", async () => {
  for (const failure of [
    "configure_event_stream",
    "setFullscreen",
    "setAlwaysOnTop",
    "setDecorations",
    "unlock_desktop",
    "get_lockdown_restore_status",
    "pending",
  ]) {
    const fixture = contestExitFixture(failure);
    await fixture.redirectAfterRelease("/login");
    assert.ok(fixture.calls.includes("unlock_desktop"), failure);
    assert.ok(!fixture.calls.includes("redirect:/login"), failure);
    assert.match(fixture.error(), /cleanup could not be confirmed/);
    assert.equal(fixture.context.redirectInFlightRef.current, false);
  }
});

test("browser redirects and blocked draft storage still release before navigating", async () => {
  for (const fixture of [contestExitFixture("", true), contestExitFixture("storage")]) {
    await fixture.redirectAfterRelease("/home");
    assert.ok(fixture.calls.includes("camera"));
    assert.equal(fixture.calls.at(-1), "redirect:/home");
  }
});

test("concurrent auth redirects run teardown once", async () => {
  const fixture = contestExitFixture();
  await Promise.all([
    fixture.redirectAfterRelease("/login"),
    fixture.redirectAfterRelease("/login"),
  ]);
  assert.equal(fixture.calls.filter((call) => call === "unlock_desktop").length, 1);
  assert.equal(fixture.calls.filter((call) => call === "redirect:/login").length, 1);
});

test("stalled native cleanup times out, attempts unlock and offers retry", async () => {
  for (const hang of [
    "configure_event_stream",
    "setFullscreen",
    "setAlwaysOnTop",
    "setDecorations",
    "unlock_desktop",
    "get_lockdown_restore_status",
  ]) {
    const fixture = contestExitFixture("", false, hang);
    await fixture.redirectAfterRelease("/login");
    assert.ok(fixture.calls.includes("unlock_desktop"), hang);
    assert.ok(!fixture.calls.includes("redirect:/login"), hang);
    assert.match(fixture.error(), /cleanup could not be confirmed/);
  }
});

test("heartbeat 401 uses the actual release handler before redirect", async () => {
  const source = readFileSync(
    new URL("../app/session/contest/client.tsx", import.meta.url),
    "utf8"
  );
  const ast = ts.createSourceFile(
    "client.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let effect;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "useEffect" &&
      node.arguments[0]?.getText(ast).includes("await heartbeat(sessionId)")
    )
      effect = node.arguments[0];
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(effect);
  const js = ts.transpileModule(`const effect = ${effect.getText(ast)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const fixture = contestExitFixture();
  class ProctorApiError extends Error {
    status = 401;
  }
  let released;
  const bindings = {
    sessionId: "active",
    heartbeatOver: false,
    browserOnline: true,
    ProctorApiError,
    heartbeat: async () => {
      throw new ProctorApiError();
    },
    redirectAfterRelease: (destination) => {
      released = fixture.redirectAfterRelease(destination);
      return released;
    },
    repeatInSlot: () => () => {},
    lastReplyRef: { current: null },
    // The effect publishes its beat function here so the offline dialog can
    // ask for one immediately. Bound as a plain box: this test is about the
    // 401 path, not about who else can trigger a heartbeat.
    retryBeatRef: { current: () => {} },
    authRefusedRef: { current: () => {} },
    // A first 401 already seen long ago, so this one confirms the sign-out
    // (see auth-loss.ts); the provisional first one is covered there.
    unauthorizedAtRef: { current: -AUTH_RECHECK_MS },
    onUnauthorized,
    AUTH_RECHECK_MS,
    // Announcements share this heartbeat. Inert here: the heartbeat throws
    // before any of it runs, and this test is about the 401 path.
    seenRevisionRef: { current: 0 },
    announcementFetchInFlightRef: { current: false },
    shouldFetch: () => false,
    listAnnouncements: async () => [],
    readAnnouncements: () => [],
    setAnnouncements() {},
  };
  const cleanup = new Function(...Object.keys(bindings), `${js}; return effect();`)(
    ...Object.values(bindings)
  );
  await Promise.resolve();
  await released;
  cleanup();
  assert.equal(fixture.calls.at(-1), "redirect:/login");
  assert.ok(fixture.calls.indexOf("unlock_desktop") < fixture.calls.indexOf("redirect:/login"));
});

test("intentional leave restores controls while finish is pending and repeated clicks share teardown", async () => {
  const fixture = contestExitFixture();
  fixture.context.exitInFlightRef.current = true;
  await fixture.redirectAfterRelease("/home");
  assert.deepEqual(fixture.calls, []);
  await Promise.all([
    fixture.redirectAfterRelease("/home", true),
    fixture.redirectAfterRelease("/home", true),
  ]);
  assert.equal(fixture.context.leavingWorkspaceRef.current, true);
  assert.equal(fixture.calls.filter((call) => call === "unlock_desktop").length, 1);
  assert.equal(fixture.calls.at(-1), "redirect:/home");
});

test("a hanging exit evidence upload cannot delay camera or native release", async () => {
  const fixture = contestExitFixture();
  fixture.context.exitPhotoRef.current = () => new Promise(() => {});
  await fixture.redirectAfterRelease("/home");
  assert.ok(fixture.calls.includes("camera"));
  assert.ok(fixture.calls.includes("unlock_desktop"));
  assert.equal(fixture.calls.at(-1), "redirect:/home");
});

test("confirmed finish only removes the matching serialized recovery record", async () => {
  localStorage.setItem(
    "ams_active_session",
    JSON.stringify({ id: "session-1", contest_id: "contest" })
  );
  const fixture = contestExitFixture();
  await fixture.runExitTeardown(false);
  assert.equal(localStorage.getItem("ams_active_session"), null);
  assert.equal(JSON.parse(localStorage.getItem(STORAGE_KEYS.LAST_SESSION)).id, "session-1");
  const key = finishedContestKey("participant-1", "contest");
  assert.equal(JSON.parse(localStorage.getItem(key)).id, "session-1");
  assert.equal(localStorage.getItem(finishedContestKey("participant-2", "contest")), null);
  assert.equal(localStorage.getItem(finishedContestKey("participant-1", "other")), null);
  localStorage.setItem(
    "ams_active_session",
    JSON.stringify({ id: "newer-session", contest_id: "contest" })
  );
  await fixture.runExitTeardown(false);
  assert.equal(JSON.parse(localStorage.getItem("ams_active_session")).id, "newer-session");
  assert.equal(JSON.parse(localStorage.getItem(key)).id, "session-1");
});

test("failed release while finish is pending remains retryable without restarting finish", async () => {
  const fixture = contestExitFixture("configure_event_stream");
  fixture.context.exitInFlightRef.current = true;
  await fixture.redirectAfterRelease("/home", true);
  assert.match(fixture.error(), /cleanup could not be confirmed/);
  const attemptsBefore = fixture.calls.filter((call) => call === "configure_event_stream").length;
  await fixture.redirectAfterRelease("/home");
  assert.equal(
    fixture.calls.filter((call) => call === "configure_event_stream").length,
    attemptsBefore + 1
  );
  assert.equal(fixture.context.exitInFlightRef.current, true);
});

test("v5 rejects pre-upgrade tokens, preserves drafts and does not contact the API", () => {
  localStorage.setItem("ams_participant_token", "pre-v5-secret");
  localStorage.setItem("ams_candidate_token", "older-secret");
  localStorage.setItem("ams_display_name", "previous candidate");
  localStorage.setItem("ams_active_session", "previous session");
  localStorage.setItem("ams_contest_answer_buffer:session:p1", "unsent work");
  localStorage.setItem("ams_device_id", "same-device");
  assert.equal(participantToken(), null);
  assert.equal(authHeaders().Authorization, undefined);
  assert.equal(localStorage.getItem("ams_participant_token"), null);
  assert.equal(localStorage.getItem("ams_display_name"), null);
  assert.equal(localStorage.getItem("ams_active_session"), null);
  assert.equal(localStorage.getItem("ams_contest_answer_buffer:session:p1"), "unsent work");
  assert.equal(localStorage.getItem("ams_device_id"), "same-device");
});

test("v5 ignores legacy credentials even when storage refuses their removal", () => {
  localStorage.setItem("ams_participant_token", "stuck-old-token");
  localStorage.removeItem = () => {
    throw new Error("blocked");
  };
  assert.equal(participantToken(), null);
  setToken("fresh-v5-login");
  assert.equal(participantToken(), "fresh-v5-login");
});

test("3,000 upgrade checks never send cached authorization or automatically log in", () => {
  const previousFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = () => {
    requests++;
    throw new Error("upgrade must stay local");
  };
  try {
    for (let i = 0; i < 3000; i++) {
      localStorage.setItem("ams_participant_token", `old-${i}`);
      assert.equal(participantToken(), null);
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

// Solo-round follow-up item 3: on a shared machine, B's sign-out from Home is
// not held up by A's drafts, and asks first when the work is B's.
test("home sign-out warns about the signing-out participant's own drafts only", () => {
  const owner = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  localStorage.setItem(bufferKey("session-of-A", "P1"), "work of A");
  localStorage.setItem("ams_contest_answer_kept:session-of-A:P1", "kept of A");
  localStorage.setItem(STORAGE_KEYS.ACTIVE_SESSION, '{"id":"session-of-B","contest_id":"c"}');
  let asked = false;
  let signedOut = false;
  const handler = homeSignOutHandler(
    {
      localStorage,
      currentParticipantUid: () => owner,
      setConfirmDiscardOpen: (value) => {
        asked = value;
      },
      signOut: () => {
        signedOut = true;
      },
    },
    "handleSignOut"
  );
  handler();
  assert.equal(asked, false, "B was asked about A's drafts");
  assert.equal(signedOut, true);
  localStorage.setItem(bufferKey("session-of-B", "P1"), "work of B");
  signedOut = false;
  handler();
  assert.equal(asked, true);
  assert.equal(signedOut, false);
  for (const key of Object.keys(localStorage)) localStorage.removeItem(key);
});

// Review of #541, should-fix 2 (mutant R12): Home's confirmed sign-out drops
// the token before its cleanup, so it names who is leaving first; drafts of
// an earlier sitting recorded as theirs then go with it.
test("Home's confirmed sign-out removes an earlier sitting recorded as the participant's", async () => {
  const owner = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  setToken(`${Buffer.from(JSON.stringify({ sub: owner })).toString("base64url")}.sig`, 3600);
  markSessionOwner("earlier");
  markSessionOwner("someone-else", null);
  localStorage.setItem(bufferKey("earlier", "P1"), "earlier work");
  localStorage.setItem(bufferKey("unrecorded", "P1"), "whose?");
  await homeSignOutHandler({
    localStorage,
    logout,
    currentParticipantUid: () => owner,
    setSigningOut() {},
    setTimeout: (callback) => callback(),
    router: { push() {} },
  })();
  assert.equal(currentToken(), null);
  assert.equal(
    localStorage.getItem(bufferKey("earlier", "P1")),
    null,
    "the earlier sitting stayed"
  );
  assert.equal(localStorage.getItem("ams_session_owner:earlier"), null);
  assert.equal(localStorage.getItem(bufferKey("unrecorded", "P1")), "whose?");
  for (const key of Object.keys(localStorage)) localStorage.removeItem(key);
});
