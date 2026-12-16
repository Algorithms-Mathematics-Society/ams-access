// Which copy of a candidate's work wins.
//
// There was a `writeLocalAnswerBuffer` that nothing ever read, while the UI
// promised "your work is saved locally". On restart the room restored from
// the server draft only, so anything the network had not accepted was gone,
// which is precisely the case the buffer existed for.
//
// The rule here is revision-ordered, not time-ordered, and that is the point:
// the buffer's timestamp comes from a clock the candidate controls, so
// trusting it would let a backdated buffer overwrite accepted work.

import test from "node:test";
import assert from "node:assert/strict";

import {
  activeContent,
  bufferKey,
  chooseRestore,
  clear,
  dropNewestKept,
  isBufferKey,
  isDraftKey,
  keep,
  noteConfirmed,
  noteSend,
  read,
  readKept,
  readRecords,
  recordFingerprint,
  serverIsOurs,
  swapKept,
  write,
} from "./answer-buffer.ts";

function makeStore(seed = {}) {
  const map = new Map(Object.entries(seed));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

const answer = (overrides = {}) => ({
  language: "cpp23",
  files: [{ id: "main", name: "main.cpp", content: "int main() {}" }],
  activeFileId: "main",
  savedAtMs: 1_700_000_000_000,
  revision: 4,
  ...overrides,
});

const draft = (overrides = {}) => ({
  source: "int main() {}",
  language: "cpp23",
  client_revision: 4,
  ...overrides,
});

// ── storage ───────────────────────────────────────────────────────────────

test("a buffer round-trips", () => {
  const store = makeStore();
  write(store, "sess", "A", answer());
  assert.deepEqual(read(store, "sess", "A"), answer());
});

test("buffers are scoped per session and per problem", () => {
  assert.notEqual(bufferKey("s1", "A"), bufferKey("s1", "B"));
  assert.notEqual(bufferKey("s1", "A"), bufferKey("s2", "A"));
});

test("clearing removes only that problem", () => {
  const store = makeStore();
  write(store, "sess", "A", answer());
  write(store, "sess", "B", answer());
  clear(store, "sess", "A");
  assert.equal(read(store, "sess", "A"), null);
  assert.notEqual(read(store, "sess", "B"), null);
});

test("a corrupt buffer reads as absent rather than throwing", () => {
  // Truncated by a crash mid-write, or hand-edited. It must not stop the room
  // from loading.
  const store = makeStore({ [bufferKey("sess", "A")]: "{not json" });
  assert.equal(read(store, "sess", "A"), null);
});

test("a buffer missing its files reads as absent", () => {
  const store = makeStore({ [bufferKey("sess", "A")]: JSON.stringify({ language: "cpp23" }) });
  assert.equal(read(store, "sess", "A"), null);
});

test("a store that throws does not propagate", () => {
  // Private mode, or a full quota. Typing must not stop.
  const hostile = {
    getItem() {
      throw new Error("nope");
    },
    setItem() {
      throw new Error("quota");
    },
    removeItem() {
      throw new Error("nope");
    },
  };
  assert.doesNotThrow(() => write(hostile, "s", "A", answer()));
  assert.equal(read(hostile, "s", "A"), null);
  assert.doesNotThrow(() => clear(hostile, "s", "A"));
});

test("the active tab's content is what gets compared", () => {
  const multi = answer({
    files: [
      { id: "main", name: "main.cpp", content: "primary" },
      { id: "scratch", name: "scratch.cpp", content: "notes" },
    ],
    activeFileId: "scratch",
  });
  assert.equal(activeContent(multi), "notes");
});

test("a missing active tab falls back to the first", () => {
  assert.equal(activeContent(answer({ activeFileId: "deleted" })), "int main() {}");
});

// ── which copy wins ───────────────────────────────────────────────────────

test("a buffer ahead of the server is unsaved work and wins", () => {
  // The case the whole module exists for: the network dropped, the candidate
  // kept typing, the app died.
  // The server holds the copy this device's buffer builds on (its records say
  // so); with nothing known, see "nothing known" below.
  assert.equal(
    chooseRestore(answer({ revision: 7 }), draft({ client_revision: 4 }), true),
    "buffer"
  );
});

test("a buffer behind the server is stale and loses", () => {
  // They worked on another machine, or the same draft was saved elsewhere.
  assert.equal(chooseRestore(answer({ revision: 2 }), draft({ client_revision: 5 })), "server");
});

test("identical content at the same revision announces nothing", () => {
  // The common case, a clean save. Telling the candidate their work was
  // "restored" every time they reopen a problem would make the message
  // meaningless when it matters.
  assert.equal(chooseRestore(answer(), draft()), "same");
});

// Model check D1: different content at the same revision is the write in
// flight only when the server's copy is this device's own; with nothing known
// it may be another device's newer copy, so the server's opens (the room keeps
// the buffer aside and offers it).
test("different content at the same revision: the buffer wins only over its own copy", () => {
  const buffered = answer({
    files: [{ id: "main", name: "main.cpp", content: "typed after the last save" }],
  });
  assert.equal(chooseRestore(buffered, draft(), true), "buffer");
  assert.equal(chooseRestore(buffered, draft()), "server");
});

// Two devices can hold the same revision (the counter is per candidate). At
// equal revision the buffer wins only when the server holds the copy this
// device's buffer builds on: what it sent at that revision, or what it
// restored. Otherwise the server copy came from elsewhere and wins.
test("at the same revision a server copy from another device wins", () => {
  const buffered = answer({
    files: [{ id: "main", name: "main.cpp", content: "typed after the last save" }],
  });
  assert.equal(chooseRestore(buffered, draft(), true), "buffer");
  assert.equal(chooseRestore(buffered, draft(), false), "server");
  // Identical content is still the clean case, whoever wrote it.
  assert.equal(chooseRestore(answer(), draft(), false), "same");
  // A buffer ahead proves only that this device tried to send (tester V18):
  // a server copy this device does not know wins; with nothing known, the old
  // revision order holds.
  assert.equal(
    chooseRestore(answer({ revision: 7 }), draft({ client_revision: 4 }), false),
    "server"
  );
  assert.equal(chooseRestore(answer({ revision: 7 }), draft({ client_revision: 4 }), null), "same");
  assert.equal(
    chooseRestore(answer({ revision: 7 }), draft({ client_revision: 4 }), true),
    "buffer"
  );
  // Nothing known (model check D1): different code ahead opens the server's
  // copy (the room offers the buffer); identical code is the same copy.
  const ahead = answer({
    revision: 7,
    files: [{ id: "main", name: "main.cpp", content: "typed after the last save" }],
  });
  assert.equal(chooseRestore(ahead, draft({ client_revision: 4 }), null), "server");
  assert.equal(chooseRestore(ahead, draft({ client_revision: 4 })), "server", "null by default");
  assert.equal(chooseRestore(ahead, draft({ client_revision: 4 }), true), "buffer");
  assert.equal(chooseRestore(ahead, draft({ client_revision: 4 }), false), "server");
});

test("the records say whether the server's copy at its revision is this device's own", () => {
  const store = makeStore();
  assert.deepEqual(readRecords(store, "s", "A"), {});
  assert.equal(serverIsOurs({}, 4, "cpp\nx"), null, "no record: as before");
  noteConfirmed(store, "s", "A", { revision: 4, fingerprint: "cpp\nC4" });
  noteSend(store, "s", "A", { revision: 5, fingerprint: "cpp\nC5" });
  const records = readRecords(store, "s", "A");
  assert.equal(serverIsOurs(records, 4, "cpp\nC4"), true, "the confirmed copy");
  assert.equal(serverIsOurs(records, 5, "cpp\nC5"), true, "the copy in flight landed");
  assert.equal(serverIsOurs(records, 5, "cpp\nother"), false, "another device wrote 5");
  assert.equal(serverIsOurs(records, 4, "cpp\nother"), false);
  assert.equal(serverIsOurs(records, 6, "cpp\nother"), false, "above every copy known: foreign");
  // Only sends above the server's revision, which never landed: nothing known.
  assert.equal(serverIsOurs({ sent: [{ revision: 5, fingerprint: "x" }] }, 4, "cpp\ny"), null);
  // Older records with a single in-flight copy are still read.
  store.setItem(
    "ams_contest_answer_records:s:C",
    JSON.stringify({ inFlight: { revision: 3, fingerprint: "f" } })
  );
  assert.deepEqual(readRecords(store, "s", "C"), {
    sent: [{ revision: 3, fingerprint: recordFingerprint("f") }],
  });
  // A reply confirms and clears the copy in flight.
  noteConfirmed(store, "s", "A", { revision: 5, fingerprint: "cpp\nC5" });
  // Records keep a hash of the fingerprint, not the code.
  assert.deepEqual(readRecords(store, "s", "A"), {
    confirmed: { revision: 5, fingerprint: recordFingerprint("cpp\nC5") },
  });
  store.setItem("ams_contest_answer_records:s:B", "{broken");
  assert.deepEqual(readRecords(store, "s", "B"), {});
  store.setItem("ams_contest_answer_records:s:B", JSON.stringify({ confirmed: { revision: "4" } }));
  assert.deepEqual(readRecords(store, "s", "B"), {});
});

test("code kept aside is work, and clearing a problem's buffer clears its whole family", () => {
  const store = makeStore();
  write(store, "s", "A", answer());
  keep(store, "s", "A", answer({ files: [{ id: "main", name: "main.cpp", content: "kept" }] }));
  noteConfirmed(store, "s", "A", { revision: 4, fingerprint: "x" });
  assert.equal(readKept(store, "s", "A").files[0].content, "kept");
  for (const key of store._map.keys()) assert.equal(isDraftKey(key), true, key);
  assert.equal(isBufferKey("ams_contest_answer_kept:s:A"), true);
  assert.equal(isBufferKey("ams_contest_answer_records:s:A"), false);
  assert.equal(isDraftKey("ams_display_name"), false);
  clear(store, "s", "A");
  assert.equal(store._map.size, 0);
});

test("a backdated buffer cannot overwrite accepted work", () => {
  // Timestamps come from a clock the candidate controls, so they are not used
  // to break ties. A far-future `savedAtMs` behind on revision still loses.
  const backdated = answer({ revision: 1, savedAtMs: 9_999_999_999_999 });
  assert.equal(chooseRestore(backdated, draft({ client_revision: 3 })), "server");
});

test("no buffer falls back to the server", () => {
  assert.equal(chooseRestore(null, draft()), "server");
});

test("no server draft uses whatever is local", () => {
  // First problem opened after an offline start.
  assert.equal(chooseRestore(answer(), null), "buffer");
});

test("neither copy is an empty editor, not an error", () => {
  assert.equal(chooseRestore(null, null), "none");
});

const kept = (content) =>
  answer({ files: [{ id: "main", name: "main.cpp", content }], activeFileId: "main" });
const keptTexts = (store) => {
  const raw = JSON.parse(store.getItem("ams_contest_answer_kept:s:A") ?? "null");
  return (raw?.copies ?? []).map((copy) => copy.files[0].content);
};

// Review of 39743e4: keeping code identical to an older kept copy left it in
// its old slot, the next one dropped, though it was the latest kept.
test("keeping code already kept moves it to the front", () => {
  const store = makeStore();
  for (const text of ["X", "K2", "K3"]) keep(store, "s", "A", kept(text));
  keep(store, "s", "A", kept("X"));
  assert.deepEqual(keptTexts(store), ["X", "K3", "K2"]);
  keep(store, "s", "A", kept("Y"));
  assert.deepEqual(keptTexts(store), ["Y", "X", "K3"]);
});

// `droppedOldest` stayed set for ever. It describes the latest change only.
test("the oldest-dropped mark lasts until the next change of the list", () => {
  const store = makeStore();
  for (const text of ["K1", "K2", "K3", "K4"]) keep(store, "s", "A", kept(text));
  assert.equal(readKept(store, "s", "A").droppedOldest, true);
  dropNewestKept(store, "s", "A");
  assert.equal(readKept(store, "s", "A").droppedOldest, undefined);
  keep(store, "s", "A", kept("K5"));
  keep(store, "s", "A", kept("K6"));
  assert.equal(readKept(store, "s", "A").droppedOldest, true);
  keep(store, "s", "A", kept("K5"));
  assert.equal(readKept(store, "s", "A").droppedOldest, undefined);
  keep(store, "s", "A", kept("K7"));
  assert.equal(readKept(store, "s", "A").droppedOldest, true);
  swapKept(store, "s", "A", kept("editor"), () => true);
  assert.equal(readKept(store, "s", "A").droppedOldest, undefined);
});

// Mutant A15: a swap takes the restored copy off the list, and offers the
// editor's code first.
test("a swap leaves the restored copy off the kept list", () => {
  const store = makeStore();
  for (const text of ["K1", "K2"]) keep(store, "s", "A", kept(text));
  const restored = swapKept(store, "s", "A", kept("editor"), () => true);
  assert.equal(restored.files[0].content, "K2");
  assert.deepEqual(keptTexts(store), ["editor", "K1"]);
});

// A Restore of a copy held only in memory keeps the editor's code without
// dropping a stored copy (`keep` with mayDrop false).
test("keep without dropping refuses a full list and changes nothing", () => {
  const store = makeStore();
  for (const text of ["K1", "K2", "K3"]) keep(store, "s", "A", kept(text));
  assert.equal(keep(store, "s", "A", kept("E"), false), false);
  assert.deepEqual(keptTexts(store), ["K3", "K2", "K1"]);
  assert.equal(keep(store, "s", "A", kept("K1"), false), true, "already kept: no growth");
  assert.deepEqual(keptTexts(store), ["K1", "K3", "K2"]);
});
