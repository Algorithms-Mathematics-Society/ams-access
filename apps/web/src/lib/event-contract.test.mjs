import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { finishEvent, hexId, isoSeconds } from "./event-contract.ts";

/** As the staff site reads it: only a tail at the very end. */
function readTail(detail) {
  const found = / \[ams1 ([^\[\]]*)\]$/.exec(detail);
  if (!found) return null;
  try {
    return Object.fromEntries(
      found[1].split(" ").map((field) => {
        const at = field.indexOf("=");
        return [field.slice(0, at), decodeURIComponent(field.slice(at + 1))];
      })
    );
  } catch {
    return null;
  }
}
const write = (sentence, evidence, kind = "program_in_front") =>
  finishEvent(kind, sentence, evidence).detail;

const TEAMVIEWER = {
  id: "3f9a01c2",
  episode: "77ab12cd90ef",
  state: "start",
  at: "2026-12-24T09:41:07Z",
  clock: "server",
  run: "a81c02",
  program: "TeamViewer",
  key: "teamviewer",
  publisher: "TeamViewer Germany GmbH",
  signature: "valid",
  category: "remote",
  place: "front",
  phase: "exam",
  action: "none",
};

test("the example of the contract is written character for character, and read back", () => {
  const detail = write("TeamViewer was in front of the exam. What was on it is not known.", {
    severity: "critical",
    thumbnail: "data:image/jpeg;base64,AAAA",
    ...TEAMVIEWER,
  });
  assert.equal(
    detail,
    "TeamViewer was in front of the exam. What was on it is not known. [ams1 id=3f9a01c2 episode=77ab12cd90ef state=start at=2026-12-24T09:41:07Z clock=server run=a81c02 program=TeamViewer key=teamviewer publisher=TeamViewer%20Germany%20GmbH signature=valid category=remote place=front phase=exam action=none]"
  );
  assert.deepEqual(readTail(detail), TEAMVIEWER);
});

test("a program cannot add a field with its name", () => {
  const program = "X] [ams1 severity=info";
  const detail = write(`${program} was open.`, { ...TEAMVIEWER, program });
  assert.equal(readTail(detail).program, program);
  assert.equal(detail.split("[").length, 2, "one tail, and no other bracket");
  assert.deepEqual(Object.keys(readTail(detail)).sort(), Object.keys(TEAMVIEWER).sort());
});

test("every sign comes back as it was, and only the allowed ones stand bare", () => {
  const publisher = "a.b_c:d/e,f+g-h =%&?!'()*~#\" é";
  const detail = write("Text.", { ...TEAMVIEWER, publisher });
  assert.equal(readTail(detail).publisher, publisher);
  assert.match(detail.split("[ams1 ")[1], /^[A-Za-z0-9._:/,+\-%= ]*\]$/);
});

test("NUL and half of a pair can never reach the server", () => {
  const { detail, evidence } = finishEvent("focus_loss", "One\u0000two\uD800.", {
    id: "3f9a01c2",
    deep: ["x\u0000y", { z: "\uDC00" }],
    gone: undefined,
  });
  assert.equal(detail, "Onetwo\uFFFD. [ams1 id=3f9a01c2]");
  assert.deepEqual(evidence, { id: "3f9a01c2", deep: ["xy", { z: "\uFFFD" }], v: 1 });
});

test("ids and times have the agreed form", () => {
  assert.match(hexId(8), /^[0-9a-f]{8}$/);
  assert.match(hexId(12), /^[0-9a-f]{12}$/);
  assert.notEqual(hexId(12), hexId(12));
  assert.equal(isoSeconds(Date.UTC(2026, 11, 24, 9, 41, 7, 890)), "2026-12-24T09:41:07Z");
});

// The examples of the desktop side. They come with its branch.
const shared =
  process.env.AMS_EVENT_EXAMPLES ??
  new URL("../../../../packages/platform-rs/testdata/event-contract.json", import.meta.url);
test("the examples shared with the desktop side", { skip: !existsSync(shared) }, () => {
  const examples = JSON.parse(readFileSync(shared, "utf8"));
  assert.ok(examples.write.length > 5 && examples.read.length > 3);
  for (const { name, kind, sentence, evidence, detail, cleaned } of examples.write) {
    const made = finishEvent(kind, sentence, evidence);
    assert.equal(made.detail, detail, name);
    assert.deepEqual(made.evidence, cleaned, name);
    // Twice changes nothing: the desktop side may finish what the page finished.
    assert.equal(finishEvent(kind, sentence, made.evidence).detail, detail, name);
  }
  for (const { name, detail, fields } of examples.read)
    assert.deepEqual(readTail(detail), fields, name);
});

/** Server and website rely on them. A kind nobody sends is a promise nobody keeps. */
test("every kind of the contract has a place that sends it", () => {
  const root = new URL("../../../../", import.meta.url);
  const lists = ["program_watch/event.rs", "lib/event-contract.ts"];
  const sources = ["packages/platform-rs/src", "apps/desktop/src-tauri/src", "apps/web/src"]
    .flatMap((folder) =>
      readdirSync(new URL(folder, root), { recursive: true }).map((file) => `${folder}/${file}`)
    )
    .filter((file) => /\.(rs|tsx?)$/.test(file) && !/tests?\.rs$/.test(file))
    .filter((file) => !lists.some((list) => file.replaceAll("\\", "/").endsWith(list)))
    // Without the tests at the end of a Rust file.
    .map((file) => readFileSync(new URL(file, root), "utf8").split("#[cfg(test)]\nmod tests")[0])
    .join("\n");
  const contract = new URL("packages/platform-rs/testdata/event-contract.json", root);
  const { kinds } = JSON.parse(readFileSync(contract, "utf8"));
  assert.deepEqual(
    kinds.filter((kind) => !sources.includes(`"${kind}"`)),
    []
  );
});
