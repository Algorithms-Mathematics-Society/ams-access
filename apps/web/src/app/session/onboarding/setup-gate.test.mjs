// A-04. The pre-setup gate has three states that are not "ready": checking,
// approval, unavailable. Its heading only told "checking" apart, so every
// failure (server unreachable, contest ended, check-in not open, not
// registered, expired sign-in) was headed "Organizer approval before setup",
// with approval advice underneath, and the candidate went looking for an
// approval that was never the problem. A gate refused as too early also showed
// no countdown and never retried, although the stages promise automatic entry.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { setupGateFooter, setupGateTitle, setupRefusal } from "./setup-gate.ts";

const page = readFileSync(new URL("./page.tsx", import.meta.url), "utf8");
const api = (status, message) => Object.assign(new Error(message), { status });

// What ams-api answers POST /participant/sessions with (services/sessions.py,
// routes/participant.py, student_auth.py) and what proctor-api.ts turns a dead
// network into.
const failures = [
  [api(409, "this contest has ended"), /^This contest has ended\./],
  [api(409, "this contest has not opened for check-in yet"), /^Check-in has not opened yet\./],
  [api(403, "not registered for this contest"), /^You are not registered for this contest\./],
  [api(403, "account is suspended"), /^This account is not active\./],
  [api(401, "invalid or expired token"), /^Your sign-in has expired\. Go back to contests/],
  [api(401, "This login has been revoked."), /^Your login was revoked\. Contact the organisers\.$/],
  [api(0, "Cannot reach the exam server."), /^Cannot reach the exam server\.$/],
  [api(0, "The server did not respond in time."), /^The server did not respond in time\.$/],
  [api(426, "Update AMS Access to continue."), /^Update AMS Access to continue\.$/],
];
for (const [error, expected] of failures) {
  test(`a setup refusal is worded for the candidate and never headed as approval: ${error.message}`, () => {
    const refusal = setupRefusal(error, error.message);
    const title = setupGateTitle({ kind: "unavailable", ...refusal });
    assert.match(refusal.message, expected);
    assert.doesNotMatch(title, /approval/i, `candidate sees: "${title}" / "${refusal.message}"`);
    assert.doesNotMatch(setupGateFooter("unavailable"), /approval/i);
    assert.match(refusal.message, /^[A-Z]/, "a sentence, not the server's raw lower-case detail");
  });
}

test("only a check-in refusal is marked for the countdown and automatic retry", () => {
  assert.equal(
    setupRefusal(api(409, "this contest has not opened for check-in yet"), "x").reason,
    "too_early"
  );
  assert.equal(setupRefusal(api(409, "this contest has ended"), "x").reason, undefined);
  // The same sentence from another status is not the server's check-in answer.
  assert.equal(
    setupRefusal(api(500, "this contest has not opened for check-in yet"), "x").reason,
    undefined
  );
  assert.equal(
    setupGateTitle({ kind: "unavailable", reason: "too_early" }),
    "Check-in has not opened yet"
  );
});

test("the approval and checking states keep their own headings, and approval its advice", () => {
  assert.equal(setupGateTitle({ kind: "checking" }), "Checking permission to start setup");
  assert.equal(setupGateTitle({ kind: "approval" }), "Organizer approval before setup");
  assert.match(setupGateFooter("approval"), /automatic approval updates/);
  assert.match(setupGateFooter("approval"), /does not pause the contest clock/);
  assert.doesNotMatch(setupGateFooter("checking"), /approval/i);
});

test("an unknown failure keeps the text the gate already showed", () => {
  assert.equal(setupRefusal(new Error("boom"), "boom").message, "boom");
  assert.equal(setupRefusal(null, "fallback").message, "fallback");
});

test("the page renders the gate through these rules", () => {
  assert.match(page, /title=\{setupGateTitle\(setupGate\)\}/);
  assert.match(page, /\{setupGateFooter\(setupGate\.kind\)\}/);
  assert.match(
    page,
    /setSetupGate\(\{ kind: "unavailable", \.\.\.setupRefusal\(error, readinessErrorText\(error\)\) \}\)/
  );
  assert.doesNotMatch(page, /"Organizer approval before setup"/);
  // The countdown the stages show is reachable from a too-early gate.
  assert.match(
    page,
    /tooEarlyGate && isTooEarly\s*\?\s*`Opens in \$\{formatCountdown\(verifyOpensInMs\)\}\. /
  );
});

// The real effect, sliced from the page: it re-asks the server once check-in
// has opened, and only once per contest answer, so a server that still refuses
// cannot be asked in a loop.
test("a gate refused as too early retries by itself when check-in opens", () => {
  const marker = page.indexOf("// A gate refused as too early keeps the stages' promise");
  const start = page.indexOf("  useEffect(() => {", marker);
  const end = page.indexOf("\n  }, [", start);
  assert.ok(marker > 0 && start > marker && end > start);
  const code = ts.transpileModule(`${page.slice(start, end)}\n  }, []);`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let asked = 0;
  const context = {
    useEffect: (effect) => effect(),
    tooEarlyGate: true,
    isTooEarly: true,
    contestIndex: { phase: "before_window" },
    tooEarlyRetryRef: { current: null },
    authorizeSetup: async () => void asked++,
  };
  const run = () => new Function(...Object.keys(context), code)(...Object.values(context));

  run();
  assert.equal(asked, 0, "still too early: wait");

  context.isTooEarly = false;
  context.contestIndex = { phase: "verification" };
  run();
  assert.equal(asked, 1, "check-in opened: ask again without a click");
  run();
  run();
  assert.equal(asked, 1, "the same contest answer is not retried in a loop");

  context.contestIndex = null;
  context.tooEarlyRetryRef.current = null;
  run();
  assert.equal(asked, 1, "no contest answer, no automatic retry");

  context.tooEarlyGate = false;
  context.contestIndex = { phase: "verification" };
  run();
  assert.equal(asked, 1, "other failures are never retried automatically");
});
