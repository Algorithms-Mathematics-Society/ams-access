import test from "node:test";
import assert from "node:assert/strict";
import * as buffer from "./answer-buffer.ts";
import { DraftSync, answerWithin, serverFingerprint } from "./draft-sync.ts";

const SESSION = "s1";
const A = { id: "A" };
const WORK = { source: "three hours of work", language: "cpp", client_revision: 17 };

function device() {
  const entries = new Map();
  const disk = { full: false };
  const store = {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => {
      if (disk.full) throw new Error("QuotaExceededError");
      entries.set(key, String(value));
    },
    removeItem: (key) => entries.delete(key),
  };
  const sync = new DraftSync();
  return {
    disk,
    store,
    sync,
    /** What the room stores on every keystroke. */
    type: (text) =>
      buffer.write(store, SESSION, "A", {
        language: "cpp",
        files: [{ id: "A:main", name: "main.cpp", content: text }],
        activeFileId: "A:main",
        savedAtMs: 0,
        revision: sync.revisions.A ?? 0,
      }),
    open: (server) => sync.opening(store, SESSION, A, server),
    next: (skip) => sync.next(store, SESSION, A, buffer.read(store, SESSION, "A"), skip),
    met: (draft, here) => sync.met(store, SESSION, A, "main.cpp", draft, here),
    kept: () => buffer.readKept(store, SESSION, "A")?.files[0].content ?? null,
  };
}
/** What the server answers to this backup: it keeps the higher revision. */
const answerTo = (held, sent) =>
  sent.clientRevision > (held?.client_revision ?? -1)
    ? { source: sent.source, language: sent.language, client_revision: sent.clientRevision }
    : held;

test("nothing is sent until the server's list was read", () => {
  const d = device();
  d.open(null);
  d.type("starter");
  assert.equal(d.next(), null, "no answer was taken for an empty list");
  d.sync.listRead = true;
  assert.equal(d.next().source, "starter");
});

test("W-1: the answer to a backup shows work this device never saw: it is set aside first", () => {
  const d = device();
  d.open(null);
  d.sync.listRead = true;
  d.type("starter");
  const first = d.next();
  const held = answerTo(WORK, first);
  assert.equal(held, WORK, "the server refuses the lower revision silently");
  assert.equal(d.met(held, first.fingerprint), "set_aside");
  assert.equal(d.kept(), WORK.source);
  // Typing goes on above that copy, which is now safe on this device.
  d.type("starter x");
  assert.equal(d.next().clientRevision, 18);
  assert.equal(d.kept(), WORK.source);
});

test("W-1: a copy that cannot be set aside is not replaced, until there is room", () => {
  const d = device();
  d.open(null);
  d.sync.listRead = true;
  d.type("starter");
  const first = d.next();
  d.disk.full = true;
  assert.equal(d.met(WORK, first.fingerprint), "only_there");
  for (let i = 0; i < 30; i++) {
    d.type(`starter ${i}`);
    assert.equal(d.next(), null, "the only copy would be replaced");
  }
  d.disk.full = false;
  assert.equal(d.met(d.sync.onlyThere.A), "set_aside");
  assert.equal(d.kept(), WORK.source);
  d.type("more");
  assert.equal(d.next().source, "more");
});

test("the copy that was just sent, and one sent before, are known", () => {
  const d = device();
  d.open(null);
  d.sync.listRead = true;
  d.type("one");
  const lost = d.next();
  d.type("two");
  const second = d.next();
  // The reply to the first never came, and the second did not land.
  assert.equal(d.met(answerTo(null, lost), second.fingerprint), "known");
  assert.equal(d.kept(), null);
  const third = d.next();
  assert.equal(third.source, "two");
  assert.equal(d.met(answerTo(null, third), third.fingerprint), "known");
  assert.equal(d.next(), null, "the server has it");
  assert.equal(d.kept(), null);
});

test("a late list: this device's own backup is known, another computer's is set aside", () => {
  const own = device();
  own.open(null);
  own.sync.listRead = true;
  own.type("mine");
  own.met(answerTo(null, own.next()), "cpp\nmine");
  own.sync = new DraftSync();
  const again = new DraftSync();
  again.opening(own.store, SESSION, A, null);
  own.type("mine and more");
  assert.equal(
    again.met(
      own.store,
      SESSION,
      A,
      "main.cpp",
      { source: "mine", language: "cpp", client_revision: 1 },
      "cpp\nmine and more"
    ),
    "known"
  );
  assert.equal(own.kept(), null);

  const spare = device();
  spare.open(null);
  spare.type("starter");
  assert.equal(spare.met(WORK, "cpp\nstarter"), "set_aside");
  assert.equal(spare.kept(), WORK.source);
});

test("an empty draft on the server is not offered as code", () => {
  const d = device();
  d.open(null);
  assert.equal(d.met({ source: " \n", language: "cpp", client_revision: 3 }, "cpp\nx"), "known");
  assert.equal(d.kept(), null);
});

test("a copy that was discarded is not offered again", () => {
  const d = device();
  d.open(null);
  d.sync.listRead = true;
  d.type("starter");
  assert.equal(d.met(WORK, d.next().fingerprint), "set_aside");
  buffer.dropNewestKept(d.store, SESSION, "A");
  assert.equal(d.met(WORK, "cpp\nstarter"), "known");
  assert.equal(d.kept(), null);
});

