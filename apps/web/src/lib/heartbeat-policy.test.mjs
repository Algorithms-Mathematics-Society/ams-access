// When a candidate is "offline".
//
// The bar matters more than the mechanism. Locking the editor on the first
// missed heartbeat would freeze an entire exam hall the moment its wifi
// hiccups, a self-inflicted incident, at the worst possible time, affecting
// everyone at once. Three consecutive misses is roughly three minutes of
// genuine silence.

import test from "node:test";
import assert from "node:assert/strict";

import {
  LOCK_AFTER_FAILURES,
  connectionLevel,
  heartbeatRetryMs,
  initialHeartbeatState,
  onFailure,
  onSuccess,
  secondsSinceContact,
  shouldLockEditor,
} from "./heartbeat-policy.ts";

const AT = 1_700_000_000_000;

/** Apply `count` consecutive failures to a fresh state. */
function afterFailures(count) {
  let state = onSuccess(initialHeartbeatState(), AT);
  for (let i = 0; i < count; i += 1) state = onFailure(state);
  return state;
}

test("a fresh session is online", () => {
  assert.equal(connectionLevel(initialHeartbeatState()), "online");
  assert.equal(shouldLockEditor(initialHeartbeatState()), false);
});

test("one miss degrades but does not lock", () => {
  // The case that must not take the editor away: a single dropped packet.
  const state = afterFailures(1);
  assert.equal(connectionLevel(state), "degraded");
  assert.equal(shouldLockEditor(state), false);
});

test("two misses still do not lock", () => {
  assert.equal(shouldLockEditor(afterFailures(2)), false);
});

test("the third consecutive miss reads offline, and still does not lock", () => {
  // The level is the signal; the lock is not. Taking the keyboard away
  // because a heartbeat was slow is what left a candidate unable to type on
  // 21 Oct -- he pressed keys at a dead editor, opened Game Bar by accident,
  // and hit a blocking overlay he could not dismiss. The draft is on the
  // device either way; only submitting needs the server.
  const state = afterFailures(LOCK_AFTER_FAILURES);
  assert.equal(connectionLevel(state), "offline");
  assert.equal(shouldLockEditor(state), false);
});

test("a success clears the streak outright", () => {
  // Flaky wifi that recovers every other minute is working, not offline. The
  // run of failures is what counts, never their total.
  let state = afterFailures(2);
  state = onSuccess(state, AT + 60_000);
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(connectionLevel(state), "online");

  state = onFailure(state);
  state = onFailure(state);
  assert.equal(shouldLockEditor(state), false);
});

test("recovery clears the offline level", () => {
  let state = afterFailures(5);
  assert.equal(connectionLevel(state), "offline");
  state = onSuccess(state, AT + 300_000);
  assert.equal(connectionLevel(state), "online");
});

test("not even a browser disconnection takes the editor away", () => {
  // Offline is exactly when local drafting matters most.
  assert.equal(shouldLockEditor(initialHeartbeatState(), false), false);
  assert.equal(shouldLockEditor(afterFailures(1), false), false);
});

test("connection level still tracks the server, for the status strip", () => {
  // Reported, never enforced: the strip tells the candidate what is
  // happening, and the editor keeps working while it does.
  const state = afterFailures(LOCK_AFTER_FAILURES);
  assert.equal(connectionLevel(state), "offline");
  assert.equal(connectionLevel(onSuccess(state, AT)), "online");
});

test("never having reached the server is distinct from just having done so", () => {
  // These must not render the same. "We have never reached the exam server"
  // is a different problem from "we reached it a second ago".
  assert.equal(secondsSinceContact(initialHeartbeatState(), AT), null);
  assert.equal(secondsSinceContact(onSuccess(initialHeartbeatState(), AT), AT), 0);
});

test("time since contact counts from the last success, not the last attempt", () => {
  const state = onFailure(onFailure(onSuccess(initialHeartbeatState(), AT)));
  assert.equal(secondsSinceContact(state, AT + 125_000), 125);
});

test("time since contact never goes negative", () => {
  // Clock adjustments mid-exam should not render as a negative age.
  const state = onSuccess(initialHeartbeatState(), AT);
  assert.equal(secondsSinceContact(state, AT - 5_000), 0);
});

// ── after a missed beat ───────────────────────────────────────────────────

test("a missed beat is tried again after 5 to 10 seconds, however long the outage", () => {
  for (const missed of [null, { status: 0 }, { status: 500 }, { status: 502 }, { status: 504 }])
    for (const tries of [0, 1, 7, 500]) {
      assert.equal(
        heartbeatRetryMs(tries, missed, () => 0),
        5_000
      );
      assert.equal(
        heartbeatRetryMs(tries, missed, () => 0.999999),
        9_999
      );
    }
});

test("a server that refuses the beat is asked less and less often, up to 20 seconds", () => {
  for (const status of [429, 503, 404]) {
    const longest = [0, 1, 2, 9].map((tries) => heartbeatRetryMs(tries, { status }, () => 1));
    assert.deepEqual(longest, [10_000, 15_000, 20_000, 20_000]);
    assert.equal(
      heartbeatRetryMs(9, { status }, () => 0),
      5_000
    );
  }
});

test("Retry-After is a floor with the random part on top, and at most a minute", () => {
  const busy = { status: 503, retryAfterSeconds: 30 };
  assert.equal(
    heartbeatRetryMs(0, busy, () => 0),
    35_000
  );
  assert.equal(
    heartbeatRetryMs(0, busy, () => 0.5),
    37_500
  );
  // The minute's own beat goes out regardless, so waiting longer means nothing.
  assert.equal(
    heartbeatRetryMs(0, { status: 429, retryAfterSeconds: 3600 }, () => 0),
    65_000
  );
});

test("10,000 rooms that fail in the same instant do not come back together", () => {
  // A fixed sequence, so the test cannot fail by chance.
  let seed = 1;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const perSecond = Array(60).fill(0);
  for (let room = 0; room < 10_000; room++) {
    let at = 0;
    for (let tries = 0; ; tries++) {
      at += heartbeatRetryMs(tries, { status: 0 }, random);
      if (at >= 60_000) break;
      perSecond[Math.floor(at / 1000)]++;
    }
  }
  assert.equal(perSecond.slice(0, 5).join(), "0,0,0,0,0");
  // The first second is the worst: 10,000 spread over five.
  assert.ok(Math.max(...perSecond) < 2_200, `busiest second ${Math.max(...perSecond)}`);
  // Each room tries between 6 and 12 times a minute, 7 to 8 on average.
  const total = perSecond.reduce((sum, n) => sum + n, 0) / 10_000;
  assert.ok(total > 7 && total < 8, `${total} a minute`);
});
