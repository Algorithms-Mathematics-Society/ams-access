import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as answerBuffer from "./session/contest/answer-buffer.ts";
import { endParticipantSession } from "../lib/participant-exit.ts";
import * as launchSession from "../lib/launch-session.ts";
import * as authExpired from "../lib/auth-expired-message.ts";
const source = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((r, j) => {
    resolve = r;
    reject = j;
  });
  return { promise, resolve, reject };
};
class ProctorApiError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
function harness(token = true, record = null) {
  const version = deferred(),
    contests = deferred(),
    session = deferred(),
    sessionAsks = [],
    states = [],
    routes = [],
    prefetched = [],
    seeded = [],
    waits = [],
    delays = [],
    cleanup = [],
    timers = [];
  let index = 0,
    effect,
    calls = 0;
  // Like Storage: items are the own enumerable keys, methods are not.
  const store = Object.defineProperties(
    {
      ams_display_name: "Ada Lovelace",
      ams_participant_token: "token",
      ams_active_contest: "contest-A",
      ams_device_id: "device",
      ams_theme: "dark",
      "ams_contest_answer_buffer:session-A:p1": "draft",
      // Kept with the buffer: the records that decide its restore, and code
      // kept aside when a newer server copy was opened.
      "ams_contest_answer_records:session-A:p1": "{}",
      "ams_contest_answer_kept:session-A:p1": "earlier draft",
    },
    {
      getItem: { value: (key) => store[key] ?? null },
      removeItem: { value: (key) => delete store[key] },
    }
  );
  if (record) store.ams_active_session = JSON.stringify(record);
  const jsx = (type, props) => ({ type, props });
  const context = {
    exports: {},
    localStorage: store,
    // The screen's own clock: a test can move it.
    Date: class extends Date {
      static now = () => api.now;
    },
    setTimeout: (fn, ms) => (delays.push(ms), timers.push(fn)),
    clearTimeout: () => {},
    process: { env: { NEXT_PUBLIC_APP_VERSION: "4.1.0" } },
    window: {},
    require(name) {
      if (name.endsWith("native-events"))
        return { flushNativeEvents: async () => void cleanup.push("flush") };
      if (name === "react")
        return {
          Suspense: "Suspense",
          lazy: () => "UpdateRequiredDialog",
          useState: (initial) => {
            const i = index++;
            if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
            return [
              states[i],
              (value) => {
                states[i] = value;
              },
            ];
          },
          useEffect: (fn) => {
            effect = fn;
          },
        };
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "next/navigation")
        return {
          useRouter: () => ({
            replace: (path) => routes.push(path),
            push: (path) => routes.push(path),
            prefetch: (path) => prefetched.push(path),
          }),
        };
      if (name.endsWith("client-update"))
        return {
          fetchClientVersion: () => version.promise,
          minorUpgradeAvailable: (_, latest) => latest !== "4.1.0",
          belowMinimum: (_, minimum) => minimum === "4.2.0",
        };
      if (name.endsWith("participant-exit"))
        return {
          // The real shared cleanup, against this harness's store.
          endParticipantSession: (kind, clearCache) => {
            cleanup.push("logout");
            endParticipantSession(kind, clearCache, store);
          },
        };
      if (name.endsWith("proctor-api"))
        return {
          currentToken: () => token,
          listContests: (ms) => {
            calls++;
            waits.push(ms);
            return contests.promise;
          },
          getSession: (id, ms) => {
            sessionAsks.push(id);
            waits.push(ms);
            return session.promise;
          },
          // The real shared cleanup, against this harness's store.
          endParticipantSession: (kind, clearCache) => {
            cleanup.push("logout");
            endParticipantSession(kind, clearCache, store);
          },
          ProctorApiError,
          noteListServerTime: (items) => {
            const timed = Boolean(items[0]?.server_time);
            if (timed) cleanup.push("clock");
            return timed;
          },
        };
      if (name.endsWith("api-client"))
        return {
          clearQueryCache: () => cleanup.push("cache"),
          seedQuery: (key, data, at) => seeded.push([key, data, at]),
          invoke: (command, args) => {
            cleanup.push([command, args.sessionId]);
            return Promise.resolve();
          },
        };
      if (name.endsWith("storage-keys"))
        return {
          STORAGE_KEYS: {
            DISPLAY_NAME: "ams_display_name",
            DEVICE_ID: "ams_device_id",
            THEME: "ams_theme",
            ACTIVE_SESSION: "ams_active_session",
          },
        };
      if (name.endsWith("launch-session"))
        return {
          ...launchSession,
          // The real reader, against this harness's store.
          recordedSession: () => launchSession.recordedSession(store),
        };
      if (name.endsWith("draft-keys")) return answerBuffer;
      if (name.endsWith("auth-expired-message")) return authExpired;
      if (name.endsWith("invited-contests"))
        return { INVITED_CONTESTS_KEY: "contests:invited", toInvitedContest: (c) => c.uid };
      if (name.endsWith("api-base")) return { resolveApiBase: () => "fixture" };
      return new Proxy({}, { get: (_, key) => (key === "default" ? name : key) });
    },
  };
  vm.runInNewContext(code, context);
  const api = {
    now: 1_000_000,
    waits,
    delays,
    version,
    contests,
    session,
    sessionAsks,
    routes,
    prefetched,
    seeded,
    introOver: () => api.render().props.onFinished(),
    calls: () => calls,
    store,
    cleanup,
    timers,
    mount: () => effect(),
    render: () => {
      index = 0;
      return context.exports.default();
    },
  };
  return api;
}
function find(node, label) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, label);
      if (hit) return hit;
    }
    return null;
  }
  if (node.props?.label === label) return node;
  return find(node.props?.children, label);
}
function status(tree, label) {
  assert.equal(tree.type, "StartupAnimation");
  assert.equal(tree.props.children.props.role, "status");
  assert.equal(tree.props.children.props.children.type, "RouteLoadingShell");
  assert.equal(tree.props.children.props.children.props.label, label);
}
test("startup has visible status while version and token gates wait, then while routing", async () => {
  const h = harness();
  status(h.render(), "Checking your access…");
  h.mount();
  assert.equal(h.calls(), 1, "both questions leave together");
  h.version.resolve({ latest: "4.1.0" });
  await flush();
  status(h.render(), "Checking your access…");
  assert.equal(h.calls(), 1);
  h.contests.resolve([]);
  await flush();
  // A valid token asks whose it is before opening anyone's workspace.
  assert.match(JSON.stringify(h.render()), /Continue as Ada Lovelace\?/);
  assert.deepEqual(h.routes, []);
  find(h.render(), "Continue").props.onClick();
  status(h.render(), "Opening your workspace…");
  assert.deepEqual(h.routes, ["/home"]);
});
test("not you signs the previous candidate out and keeps their drafts and the device", async () => {
  const h = harness();
  h.render();
  h.mount();
  h.version.resolve(null);
  h.contests.resolve([]);
  await flush();
  find(h.render(), "Not you? Sign out").props.onClick();
  assert.equal(h.render().props.children.type, "./WelcomeScreen");
  assert.deepEqual(h.routes, []);
  await flush();
  // What the native spool holds is sent before the uploader is disarmed.
  assert.deepEqual(h.cleanup, ["logout", "cache", "flush", ["configure_event_stream", null]]);
  assert.deepEqual(Object.keys(h.store), [
    "ams_device_id",
    "ams_theme",
    "ams_contest_answer_buffer:session-A:p1",
    "ams_contest_answer_records:session-A:p1",
    "ams_contest_answer_kept:session-A:p1",
  ]);
});
test("required update takes precedence over token and welcome", async () => {
  const h = harness();
  h.render();
  h.mount();
  h.version.resolve({ minimum: "4.2.0", latest: "4.2.0", download_url: "fixture" });
  await flush();
  assert.equal(h.render().type, "Suspense");
  assert.equal(h.render().props.children.type, "UpdateRequiredDialog");
  // Asked, but the answer is not used: nobody is signed in or out.
  h.contests.reject(new ProctorApiError(401));
  await flush();
  assert.deepEqual(h.cleanup, []);
  assert.deepEqual(h.prefetched, []);
  assert.deepEqual(h.routes, []);
});
test("a newer advisory release is a dismissible notice that never blocks", async () => {
  for (const token of [true, false]) {
    const h = harness(token);
    h.render();
    h.mount();
    h.version.resolve({ minimum: "4.0.0", latest: "4.2.0", download_url: "fixture" });
    h.contests.resolve([]);
    await flush();
    const tree = h.render();
    assert.notEqual(tree.type, "Suspense");
    assert.equal(h.calls(), token ? 1 : 0);
    if (!token) {
      h.introOver();
      await flush();
      assert.deepEqual(h.routes, ["/login"]);
      continue;
    }
    const banner = tree.props.children.props.banner;
    assert.equal(banner.type, "Banner");
    assert.equal(banner.props.isDismissable, true);
    assert.match(banner.props.title, /install after your exam/);
  }
});
test("a slow check says so", () => {
  const h = harness();
  h.render();
  h.mount();
  h.timers.forEach((fn) => fn());
  status(h.render(), "Still checking your access. The exam server is slow to answer…");
});
for (const [failure, error] of [
  ["401", new ProctorApiError(401)],
  ["503", new ProctorApiError(503)],
  ["timeout", new ProctorApiError(0)],
]) {
  test(`a ${failure} from the token check ${failure === "401" ? "signs in again" : "still goes home"}`, async () => {
    const h = harness();
    h.render();
    h.mount();
    h.version.resolve(null);
    h.contests.promise.catch(() => {});
    h.contests.reject(error);
    await flush();
    const tree = h.render();
    if (failure === "401") {
      assert.equal(tree.props.children.type, "./WelcomeScreen");
      // A-10: the dead token's owner leaves no records for whoever signs in next.
      assert.deepEqual(h.cleanup, ["logout", "cache"]);
      assert.equal(h.store.ams_display_name, undefined);
      assert.equal(h.store.ams_active_contest, undefined);
      assert.equal(h.store["ams_contest_answer_buffer:session-A:p1"], "draft");
    } else {
      assert.deepEqual(h.cleanup, []);
      find(tree, "Continue").props.onClick();
      assert.deepEqual(h.routes, ["/home"]);
    }
  });
}
test("no token routes to login only after version gate", async () => {
  const h = harness(false);
  status(h.render(), "Checking your access…");
  h.mount();
  assert.deepEqual(h.prefetched, ["/login"]);
  h.version.resolve(null);
  await flush();
  assert.deepEqual(h.routes, [], "the intro is not cut off");
  h.introOver();
  await flush();
  assert.deepEqual(h.routes, ["/login"]);
  assert.equal(h.calls(), 0);
});

