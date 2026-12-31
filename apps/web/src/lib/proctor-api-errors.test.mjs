import test from "node:test";
import assert from "node:assert/strict";
import * as api from "./proctor-api.ts";
import {
  fetchProblemAsset,
  getContest,
  getProblem,
  getSession,
  heartbeat,
  ProctorApiError,
  serverNow,
  setToken,
} from "./proctor-api.ts";

async function failWith(t, status, body, headers = {}) {
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(JSON.stringify(body), { status, headers })
  );
  try {
    await getSession("s1");
  } catch (error) {
    assert(error instanceof ProctorApiError);
    return error;
  }
  assert.fail("expected a ProctorApiError");
}

test("a FastAPI validation error reads as its first message", async (t) => {
  const error = await failWith(t, 422, {
    detail: [
      { loc: ["body", "source"], msg: "String should have at least 1 character", type: "x" },
    ],
  });
  assert.equal(error.status, 422);
  assert.equal(error.message, "String should have at least 1 character");
});

test("a 500 keeps the server's request id as a reference", async (t) => {
  const error = await failWith(t, 500, {
    error: "internal server error",
    request_id: "ab12cd34-0000-0000-0000-000000000000",
  });
  assert.equal(error.message, "Something went wrong on the server (ref ab12cd34).");
  assert.equal(error.detail.request_id, "ab12cd34-0000-0000-0000-000000000000");
});

test("a plain string detail still passes through", async (t) => {
  const error = await failWith(t, 409, { detail: "session is submitted" });
  assert.equal(error.message, "session is submitted");
});

test("heartbeat sends the persisted device ID and reads the handoff response", async (t) => {
  const values = new Map([["ams_device_id", "device-before-handoff"]]);
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  });
  t.after(() => {
    setToken(null);
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else delete globalThis.localStorage;
  });
  setToken("participant-token");
  const message = "This exam session continued on another device.";
  const code = "SESSION_DEVICE_MISMATCH";
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ detail: { code, error: message } }, { status: 409 })
  );
  await assert.rejects(() => heartbeat("s1"), { status: 409, code, message });
  assert.equal(request.mock.calls[0].arguments[1].headers["X-Device-Id"], "device-before-handoff");
});

test("overload request references preserve Retry-After for login and approval recovery", async (t) => {
  const error = await failWith(
    t,
    503,
    {
      error: "temporarily unavailable",
      request_id: "ab12cd34-rest",
    },
    { "Retry-After": "20" }
  );
  assert.equal(error.status, 503);
  assert.equal(error.retryAfterSeconds, 20);
  assert.equal(error.detail.request_id, "ab12cd34-rest");
  assert.match(error.message, /ref ab12cd34/);
});

for (const invalid of [0, -5, "later", null]) {
  test(`invalid body retry hint ${JSON.stringify(invalid)} cannot erase the server header`, async (t) => {
    const error = await failWith(
      t,
      429,
      {
        detail: { error: "Wait", retry_after: invalid },
      },
      { "Retry-After": "20" }
    );
    assert.equal(error.retryAfterSeconds, 20);
  });
}

test("nonfinite and negative retry hints cannot create a runaway countdown", () => {
  for (const retry_after of [Infinity, NaN, -1, "5", null]) {
    assert.equal(new ProctorApiError("Wait", 429, "", { retry_after }).retryAfterSeconds, 0);
  }
});

// A revalidated statement can be the webview's kept copy, whose server_time is
// the time of the first read. The countdown must not go back to it.
test("a statement is revalidated and never moves the clock", async (t) => {
  const modes = [];
  const now = Date.now();
  const reply = (body) => async (_url, options) => {
    modes.push(options.cache);
    return new Response(JSON.stringify(body), { status: 200 });
  };
  t.mock.method(
    globalThis,
    "fetch",
    reply({ server_time: new Date(now).toISOString(), problems: [] })
  );
  await getContest("c1");
  t.mock.method(
    globalThis,
    "fetch",
    reply({ server_time: new Date(now - 3600_000).toISOString(), problem: { label: "A" } })
  );
  assert.equal((await getProblem("c1", "A")).label, "A");
  assert.ok(Math.abs(serverNow() - now) < 5000, "the clock followed a kept copy");
  assert.deepEqual(modes, ["no-store", "no-cache"]);
});

