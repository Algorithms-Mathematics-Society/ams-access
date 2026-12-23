import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const start = source.indexOf("  useEffect(() => {", source.indexOf("// The Mac slept mid-exam"));
const end = source.indexOf("  // A camera-less advisory", start);
const transpile = (text) =>
  ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
const code = transpile(source.slice(start, end));
const helper = new URL("./wake-incident-delivery.ts", import.meta.url);
const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function harness(options = {}) {
  let now = 0,
    id = 0,
    callback,
    cleanup,
    dependencies,
    authStop,
    beats = 0,
    unlistened = 0;
  const timers = new Map(),
    calls = [],
    warnings = [];
  const context = {
    sessionId: "s1",
    contestId: "c1",
    sessionEnded: null,
    pendingRedirect: null,
    redirectInFlightRef: { current: false },
    API_URL: "https://test.invalid",
    AbortController,
    Promise,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    Math: {
      ...Math,
      random: () => options.random ?? 0,
      min: Math.min,
      max: Math.max,
      pow: Math.pow,
    },
    console: { warn: (...args) => warnings.push(args) },
    setTimeout: (fn, ms) => {
      const key = ++id;
      timers.set(key, { fn, at: now + ms });
      return key;
    },
    clearTimeout: (key) => timers.delete(key),
    useEffect: (f, next) => {
      if (dependencies && next.every((value, index) => Object.is(value, dependencies[index])))
        return;
      cleanup?.();
      dependencies = [...next];
      cleanup = f();
    },
    listen: async (_, fn) => {
      callback = fn;
      return () => {
        unlistened++;
      };
    },
    subscribeAuthChanges: (fn) => {
      authStop = fn;
      return () => {
        authStop = undefined;
      };
    },
    retryBeatRef: {
      current: () => {
        beats++;
      },
    },
    authHeaders: () => ({ Authorization: "test" }),
    sittingOverRef: { current: false },
    postJsonKeepalive: (url, body, init) => {
      const call = { url, body, init, at: now };
      calls.push(call);
      if (options.send) return options.send(call, calls.length);
      return Promise.resolve({ ok: true, status: 200, headers: new Headers() });
    },
    ...options.context,
  };
  if (existsSync(helper)) {
    const exports = {};
    vm.runInNewContext(transpile(readFileSync(helper, "utf8")), { ...context, exports });
    Object.assign(context, exports);
  }
  vm.runInNewContext(code, context);
  return {
    rerender: (changes) => {
      Object.assign(context, changes);
      vm.runInNewContext(code, context);
    },
    heartbeatEnded: (status) => {
      const from = source.indexOf('      if (live.status === "terminated")');
      const to = source.indexOf("      if (\n", from + 12);
      vm.runInNewContext(source.slice(from, to), {
        live: { status },
        terminal: false,
        setSessionEnded: (value) => {
          context.sessionEnded = value;
        },
      });
      vm.runInNewContext(code, context);
    },
    calls,
    warnings,
    timers,
    context,
    wake: (seconds = 90, computer) =>
      callback?.({ kind: "system_woke", payload: { slept_secs: seconds, computer } }),
    other: () => callback?.({ kind: "other" }),
    stop: () => cleanup?.(),
    auth: () => authStop?.(),
    beats: () => beats,
    unlistened: () => unlistened,
    advance: async (ms) => {
      await flush();
      const until = now + ms;
      let iterations = 0;
      while (true) {
        assert.ok(++iterations <= 1000, "timer work must remain bounded, including expiry");
        const next = [...timers]
          .filter(([, t]) => t.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].fn();
        await flush();
      }
      now = until;
      await flush();
    },
  };
}
const response = (status, retryAfter) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(retryAfter === undefined ? {} : { "Retry-After": retryAfter }),
});
test("wake refreshes server time, preserves incident contract and stops after navigation", async () => {
  const h = harness();
  h.other();
  assert.equal(h.beats(), 0);
  h.wake();
  await h.advance(0);
  assert.equal(h.beats(), 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url, "https://test.invalid/participant/sessions/s1/incidents");
  assert.equal(h.calls[0].body.category, "system_sleep");
  assert.equal(h.calls[0].body.diagnostics.slept_secs, 90);
  assert.equal(
    h.calls[0].body.message,
    "Mac went to sleep during the exam (lid closed or sleep) and was asleep for 90s"
  );
  assert.deepEqual(Object.keys(h.calls[0].body).sort(), [
    "category",
    "contact",
    "contest_uid",
    "diagnostics",
    "message",
  ]);
  h.stop();
  h.wake();
  await h.advance(200000);
  assert.equal(h.calls.length, 1);
  assert.equal(h.beats(), 1);
  assert.equal(h.unlistened(), 1);
  assert.equal(h.timers.size, 0);
});
test("the Windows app names its computer in the incident", async () => {
  const h = harness();
  h.wake(120, "The Windows computer");
  await h.advance(0);
  assert.equal(
    h.calls[0].body.message,
    "The Windows computer went to sleep during the exam (lid closed or sleep) and was asleep for 120s"
  );
  h.stop();
});
test("cleanup aborts an active request and cancels every deadline and retry", async () => {
  const h = harness({ send: () => new Promise(() => {}) });
  h.wake();
  await h.advance(0);
  assert.ok(h.calls[0].init.signal);
  h.stop();
  await h.advance(200000);
  assert.equal(h.calls[0].init.signal.aborted, true);
  assert.equal(h.calls.length, 1);
  assert.equal(h.timers.size, 0);
});
test("request deadline bounds even a sender that never settles, with four attempts maximum", async () => {
  const h = harness({ send: () => new Promise(() => {}) });
  h.wake();
  await h.advance(9999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].init.signal?.aborted, false);
  await h.advance(1);
  assert.equal(h.calls[0].init.signal.aborted, true);
  await h.advance(200000);
  assert.equal(h.calls.length, 4);
  assert.equal(h.timers.size, 0);
});
test("permanent response is not retried; authentication rejection stops queued and future wakes", async () => {
  for (const status of [400, 401, 403, 404, 409, 422]) {
    const h = harness({ send: async () => response(status) });
    h.wake();
    await h.advance(200000);
    assert.equal(h.calls.length, 1, `status ${status}`);
    if ([401, 403].includes(status)) {
      h.wake();
      await h.advance(200000);
      assert.equal(h.calls.length, 1);
    }
    h.stop();
  }
});
test("network errors, 408, 429 and 5xx retry, then stop on success", async () => {
  for (const status of [0, 408, 429, 500, 502, 503, 504]) {
    const h = harness({
      send: async (_, n) => {
        if (n > 1) return response(200);
        if (!status) throw new TypeError("offline");
        return response(status);
      },
    });
    h.wake();
    await h.advance(200000);
    assert.equal(h.calls.length, 2, `status ${status}`);
    assert.equal(h.timers.size, 0);
  }
});
test("Retry-After seconds and dates pace retries and oversized waits are capped", async () => {
  for (const header of ["20", new Date(20000).toUTCString()]) {
    const h = harness({ send: async (_, n) => response(n === 1 ? 429 : 200, header) });
    h.wake();
    await h.advance(19999);
    assert.equal(h.calls.length, 1);
    await h.advance(1001);
    assert.equal(h.calls.length, 2);
  }
  for (const header of ["3600", "9".repeat(400), new Date(3600000).toUTCString()]) {
    const h = harness({ send: async (_, n) => response(n === 1 ? 503 : 200, header) });
    h.wake();
    await h.advance(59999);
    assert.equal(h.calls.length, 1);
    await h.advance(1);
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].body, h.calls[0].body);
    assert.equal(h.timers.size, 0);
  }
});
test("burst wakes retain at most eight events, serialize requests and pace every start", async () => {
  const h = harness();
  for (let i = 0; i < 100; i++) h.wake(i);
  await h.advance(0);
  assert.equal(h.calls.length, 1);
  await h.advance(200000);
  assert.equal(h.calls.length, 8);
  for (let i = 1; i < h.calls.length; i++) assert.ok(h.calls[i].at - h.calls[i - 1].at >= 5000);
  assert.ok(h.warnings.length > 0);
  assert.equal(h.timers.size, 0);
});
test("queued events expire and capped jitter cannot keep requests alive indefinitely", async () => {
  const h = harness({ random: 0.999, send: async () => response(503) });
  for (let i = 0; i < 8; i++) h.wake(i);
  await h.advance(200000);
  assert.ok(h.calls.length <= 24);
  assert.equal(h.timers.size, 0);
  assert.ok(h.calls.every((c) => c.at < 120000));
});
test("auth changes stop delivery and teardown unregisters the auth listener", async () => {
  const h = harness({ send: () => new Promise(() => {}) });
  h.wake();
  await h.advance(0);
  h.auth();
  assert.equal(h.calls[0].init.signal?.aborted, true);
  await h.advance(200000);
  assert.equal(h.calls.length, 1);
  h.stop();
  assert.equal(h.timers.size, 0);
});
test("sleep past the bell retains an offline wake after the heartbeat ends the session", async () => {
  for (const status of ["submitted", "terminated"]) {
    const h = harness({
      send: async (_, n) => {
        if (n === 1) throw new TypeError("Wi-Fi has not rejoined");
        return response(200);
      },
    });
    h.wake(7200);
    await h.advance(0);
    h.heartbeatEnded(status);
    await h.advance(119999);
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1].body, h.calls[0].body);
    assert.equal(h.calls[1].body.diagnostics.slept_secs, 7200);
    assert.equal(h.beats(), 1);
    assert.equal(h.unlistened(), 0);
    h.stop();
  }
});
test("pending or failed device restoration retains session delivery until actual unmount", async () => {
  const h = harness({ send: async (_, n) => response(n === 1 ? 503 : 200) });
  h.wake();
  await h.advance(0);
  h.context.redirectInFlightRef.current = true;
  h.rerender({ pendingRedirect: "/home" });
  h.wake(180);
  h.context.redirectInFlightRef.current = false;
  h.rerender({ loadError: "Restoration could not be confirmed" });
  await h.advance(119999);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[1].body, h.calls[0].body);
  assert.equal(h.calls[2].body.diagnostics.slept_secs, 180);
  assert.equal(h.beats(), 2);
  assert.equal(h.unlistened(), 0);
  h.stop();
  h.wake();
  await h.advance(200000);
  assert.equal(h.calls.length, 3);
});
test("session identity change aborts prior delivery even while the page stays mounted", async () => {
  const h = harness({ send: () => new Promise(() => {}) });
  h.wake();
  await h.advance(0);
  h.rerender({ sessionId: "s2", contestId: "c2" });
  assert.equal(h.calls[0].init.signal.aborted, true);
  h.wake();
  await h.advance(0);
  assert.equal(h.calls[1].body.diagnostics.session_id, "s2");
  h.stop();
});