const record = (over) => ({
  id: "session-A",
  contest_id: "contest-A",
  updated_at: new Date().toISOString(),
  ...over,
});
const live = (over) => ({
  uid: "session-A",
  status: "active",
  phase: "running",
  ended_at: null,
  ends_at: new Date(Date.now() + 3_600_000).toISOString(),
  ...over,
});
async function relaunch({ stored = record(), answer, error }) {
  const h = harness(true, stored);
  h.render();
  h.mount();
  h.version.resolve(null);
  if (error) {
    h.session.promise.catch(() => {});
    h.session.reject(error);
  } else h.session.resolve(answer);
  h.contests.resolve([]);
  await flush();
  return h;
}
const continues = (h) => {
  status(h.render(), "Opening your workspace…");
  assert.deepEqual(h.routes, ["/home"]);
  // Nothing was signed out or dropped on the way.
  assert.deepEqual(h.cleanup, []);
  assert.equal(h.store["ams_contest_answer_buffer:session-A:p1"], "draft");
  assert.ok(h.store.ams_active_session);
};
const asks = (h) => {
  assert.match(JSON.stringify(h.render()), /Continue as Ada Lovelace\?/);
  assert.deepEqual(h.routes, []);
};

for (const [name, over] of [
  ["running", {}],
  ["checking in", { status: "pending", phase: "verification" }],
])
  test(`a restart while ${name} goes straight on, with one request`, async () => {
    const h = await relaunch({ answer: live(over) });
    continues(h);
    assert.deepEqual(h.sessionAsks, ["session-A"]);
    assert.equal(h.calls(), 0);
  });