test("a statement image is asked for again when the server is busy", async (t) => {
  const waits = [];
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    // The request's own 20 s deadline stays a timer; the waits end at once.
    if (ms === 20_000) return real(() => {}, 0);
    waits.push(ms);
    return real(fn, 0);
  });
  const answers = (...list) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => {
      const next = list[Math.min(calls++, list.length - 1)];
      if (next === 0) throw new TypeError("Failed to fetch");
      return new Response("bytes", { status: next, headers: { "Retry-After": "2" } });
    });
    return () => calls;
  };
  let calls = answers(503, 429, 200);
  assert.equal((await fetchProblemAsset("c1", "A", "f".repeat(64))).size, 5);
  assert.equal(calls(), 3);
  assert.ok(waits.length === 2 && waits.every((ms) => ms >= 2500));
  // Missing is missing; and neither trouble holds the paper for ever.
  calls = answers(404);
  let lost = 0;
  const onLost = () => void lost++;
  assert.equal(await fetchProblemAsset("c1", "A", "f".repeat(64), onLost), null);
  assert.equal(calls(), 1);
  calls = answers(503);
  assert.equal(await fetchProblemAsset("c1", "A", "f".repeat(64), onLost), null);
  assert.equal(calls(), 4);
  assert.equal(lost, 1, "still busy: worth asking again later, and a missing one is not");
  calls = answers(0);
  assert.equal(await fetchProblemAsset("c1", "A", "f".repeat(64), onLost), null);
  assert.equal(calls(), 2);
  assert.equal(lost, 2, "no answer: worth asking again later");
});

// A Wi-Fi sign-in page or a proxy answers everything with 200 and a page.
test("a 200 that is not the server's answer fails like a server that was not reached", async (t) => {
  const draft = { source: "int main(){}", language: "cpp", clientRevision: 1 };
  const code = { problemLabel: "A", language: "cpp", source: "int main(){}" };
  const calls = {
    studentLogin: () => api.studentLogin("asha", "secret"),
    startSession: () => api.startSession({ contestUid: "c1", entryAttemptId: "e1" }),
    finishSession: () => api.finishSession("s1"),
    getSession: () => api.getSession("s1"),
    heartbeat: () => api.heartbeat("s1"),
    reportEvents: () => api.reportEvents("s1", [{ event_type: "X", occurred_at: "2026-01-01" }]),
    listContests: () => api.listContests(),
    getContest: () => api.getContest("c1"),
    getPublishedReferenceSheet: () => api.getPublishedReferenceSheet("c1"),
    listAnnouncements: () => api.listAnnouncements("c1"),
    getProblem: () => api.getProblem("c1", "A"),
    listDrafts: () => api.listDrafts("s1"),
    saveDraft: () => api.saveDraft("s1", "A", draft),
    run: () => api.run("s1", code),
    getRun: () => api.getRun("s1", "r1"),
    submit: () => api.submit("s1", { ...code, idempotencyKey: "k1" }),
    listMySubmissions: () => api.listMySubmissions("s1"),
    requestResume: () => api.requestResume("s1"),
    latestResumeRequest: () => api.latestResumeRequest("s1"),
    consumeResume: () => api.consumeResume("s1"),
    getMyContestSession: () => api.getMyContestSession("c1"),
    askDocsAssistant: () => api.askDocsAssistant("c1", "vector"),
    listDocsMessages: () => api.listDocsMessages("c1"),
  };
  t.after(() => setToken(null));
  for (const body of ["<html>Wi-Fi sign-in</html>", '[{"uid":"cut off'])
    for (const [name, call] of Object.entries(calls)) {
      t.mock.method(globalThis, "fetch", async () => new Response(body, { status: 200 }));
      await assert.rejects(call, (error) => {
        assert(error instanceof ProctorApiError, name);
        assert.deepEqual([error.status, error.code], [0, "BAD_RESPONSE"], name);
        assert.equal(error.isPermanent, false, name);
        assert.equal(typeof error.detail.api_base, "string", name);
        return true;
      });
      t.mock.restoreAll();
    }
  t.mock.method(globalThis, "fetch", async () => new Response("<html></html>", { status: 200 }));
  assert.equal(await api.acknowledgeAnnouncement("c1", "a1"), "later");
  assert.equal(await api.uploadIdentityPhoto("s1", "interval", "AA==", 1), false);
});