test("a whole workspace is set aside with all its files", () => {
  const d = device();
  const question = { id: "A", multi_file_enabled: true };
  const draft = {
    source: "",
    source_files: [
      { path: "main.cpp", content: "int main(){}" },
      { path: "a.hpp", content: "// a" },
    ],
    entrypoint: "main.cpp",
    language: "cpp",
    client_revision: 4,
  };
  assert.equal(d.sync.met(d.store, SESSION, question, "main.cpp", draft, "x"), "set_aside");
  const kept = buffer.readKept(d.store, SESSION, "A");
  assert.deepEqual(
    kept.files.map((file) => file.name),
    ["main.cpp", "a.hpp"]
  );
  assert.equal(kept.entrypoint, "main.cpp");
  assert.notEqual(serverFingerprint(question, draft), serverFingerprint(A, draft));
});

test("no answer in time is null, and stops asking; an empty answer is an answer", async () => {
  assert.deepEqual(await answerWithin(async () => [], 1_000), []);
  assert.equal(await answerWithin(() => Promise.reject(new Error("503")), 1_000), null);
  let wanted;
  assert.equal(
    await answerWithin((asks) => {
      wanted = asks;
      assert.equal(asks(), true);
      return new Promise(() => {});
    }, 5),
    null
  );
  assert.equal(wanted(), false);
});

/** The server's one draft. `lost`: it stores the backup, and its answer never comes.
 * `away`: nothing arrives there. `refused`: it says no. */
function draftServer(d) {
  const server = { held: null, puts: [] };
  server.pass = (how = "answers", skip) => {
    const sent = d.next(skip);
    if (!sent) return null;
    server.puts.push([sent.source, sent.clientRevision]);
    if (how === "refused" || how === "away") return sent;
    server.held = answerTo(server.held, sent);
    if (how === "answers") d.met(server.held, sent.fingerprint);
    return sent;
  };
  return server;
}
test("back to the confirmed code after an answer was lost: it is sent once more, then quiet", () => {
  const d = device();
  d.open(null);
  d.sync.listRead = true;
  const server = draftServer(d);
  d.type("old");
  server.pass();
  d.type("new");
  server.pass("lost");
  assert.equal(server.held.source, "new");
  d.type("old");
  server.pass();
  assert.equal(server.held.source, "old", "the server has what the student has");
  for (let i = 0; i < 20; i++) assert.equal(server.pass(), null, "nothing more to send");
  assert.deepEqual(server.puts, [
    ["old", 1],
    ["new", 2],
    ["old", 3],
  ]);
});

test("without an answer the same backup goes again at its own revision, never a new one", () => {
  const d = device();
  d.open(null);
  d.sync.listRead = true;
  const server = draftServer(d);
  d.type("old");
  server.pass();
  d.type("new");
  server.pass("away");
  d.type("old");
  // One for each pass, as for any code that nobody has confirmed.
  for (let i = 0; i < 20; i++) assert.equal(server.pass("away").clientRevision, 3);
  server.pass("lost");
  assert.equal(server.pass().clientRevision, 3);
  assert.equal(server.pass(), null);
  assert.deepEqual(server.held, { source: "old", language: "cpp", client_revision: 3 });
});

test("a draft the server refused stays refused, and the code before it goes once at most", () => {
  const d = device();
  d.open(null);
  d.sync.listRead = true;
  const server = draftServer(d);
  d.type("old");
  server.pass();
  d.type("too large");
  const refused = server.pass("refused").fingerprint;
  for (let i = 0; i < 20; i++) assert.equal(server.pass("answers", refused), null);
  d.type("old");
  server.pass("answers", refused);
  assert.equal(server.pass("answers", refused), null, "at most once");
  assert.equal(server.held.source, "old");
  d.type("too large");
  assert.equal(server.pass("answers", refused), null, "not sent again");
});

test("a restart between the lost answer and the way back changes nothing", () => {
  for (const landed of [true, false]) {
    const before = device();
    before.open(null);
    before.sync.listRead = true;
    const server = draftServer(before);
    before.type("old");
    server.pass();
    before.type("new");
    server.pass(landed ? "lost" : "away");
    before.type("old");
    // The room opens again on the same computer and reads the list of drafts.
    const after = new DraftSync();
    const now = () => buffer.read(before.store, SESSION, "A");
    after.opening(before.store, SESSION, A, server.held);
    after.listRead = true;
    const sent = after.next(before.store, SESSION, A, now());
    if (landed) {
      assert.ok(sent.clientRevision > 2, "above the backup that landed");
      server.held = answerTo(server.held, sent);
      after.met(before.store, SESSION, A, "main.cpp", server.held, sent.fingerprint);
    } else assert.equal(sent, null, "the list shows that the server has it");
    assert.equal(server.held.source, "old");
    // Also when the list is read once more.
    after.met(before.store, SESSION, A, "main.cpp", server.held, "cpp\nold");
    for (let i = 0; i < 20; i++) assert.equal(after.next(before.store, SESSION, A, now()), null);
  }
});