for (const [name, error] of [
  ["503", new ProctorApiError(503)],
  ["timeout", new ProctorApiError(0)],
  ["429", new ProctorApiError(429)],
])
  test(`a ${name} mid-contest never puts "Not you?" in front of the candidate`, async () => {
    continues(await relaunch({ error }));
  });

for (const [name, answer] of [
  ["submitted", live({ status: "submitted" })],
  ["terminated", live({ status: "terminated" })],
  ["over", live({ phase: "ended" })],
  ["practice, which never ends", live({ ends_at: null })],
])
  test(`a session that is ${name} asks who is there`, async () => {
    asks(await relaunch({ answer }));
  });

test("a session of another computer or another person asks who is there", async () => {
  for (const code of [403, 404, 409]) asks(await relaunch({ error: new ProctorApiError(code) }));
});

test("an old record asks who is there when the server cannot say", async () => {
  const stored = record({ updated_at: new Date(Date.now() - 3 * 86_400_000).toISOString() });
  asks(await relaunch({ stored, error: new ProctorApiError(0) }));
});

test("a refused token mid-contest signs in again and keeps the drafts and the session", async () => {
  const h = await relaunch({ error: new ProctorApiError(401) });
  assert.equal(h.render().props.children.type, "./WelcomeScreen");
  assert.equal(h.store["ams_contest_answer_buffer:session-A:p1"], "draft");
  assert.ok(h.store.ams_active_session);
});