test("an empty answer and an error page read as before", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  assert.equal(await api.acknowledgeAnnouncement("c1", "a1"), "stored");
  assert.equal(await getSession("s1"), null);
  t.mock.method(globalThis, "fetch", async () => new Response("null", { status: 200 }));
  assert.equal(await api.latestResumeRequest("s1"), null);
  t.mock.method(globalThis, "fetch", async () => new Response("<html>", { status: 502 }));
  await assert.rejects(() => getSession("s1"), {
    status: 502,
    message: "Request failed (502).",
  });
});

// A Wi-Fi sign-in page or a proxy answers everything with 200 and a page.
test("a 200 that is not the server's answer fails like a server that was not reached", async (t) => {
  const draft = { source: "int main(){}", language: "cpp", clientRevision: 1 };
  const code = { problemLabel: "A", language: "cpp", source: "int main(){}" };
  const calls = {
    studentLogin: () => api.studentLogin("asha", "secret"),
    startSession: () => api.startSession({ contestUid: "c1", entryAttemptId: "e1" }),
    finishSession: () => api.finishSession("s1"),
    getSession: () => api.getSession("s1"),
    heartbeat: () => api.heartbeat("s1"),
    reportEvents: () => api.reportEvents("s1", [{ event_type: "X", occurred_at: "2026-01-01" }]),
    listContests: () => api.listContests(),
    getContest: () => api.getContest("c1"),
    getPublishedReferenceSheet: () => api.getPublishedReferenceSheet("c1"),
    listAnnouncements: () => api.listAnnouncements("c1"),
    getProblem: () => api.getProblem("c1", "A"),
    listDrafts: () => api.listDrafts("s1"),
    saveDraft: () => api.saveDraft("s1", "A", draft),
    run: () => api.run("s1", code),
    getRun: () => api.getRun("s1", "r1"),
    submit: () => api.submit("s1", { ...code, idempotencyKey: "k1" }),
    listMySubmissions: () => api.listMySubmissions("s1"),
    requestResume: () => api.requestResume("s1"),
    latestResumeRequest: () => api.latestResumeRequest("s1"),
    consumeResume: () => api.consumeResume("s1"),
    getMyContestSession: () => api.getMyContestSession("c1"),
    askDocsAssistant: () => api.askDocsAssistant("c1", "vector"),
    listDocsMessages: () => api.listDocsMessages("c1"),
  };
  t.after(() => setToken(null));
  for (const body of ["<html>Wi-Fi sign-in</html>", '[{"uid":"cut off'])
    for (const [name, call] of Object.entries(calls)) {
      t.mock.method(globalThis, "fetch", async () => new Response(body, { status: 200 }));
      await assert.rejects(call, (error) => {
        assert(error instanceof ProctorApiError, name);
        assert.deepEqual([error.status, error.code], [0, "BAD_RESPONSE"], name);
        assert.equal(error.isPermanent, false, name);
        assert.equal(typeof error.detail.api_base, "string", name);
        return true;
      });
      t.mock.restoreAll();
    }
  t.mock.method(globalThis, "fetch", async () => new Response("<html></html>", { status: 200 }));
  assert.equal(await api.acknowledgeAnnouncement("c1", "a1"), "later");
  assert.equal(await api.uploadIdentityPhoto("s1", "interval", "AA==", 1), false);
});

test("an empty answer and an error page read as before", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  assert.equal(await api.acknowledgeAnnouncement("c1", "a1"), "stored");
  assert.equal(await getSession("s1"), null);
  t.mock.method(globalThis, "fetch", async () => new Response("null", { status: 200 }));
  assert.equal(await api.latestResumeRequest("s1"), null);
  t.mock.method(globalThis, "fetch", async () => new Response("<html>", { status: 502 }));
  await assert.rejects(() => getSession("s1"), {
    status: 502,
    message: "Request failed (502).",
  });
});

test("a report that was read is given up only after a clear no", async (t) => {
  const answers = { 401: "later", 403: "refused", 404: "refused", 408: "later", 409: "refused" };
  for (const [status, answer] of Object.entries({
    ...answers,
    429: "later",
    500: "later",
    503: "later",
  })) {
    t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: Number(status) }));
    assert.equal(await api.acknowledgeAnnouncement("c1", "a1"), answer, status);
    t.mock.restoreAll();
  }
  t.mock.method(globalThis, "fetch", async () => {
    throw new TypeError("no connection");
  });
  assert.equal(await api.acknowledgeAnnouncement("c1", "a1"), "later");
});
