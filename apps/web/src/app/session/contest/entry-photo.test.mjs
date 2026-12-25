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
  const calls = { taken: 0, sent: [], good: 0, bad: [], held: [] };
  const deps = {
    cameraEnabledRef: { current: on },
    photoInFlightRef: { current: false },
    cameraVideoRef: { current: {} },
    sittingOverRef: { current: false },
    heldPhotosRef: { current: calls.held },
    holdPhoto: (held, photo) => held.push(photo),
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
  for (const kind of ["entry", "interval", "exit"]) assert.equal(await take("s", kind, 1), null);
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
  assert.equal(await empty.take("s", "entry", 0), null);
  assert.deepEqual(empty.calls.bad, ["device_missing"]);
  assert.deepEqual(empty.calls.sent, []);
});

test("an interval photo that did not arrive is kept, and only that one", async () => {
  const lost = page({ arrives: false });
  for (const kind of ["entry", "interval", "exit"]) await lost.take("s", kind, 7);
  assert.deepEqual(lost.calls.held, [{ session: "s", number: 7, image: "frame" }]);

  const good = page();
  await good.take("s", "interval", 7);
  const empty = page({ frame: null });
  await empty.take("s", "interval", 7);
  assert.deepEqual([good.calls.held, empty.calls.held], [[], []]);
});

test("the exit photo goes out beside one that is still under way", async () => {
  const { calls, deps, take } = page();
  deps.photoInFlightRef.current = true;
  assert.equal(await take("s", "interval", 3), null);
  assert.equal(await take("s", "exit", 4), true);
  assert.deepEqual(calls.sent, [["s", "exit", "frame", 4]]);
});

// The room takes the entry photo before its first heartbeat, so the start of the
// session has to come with the answer that lets the candidate in.
test("the entry photo's number comes from the session's start, known from the entry", () => {
  const entering = source.slice(
    source.indexOf("const enter = () =>"),
    source.indexOf("reply = session;")
  );
  assert.match(entering, /sessionStartedAtRef\.current = session\.started_at;/);
  assert.match(source, /firstPhotoNumber\(sessionStartedAtRef\.current, serverNow\(\)\)/);
});