test("a silent server keeps a signed-out student for 3 s, not longer", async () => {
  const h = harness(false);
  h.render();
  h.mount();
  h.introOver();
  await flush();
  assert.deepEqual(h.routes, []);
  assert.deepEqual(
    h.delays.filter((ms) => ms !== 5_000),
    [3_000]
  );
  h.timers[h.delays.indexOf(3_000)]();
  await flush();
  assert.deepEqual(h.routes, ["/login"]);
});
test("a signed-in student waits for the version answer as long as it takes", async () => {
  const h = harness();
  h.render();
  h.mount();
  h.contests.resolve([]);
  h.introOver();
  await flush();
  // The short wait is for the signed-out: here a build that is too old must not get past.
  assert.ok(!h.delays.includes(3_000), `waits: ${h.delays}`);
  for (const timer of h.timers.splice(0)) timer();
  await flush();
  status(h.render(), "Still checking your access. The exam server is slow to answer…");
  h.version.resolve({ minimum: "4.2.0", latest: "4.2.0", download_url: "fixture" });
  await flush();
  assert.equal(h.render().type, "Suspense");
});
test("a refused token waits for the version answer: a build that is too old is told so first", async () => {
  const h = harness();
  h.render();
  h.mount();
  h.contests.reject(new ProctorApiError(401));
  await flush();
  assert.deepEqual(h.cleanup, []);
  h.version.resolve({ minimum: "4.2.0", latest: "4.2.0", download_url: "fixture" });
  await flush();
  assert.equal(h.render().type, "Suspense");
  assert.deepEqual(h.cleanup, []);
});
const tooOld = { minimum: "4.2.0", latest: "4.2.0", download_url: "fixture" };
const mustUpdate = (h) => {
  assert.equal(h.render().props.children.type, "UpdateRequiredDialog");
  assert.deepEqual(h.routes, []);
  assert.deepEqual(h.cleanup, []);
  assert.ok(h.store.ams_active_session);
};
test("an exam that is running is finished on the build it was begun with", async () => {
  const h = harness(true, record());
  h.render();
  h.mount();
  h.version.resolve(tooOld);
  await flush();
  // Neither the exam nor the dialog before the server has said which.
  status(h.render(), "Checking your access…");
  assert.deepEqual(h.routes, []);
  h.session.resolve(live());
  await flush();
  continues(h);
  assert.deepEqual(h.sessionAsks, ["session-A"]);
  assert.deepEqual(h.waits, [8_000], "the wait for that answer has an end");
});
for (const [name, answer] of [
  ["only checked in", live({ status: "pending", phase: "verification" })],
  ["not begun when the contest did", live({ status: "pending" })],
  ["submitted", live({ status: "submitted" })],
  ["ended by the organizer", live({ status: "terminated" })],
  ["left", live({ status: "abandoned" })],
  ["over", live({ phase: "ended" })],
  ["closed", live({ ended_at: new Date().toISOString() })],
  ["practice", live({ ends_at: null })],
  ["no answer in time", new ProctorApiError(0)],
  ["a server fault", new ProctorApiError(503)],
  ["a busy server", new ProctorApiError(429)],
  ["a refused sign-in", new ProctorApiError(401)],
  ["another person's", new ProctorApiError(403)],
  ["unknown", new ProctorApiError(404)],
])
  test(`a build that is too old must update when the session is: ${name}`, async () => {
    const h = harness(true, record());
    h.render();
    h.mount();
    h.version.resolve(tooOld);
    if (answer instanceof ProctorApiError) h.session.reject(answer);
    else h.session.resolve(answer);
    await flush();
    mustUpdate(h);
  });
