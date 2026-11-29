import test from "node:test";
import assert from "node:assert/strict";
import { signInFailureMessage } from "./auth-expired-message.ts";

test("a revoked login is not reported as an expired sign-in", () => {
  assert.equal(
    signInFailureMessage("This login has been revoked."),
    "Your login was revoked. Contact the organisers."
  );
  assert.equal(signInFailureMessage("Token expired"), "Your sign-in has expired.");
  assert.equal(signInFailureMessage(undefined), "Your sign-in has expired.");
  assert.equal(signInFailureMessage({ detail: "revoked" }), "Your sign-in has expired.");
});