test("immediate teardown does not start a queued transport microtask", async () => {
  const h = harness();
  h.wake();
  h.stop();
  await h.advance(200000);
  assert.equal(h.calls.length, 0);
  assert.equal(h.timers.size, 0);
});
test("delayed native listener resolution is released after teardown", async () => {
  let resolve,
    released = 0;
  const h = harness({
    context: {
      listen: () =>
        new Promise((r) => {
          resolve = r;
        }),
    },
  });
  h.stop();
  resolve(() => released++);
  await h.advance(0);
  assert.equal(released, 1);
});
test("old session late response cannot start work in a new session", async () => {
  let resolve;
  const old = harness({
    send: () =>
      new Promise((r) => {
        resolve = r;
      }),
  });
  old.wake();
  await old.advance(0);
  old.stop();
  const fresh = harness({ context: { sessionId: "s2", contestId: "c2" } });
  fresh.wake();
  await fresh.advance(0);
  resolve(response(503));
  await old.advance(200000);
  assert.equal(old.calls.length, 1);
  assert.equal(fresh.calls.length, 1);
  assert.equal(fresh.calls[0].body.diagnostics.session_id, "s2");
  assert.equal(old.timers.size, 0);
  fresh.stop();
});

test("retry reuses the exact occurrence payload and does not refresh the heartbeat twice", async () => {
  const h = harness({ send: async (_, n) => response(n === 1 ? 503 : 200) });
  h.wake();
  await h.advance(200000);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].body, h.calls[1].body);
  assert.equal(h.beats(), 1);
});
test("cleanup cancels a scheduled backoff and queued incidents", async () => {
  const h = harness({ send: async () => response(503) });
  h.wake();
  h.wake();
  await h.advance(0);
  assert.ok(h.timers.size > 0);
  h.stop();
  await h.advance(200000);
  assert.equal(h.calls.length, 1);
  assert.equal(h.timers.size, 0);
});
test("a late timed-out response cannot dequeue or reschedule the current occurrence", async () => {
  let late;
  const h = harness({
    send: (_, n) =>
      n === 1
        ? new Promise((r) => {
            late = r;
          })
        : Promise.resolve(response(200)),
  });
  h.wake();
  await h.advance(25000);
  assert.equal(h.calls.length, 2);
  late(response(401));
  await h.advance(0);
  h.wake();
  await h.advance(200000);
  assert.equal(h.calls.length, 3);
});