test("Home gets the list on Continue, only with the server's time and only while it is new", async () => {
  const timed = [{ uid: "c1", server_time: "2026-12-26T00:00:00Z" }];
  for (const [list, later, seeded] of [
    [timed, 29_000, [["contests:invited", ["c1"], 1_000_000]]],
    [timed, 31_000, []],
    // The computer's clock was put back meanwhile.
    [timed, -60_000, []],
    [[{ uid: "c1" }], 0, []],
    [[], 0, []],
  ]) {
    const h = harness();
    h.render();
    h.mount();
    h.version.resolve(null);
    h.contests.resolve(list);
    await flush();
    const button = find(h.render(), "Continue");
    assert.deepEqual(h.seeded, [], "nothing before the student says who they are");
    h.now += later;
    button.props.onClick();
    assert.deepEqual(JSON.parse(JSON.stringify(h.seeded)), seeded);
    assert.deepEqual(h.routes, ["/home"]);
  }
});
test("Home is fetched ahead once the intro is over", async () => {
  const h = harness();
  h.render();
  h.mount();
  h.version.resolve(null);
  h.contests.resolve([]);
  await flush();
  assert.deepEqual(h.prefetched, []);
  h.introOver();
  await flush();
  assert.deepEqual(h.prefetched, ["/home"]);
});
test("a sign-in that is over says why", async () => {
  for (const [detail, text] of [
    [
      "Not signed in",
      "Your sign-in has expired. Sign in again. Work saved on this device is kept.",
    ],
    ["This login has been revoked.", "Your login was revoked. Contact the organisers."],
  ]) {
    const h = harness();
    h.render();
    h.mount();
    h.version.resolve(null);
    const refused = new ProctorApiError(401);
    refused.message = detail;
    h.contests.reject(refused);
    await flush();
    assert.equal(h.render().props.children.props.signInEnded, text);
  }
});

test("the clock is set when the list arrives, not when the version answer lets it be read", async () => {
  const h = harness();
  h.render();
  h.mount();
  h.contests.resolve([{ uid: "c1", server_time: "2026-12-26T00:00:00Z" }]);
  await flush();
  assert.deepEqual(h.cleanup, ["clock"]);
  h.now += 5_000;
  h.version.resolve(null);
  await flush();
  assert.deepEqual(h.cleanup, ["clock"]);
  find(h.render(), "Continue").props.onClick();
  assert.equal(h.seeded[0][2], 1_000_000, "its age counts from its arrival");
});
test("either token question gives up after 8 s", async () => {
  for (const record of [null, { id: "session-A", updated_at: new Date().toISOString() }]) {
    const h = harness(true, record);
    h.render();
    h.mount();
    assert.deepEqual(h.waits, [8_000]);
  }
});
