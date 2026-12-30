import test from "node:test";
import assert from "node:assert/strict";
import { ProctorApiError } from "../../../lib/proctor-api.ts";
import {
  codeFromText,
  codeSpent,
  emailProblem,
  initialEmailSignIn,
  isWholeCode,
  plainEmail,
  reduceEmailSignIn,
  secondsLeft,
  waitLabel,
} from "./email-sign-in.ts";

const T0 = 1_000_000;
const sent = (id = "c1", expiresIn = 600, resendAfter = 60) => ({
  challengeId: id,
  expiresIn,
  resendAfter,
});
const run = (state, ...events) => events.reduce(reduceEmailSignIn, state);
const onCodeStep = (over) =>
  run(
    initialEmailSignIn(),
    { type: "email", value: "ada@college.test" },
    { type: "sending" },
    { type: "sent", request: sent(...(over ?? [])), now: T0 }
  );
const refused = () => new ProctorApiError("That code is wrong or has expired.", 401);

test("email, then code", () => {
  const state = onCodeStep();
  assert.equal(state.step, "code");
  assert.equal(state.challenge.id, "c1");
  assert.equal(state.challenge.minutes, 10);
  assert.equal(state.pending, null);
  assert.equal(state.message, null);
  assert.equal(state.focus.field, "code");
  assert.equal(secondsLeft(state.sendAfter, T0), 60);
});

test("a wrong code says what to do, keeps the step and asks for the code again", () => {
  const before = onCodeStep();
  const state = run(
    before,
    { type: "code", value: "12345678" },
    { type: "checking" },
    { type: "check-failed", error: refused(), now: T0 + 1000 }
  );
  assert.equal(state.step, "code");
  assert.equal(state.pending, null);
  assert.match(state.message.text, /wrong or has expired/);
  assert.match(state.message.text, /newest email/);
  assert.equal(state.message.field, "code");
  assert.notEqual(state.focus.count, before.focus.count);
  assert.equal(codeSpent(state, T0 + 1000), null);
});

test("five wrong codes end that request, and a new one starts clean", () => {
  let state = onCodeStep();
  for (let i = 0; i < 5; i++)
    state = run(state, { type: "checking" }, { type: "check-failed", error: refused(), now: T0 });
  assert.equal(codeSpent(state, T0), "tries");
  state = run(state, { type: "sending" }, { type: "sent", request: sent("c2"), now: T0 + 60_000 });
  assert.equal(codeSpent(state, T0 + 60_000), null);
  assert.equal(state.challenge.id, "c2");
  assert.equal(state.code, "");
});

test("a failure that is not a refusal does not count as a wrong code", () => {
  let state = onCodeStep();
  for (let i = 0; i < 6; i++)
    state = run(state, {
      type: "check-failed",
      error: new ProctorApiError("Cannot reach the exam server.", 0, "UNREACHABLE", {
        api_base: "https://api.test",
      }),
      now: T0,
    });
  assert.equal(codeSpent(state, T0), null);
  assert.equal(state.message.diagnostic, "api.test · UNREACHABLE");
});

test("the resend countdown runs from the server's answer", () => {
  const state = onCodeStep(["c1", 600, 42]);
  assert.equal(secondsLeft(state.sendAfter, T0 + 41_001), 1);
  assert.equal(secondsLeft(state.sendAfter, T0 + 42_000), 0);
});

test("a resend keeps the code being typed and says how long it still works", () => {
  const state = run(
    onCodeStep(),
    { type: "code", value: "123" },
    { type: "sending" },
    { type: "sent", request: sent("c2", 510), now: T0 + 90_000 }
  );
  assert.equal(state.code, "123");
  assert.equal(state.resent, true);
  assert.equal(state.challenge.minutes, 8);
});

test("a request past the hourly limit does not claim an email was sent", () => {
  assert.equal(onCodeStep(["c1", 600, 60]).limited, false);
  assert.equal(onCodeStep(["c1", 300, 20]).limited, false);
  assert.equal(onCodeStep(["c1", 600, 1800]).limited, true);
});

test("a code expires on time", () => {
  const state = onCodeStep();
  assert.equal(codeSpent(state, T0 + 599_000), null);
  assert.equal(codeSpent(state, T0 + 600_000), "expired");
});

test("a failed resend keeps the code already sent usable", () => {
  const state = run(
    onCodeStep(),
    { type: "sending" },
    {
      type: "send-failed",
      error: new ProctorApiError("The server did not respond in time.", 0, "TIMEOUT"),
      now: T0 + 60_000,
    }
  );
  assert.equal(state.step, "code");
  assert.equal(state.challenge.id, "c1");
  assert.equal(codeSpent(state, T0 + 60_000), null);
  assert.match(state.message.text, /did not respond in time/);
});

test("offline on the first screen keeps the email typed", () => {
  const state = run(
    initialEmailSignIn(),
    { type: "email", value: "ada@college.test" },
    { type: "sending" },
    {
      type: "send-failed",
      error: new ProctorApiError("Cannot reach the exam server.", 0, "UNREACHABLE", {
        api_base: "https://api.test",
      }),
      now: T0,
    }
  );
  assert.equal(state.step, "email");
  assert.equal(state.email, "ada@college.test");
  assert.equal(state.pending, null);
  assert.match(state.message.text, /Cannot reach the exam server/);
});

