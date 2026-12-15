import test from "node:test";
import assert from "node:assert/strict";
import { finishLockNotice } from "./finish-lock.ts";

// Every finish receipt state (PR #536: only "submitted" is a confirmed
// finish), and the line the editor banner shows behind it (D-02, V21).
const expected = {
  submitting: "You are finishing this session. Editing is closed.",
  submitted: "You finished this session. Editing is closed.",
  closed: "Your session closed with the contest. Editing is closed.",
  terminated: "An invigilator ended this session. Editing is closed.",
  running: "The server closed your session. Editing is closed.",
  error: "Your finish is not confirmed. Editing is closed.",
};

test("after Finish the editor banner matches the receipt's state (D-02, V21)", () => {
  for (const [state, text] of Object.entries(expected)) {
    assert.equal(finishLockNotice(state), text, state);
    // Never the old connectivity sentence next to a footer saying Connected.
    assert.doesNotMatch(text, /reach|reconnect|connected/i, state);
  }
  // Only a confirmed finish says the candidate finished; nothing else implies
  // work is still going on except an outstanding request.
  for (const state of ["closed", "terminated", "running", "error"]) {
    assert.doesNotMatch(finishLockNotice(state), /You finished|You are finishing/, state);
  }
});

test("an unknown receipt state claims nothing", () => {
  assert.equal(
    finishLockNotice("something-new"),
    "Your finish is not confirmed. Editing is closed."
  );
});