test("the fourth rejected attempt still imposes server cooldown on the next occurrence", async () => {
  const h = harness({
    send: async (_, n) => (n < 4 ? response(503) : n === 4 ? response(429, "60") : response(200)),
  });
  h.wake();
  await h.advance(60000);
  h.wake();
  await h.advance(64999);
  assert.equal(h.calls.length, 4);
  await h.advance(1);
  assert.equal(h.calls.length, 5);
});

test("capped server cooldown expires before a later wake is blocked indefinitely", async () => {
  const h = harness({ send: async () => response(429, "3600") });
  h.wake();
  await h.advance(120000);
  assert.equal(h.calls.length, 2);
  h.wake();
  await h.advance(0);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].at, 120000);
  h.stop();
});
test("invalid negative and past Retry-After values do not add a server cooldown", async () => {
  for (const header of ["invalid", "-1", new Date(-1000).toUTCString()]) {
    const h = harness({ send: async (_, n) => response(n === 1 ? 429 : 200, header) });
    h.wake();
    await h.advance(30000);
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls[1].at < 30000);
    h.stop();
  }
});

test("native listener rejection is contained before navigation cleanup", async () => {
  const h = harness({ context: { listen: () => Promise.reject(new Error("bridge unavailable")) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.warnings.length, 1);
  h.stop();
  await h.advance(0);
  assert.equal(h.timers.size, 0);
});

test("four fast failures cover Wi-Fi rejoin through a final attempt at 65 to 76 seconds", async () => {
  for (const random of [0, 0.999999]) {
    const h = harness({
      random,
      send: async () => {
        throw new TypeError("offline");
      },
    });
    h.wake();
    await h.advance(120000);
    assert.equal(h.calls.length, 4);
    assert.ok(h.calls[3].at >= 65000 && h.calls[3].at <= 76000);
    assert.equal(h.timers.size, 0);
  }
});
test("a network returning after 60 seconds can deliver the original wake", async () => {
  const h = harness({
    send: async (call) => {
      if (call.at < 60000) throw new TypeError("Wi-Fi rejoining");
      return response(200);
    },
  });
  h.wake();
  await h.advance(120000);
  assert.equal(h.calls.length, 4);
  assert.equal(h.calls[3].at, 65000);
  assert.equal(h.calls[3].body, h.calls[0].body);
  assert.equal(h.timers.size, 0);
});

test("jitter on the final retry never adds more than five seconds", async () => {
  const h = harness({ random: 0.999999, send: async () => response(503) });
  h.wake();
  await h.advance(120000);
  assert.equal(h.calls.length, 4);
  const lastDelay = h.calls[3].at - h.calls[2].at;
  assert.ok(lastDelay >= 30000 && lastDelay <= 35000);
});
test("expiry purges every retained occurrence without zero-delay timer churn", async () => {
  const h = harness({ send: async () => response(429, "60") });
  for (let i = 0; i < 8; i++) h.wake(i);
  await h.advance(120000);
  assert.equal(h.calls.length, 2);
  assert.equal(
    h.warnings.filter(([message]) => message === "Wake incident delivery expired").length,
    8
  );
  assert.equal(h.timers.size, 0);
  await h.advance(120000);
  assert.equal(h.calls.length, 2);
});
test("a new wake after pacing elapses cannot overlap the owned ten-second request", async () => {
  const h = harness({ send: () => new Promise(() => {}) });
  h.wake();
  await h.advance(5000);
  h.wake();
  await h.advance(0);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].init.signal.aborted, false);
  await h.advance(4999);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].init.signal.aborted, false);
  await h.advance(1);
  assert.equal(h.calls[0].init.signal.aborted, true);
  assert.equal(h.calls.length, 1);
  h.stop();
  await h.advance(120000);
  assert.equal(h.timers.size, 0);
});

test("an active wake request survives session end and pending restoration rerenders", async () => {
  let resolve;
  const h = harness({
    send: () =>
      new Promise((done) => {
        resolve = done;
      }),
  });
  h.wake();
  await h.advance(0);
  const signal = h.calls[0].init.signal;
  h.heartbeatEnded("terminated");
  h.context.redirectInFlightRef.current = true;
  h.rerender({ pendingRedirect: "/home" });
  await h.advance(5000);
  assert.equal(signal.aborted, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.unlistened(), 0);
  resolve(response(200));
  await h.advance(0);
  assert.equal(h.timers.size, 0);
  h.stop();
});