test("a 429 holds only the action it answered", () => {
  const limited = new ProctorApiError("Too many sign-in attempts.", 429, "", { retry_after: 90 });
  const send = run(onCodeStep(), { type: "send-failed", error: limited, now: T0 });
  assert.equal(secondsLeft(send.sendAfter, T0), 90);
  assert.equal(secondsLeft(send.checkAfter, T0), 0);
  const check = run(onCodeStep(), { type: "check-failed", error: limited, now: T0 });
  assert.equal(secondsLeft(check.checkAfter, T0), 90);
  assert.equal(check.message.text, "Too many sign-in attempts.");
  assert.equal(codeSpent(check, T0), null);
  // No Retry-After: still a pause, so a room does not hammer the server.
  const bare = new ProctorApiError("Too many sign-in attempts.", 429);
  assert.equal(
    secondsLeft(run(onCodeStep(), { type: "check-failed", error: bare, now: T0 }).checkAfter, T0),
    5
  );
});

test("another address starts again without the last code", () => {
  const state = run(onCodeStep(), { type: "code", value: "12345678" }, { type: "change-email" });
  assert.equal(state.step, "email");
  assert.equal(state.challenge, null);
  assert.equal(state.code, "");
  assert.equal(state.email, "ada@college.test");
  assert.equal(state.focus.field, "email");
  // The minute between emails is per address: the server answers for a new one.
  assert.equal(secondsLeft(state.sendAfter, T0), 0);
});

test("a 429 on sending still holds after going back to the address", () => {
  const limited = new ProctorApiError("Too many sign-in attempts.", 429, "", { retry_after: 90 });
  const state = run(
    onCodeStep(),
    { type: "send-failed", error: limited, now: T0 },
    { type: "change-email" }
  );
  assert.equal(secondsLeft(state.sendAfter, T0), 90);
});

test("codes are read out of whatever was typed or pasted", () => {
  for (const [text, code] of [
    ["1234 5678", "12345678"],
    [" 0123-4567\n", "01234567"],
    ["12345 67890", "1234567890"],
    ["12345-67890", "1234567890"],
    ["12345 \u2013 67890", "1234567890"],
    ["Your sign-in code is 00421378. It works once, for 10 minutes.", "00421378"],
    ["AMS 2026 code: 98765432", "98765432"],
    ["Your code from staff: 12345 67890.", "1234567890"],
    ["Hi Ada,\n\nYour sign-in code is 12345678. Sent 23-12-2026 10:15", "12345678"],
    ["12ab", "12"],
  ])
    assert.equal(codeFromText(text), code, JSON.stringify(text));
});

test("a staff code typed one key at a time is never cut at 8 digits", () => {
  let field = "";
  for (const key of "12345 67890") field = codeFromText(field + key);
  assert.equal(field, "1234567890");
});

test("a code is whole at 8 or 10 digits", () => {
  const whole = [6, 7, 8, 9, 10, 11].filter((length) => isWholeCode("1".repeat(length)));
  assert.deepEqual(whole, [8, 10]);
});

test("the server's times are used, short or long", () => {
  const state = onCodeStep(["c1", 240, 3600]);
  assert.equal(state.challenge.minutes, 4);
  assert.equal(codeSpent(state, T0 + 239_000), null);
  assert.equal(codeSpent(state, T0 + 240_000), "expired");
  assert.equal(secondsLeft(state.sendAfter, T0), 3600);
  assert.equal(state.limited, true);
});

test("an address is only questioned when it cannot be one", () => {
  assert.match(emailProblem("  "), /Enter your email address/);
  assert.match(emailProblem("ada.college.test"), /full email address/);
  assert.match(emailProblem("ada@"), /full email address/);
  assert.equal(emailProblem(" Ada.L+x@College.test\n"), null);
  for (const address of [
    "asha@college,edu",
    "asha@college",
    "asha@college.edu.",
    "asha@college.edu;",
    "mailto:asha@college.edu",
    "<asha@college.edu>",
    "asha\u200b@college.edu",
  ])
    assert.match(emailProblem(address), /full email address/, address);
  for (const address of ["a.b+c@cs.college.example", "o'neil_x@a-b.in", "asha@xn--p1b6ci4b4b3a.xn--h2brj9c"])
    assert.equal(emailProblem(address), null, address);
});

test("an invisible mark pasted around an address goes away, and nothing else does", () => {
  assert.equal(emailProblem("\u200easha@college.edu\u200b "), null);
  assert.equal(plainEmail("\u200e Asha@college.edu\u200b "), "Asha@college.edu");
  assert.equal(plainEmail("as\u200bha@college.edu"), "as\u200bha@college.edu");
});

test("waits read as minutes when they are long", () => {
  assert.equal(waitLabel(42), "42s");
  assert.equal(waitLabel(90), "2 min");
  assert.equal(waitLabel(3600), "60 min");
});
