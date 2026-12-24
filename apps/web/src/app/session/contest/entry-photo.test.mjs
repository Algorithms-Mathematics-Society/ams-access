import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// The function itself, as the contest page has it.
const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile("client.tsx", source, ts.ScriptTarget.Latest, true);
let found;
(function visit(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "captureAndUploadIdentityPhoto")
    found = node.getText(ast);
  ts.forEachChild(node, visit);
})(ast);
const compiled = ts.transpileModule(found, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function page({ on = true, frame = "frame", arrives = true } = {}) {
  const calls = { taken: 0, sent: [], good: 0, bad: [] };
  const deps = {
    cameraEnabledRef: { current: on },
    photoInFlightRef: { current: false },
    cameraVideoRef: { current: {} },
    sittingOverRef: { current: false },
    captureFrame: () => (calls.taken++, frame),
    uploadIdentityPhoto: async (...what) => (calls.sent.push(what), arrives),
    staffEvents: { good: () => calls.good++, bad: (_check, reason) => calls.bad.push(reason) },
  };
  const take = new Function(
    ...Object.keys(deps),
    `${compiled}; return captureAndUploadIdentityPhoto;`
  )(...Object.values(deps));
  return { calls, deps, take };
}

test("no photo is taken while the camera is off: on Linux it would be a real one", async () => {
  const { calls, take } = page({ on: false });
  for (const kind of ["entry", "interval", "exit"]) assert.equal(await take("s", kind, 1), false);
  assert.equal(calls.taken, 0);
  assert.deepEqual(calls.sent, []);
});

test("it says whether the photo arrived", async () => {
  const good = page();
  assert.equal(await good.take("s", "entry", 0), true);
  assert.deepEqual(good.calls.sent, [["s", "entry", "frame", 0]]);
  assert.equal(good.calls.good, 1);

  const lost = page({ arrives: false });
  assert.equal(await lost.take("s", "entry", 0), false);
  assert.deepEqual(lost.calls.bad, ["unknown"]);
  assert.equal(lost.deps.photoInFlightRef.current, false, "the next one can go out");

  const empty = page({ frame: null });
  assert.equal(await empty.take("s", "entry", 0), false);
  assert.deepEqual(empty.calls.bad, ["device_missing"]);
  assert.deepEqual(empty.calls.sent, []);
});
