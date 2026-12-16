import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { classifyRunPollError } from "./run-poll-refusal.ts";

const http = (status) => Object.assign(new Error(`HTTP ${status}`), { status });

test("404 and 401 are definitive, everything else may still finish", () => {
  assert.equal(classifyRunPollError(http(404)), "gone");
  assert.equal(classifyRunPollError(http(401)), "auth");
  for (const e of [http(429), http(500), http(502), http(503), http(504), http(0)])
    assert.equal(classifyRunPollError(e), "transient", String(e.status));
  assert.equal(classifyRunPollError(new TypeError("Failed to fetch")), "transient");
  assert.equal(classifyRunPollError(new DOMException("timeout", "TimeoutError")), "transient");
  assert.equal(classifyRunPollError(null), "transient");
});

test("pollRun stops on a refusal and reuses the room's sign-in check", () => {
  const src = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  const body = src.slice(
    src.indexOf("async function pollRun("),
    src.indexOf("function recheckRun(")
  );
  assert.match(body, /classifyRunPollError\(/);
  assert.match(body, /authRefusedRef\.current\(/);
  assert.match(body, /signInCheckMessage\("Run", questions, unsavedOnDeviceRef\.current\)/);
  assert.match(body, /RUN_GONE_MESSAGE/);
  assert.match(src, /RUN_GONE_LABEL/);
});
