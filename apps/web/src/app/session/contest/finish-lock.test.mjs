import test from "node:test";
import assert from "node:assert/strict";
import { finishLockNotice } from "./finish-lock.ts";

test("after Finish the editor banner says why editing stopped, not that the server is unreachable (D-02)", () => {
  for (const state of ["submitting", "submitted", "error", "closed"]) {
    const text = finishLockNotice(state);
    assert.doesNotMatch(text, /reach|reconnect|connected|server/i, `${state}: ${text}`);
    assert.match(text, /Editing is closed\.$/);
  }
  assert.equal(finishLockNotice("submitted"), "You finished this session. Editing is closed.");
  assert.equal(
    finishLockNotice("submitting"),
    "You are finishing this session. Editing is closed."
  );
  // A failed finish has not finished: the receipt offers the retry.
  assert.equal(finishLockNotice("error"), "You are finishing this session. Editing is closed.");
});
