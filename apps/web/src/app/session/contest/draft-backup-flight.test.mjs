import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as draftWorkspace from "./draft-workspace.ts";
import * as answerBuffer from "./answer-buffer.ts";
import { clearSettledDrafts } from "./settled-drafts.ts";
import { DraftSync } from "./draft-sync.ts";
import * as api from "../../../lib/proctor-api.ts";
const { stopsDraftBackup } = draftWorkspace;
// Records keep a hash of the fingerprint (see `recordFingerprint`).
const fp = (fingerprint) => answerBuffer.recordFingerprint(fingerprint);
const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const start = source.indexOf(
  "  useEffect(() => {",
  source.indexOf("// Background backup of the device buffer")
);
const end = source.indexOf("  // Flush the moment", start);
const code = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function harness() {
  let tick,
    cleanup,
    resolve,
    reject,
    calls = 0;
  const context = {
    sessionId: "s1",
    questions: [{ id: "p1" }],
    DRAFT_BACKUP_MS: 30000,
    draftBackupFlightRef: { current: false },
    draftBackupPassRef: { current: Promise.resolve() },
    lastDraftSaveRef: { current: null },
    exitInFlightRef: { current: false },
    draftSync: Object.assign(new DraftSync(), { listRead: true }),
    MISSED_LIST_MS: 10_000,
    jittered: (ms) => ms,
    clearTimeout: () => {},
    mainFileName: (question) => `${question.id}.cpp`,
    offerKeptDraft: () => {},
    heldDraftsRef: { current: new Set() },
    unsavedOnDeviceRef: { current: [] },
    localStorage: { getItem: () => null, setItem: () => {} },
    readAnswerBuffer: () => ({
      language: "cpp",
      files: [{ id: "p1:main", name: "p1.cpp", content: "draft" }],
      activeFileId: "p1:main",
      revision: 9,
    }),
    saveDraft: () => {
      calls++;
      return new Promise((a, b) => {
        resolve = a;
        reject = b;
      });
    },
    ProctorApiError: ApiError,
    stopsDraftBackup,
    skipsDraftBackup: draftWorkspace.skipsDraftBackup,
    useEffect: (f) => {
      cleanup = f();
    },
    repeatInSlot: (_session, _period, f) => {
      tick = f;
      return () => {};
    },
  };
  const mount = () => vm.runInNewContext(code, context);
  mount();
  return {
    context,
    mount,
    tick: () => tick(),
    stop: () => cleanup(),
    calls: () => calls,
    resolve: () => resolve({ source: "draft", language: "cpp", client_revision: 1 }),
    reject: (status = 409) => reject(new ApiError(status)),
  };
}
test("slow backups stay single-flight across ticks and effect replacement", async () => {
  const h = harness();
  h.tick();
  h.tick();
  assert.equal(h.calls(), 1);
  h.stop();
  h.mount();
  h.tick();
  assert.equal(h.calls(), 1);
  h.resolve();
  await flush();
  // The old effect's reply is not applied; the room keeps only the revision
  // it raised when the PUT went out (B-13).
  assert.deepEqual(h.context.draftSync.server, {});
  assert.deepEqual(h.context.draftSync.revisions, { p1: 1 });
  h.tick();
  assert.equal(h.calls(), 2);
  h.resolve();
  await flush();
  assert.equal(h.context.draftSync.server.p1, "cpp\ndraft");
  assert.equal(h.context.draftSync.revisions.p1, 2);
});
test("a failed old backup cannot disable the new session's backups", async () => {
  const h = harness();
  h.tick();
  h.stop();
  h.reject();
  await flush();
  assert.equal(h.context.draftSync.closed, false);
  assert.equal(h.context.draftBackupFlightRef.current, false);
});
test("a current permanent failure still stops backups", async () => {
  const h = harness();
  h.tick();
  h.reject();
  await flush();
  assert.equal(h.context.draftSync.closed, true);
  h.tick();
  assert.equal(h.calls(), 1);
});
test("the next backup sends the draft after a transient network failure", async () => {
  const h = harness();
  h.tick();
  h.reject(0);
  await flush();
  assert.equal(h.context.draftSync.closed, false);
  h.tick();
  assert.equal(h.calls(), 2);
  h.resolve();
  await flush();
  assert.equal(h.context.draftSync.server.p1, "cpp\ndraft");
});

// B-13: the real effect with the real buffer and backup modules, several
// problems, and one PUT per call that the test settles by hand.
function room(labels, store = new Map()) {
  const puts = [];
  let tick;
  const context = {
    sessionId: "s1",
    questions: labels.map((id) => ({ id })),
    DRAFT_BACKUP_MS: 45000,
    draftBackupFlightRef: { current: false },
    draftBackupPassRef: { current: Promise.resolve() },
    lastDraftSaveRef: { current: null },
    exitInFlightRef: { current: false },
    draftSync: Object.assign(new DraftSync(), { listRead: true }),
    MISSED_LIST_MS: 10_000,
    jittered: (ms) => ms,
    clearTimeout: () => {},
    mainFileName: (question) => `${question.id}.cpp`,
    offerKeptDraft: () => {},
    heldDraftsRef: { current: new Set() },
    unsavedOnDeviceRef: { current: [] },
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    readAnswerBuffer: answerBuffer.read,
    saveDraft: (_session, label, body) =>
      new Promise((resolve, reject) => puts.push({ label, body, resolve, reject })),
    ProctorApiError: ApiError,
    stopsDraftBackup,
    skipsDraftBackup: draftWorkspace.skipsDraftBackup,
    useEffect: (f) => void f(),
    repeatInSlot: (_session, _period, f) => {
      tick = f;
      return () => {};
    },
  };
  vm.runInNewContext(code, context);
  // What `writeLocalAnswerBuffer` does on every keystroke: the text, written
  // against the revision the room currently holds.
  const type = (label, text) =>
    answerBuffer.write(context.localStorage, "s1", label, {
      language: "cpp",
      files: [{ id: `${label}:main`, name: `${label}.cpp`, content: text }],
      activeFileId: `${label}:main`,
      savedAtMs: 0,
      revision: context.draftSync.revisions[label] ?? 0,
    });
  // The room's restore (client.tsx): the real per-problem function, for every
  // problem on the paper, with the fingerprints the room computes.
  const restore = (servers) => {
    const opened = {};
    for (const label of labels) {
      const server = servers[label] ?? null;
      const { buffered, fingerprint } = context.draftSync.opening(
        context.localStorage,
        "s1",
        { id: label },
        server
      );
      const result = draftWorkspace.restoreProblem(
        context.localStorage,
        "s1",
        label,
        `${label}.cpp`,
        buffered,
        server,
        fingerprint
      );
      if (result.held) context.heldDraftsRef.current.add(label);
      opened[label] = result;
    }
    return opened;
  };
  return {
    context,
    puts,
    type,
    restore,
    tick: () => tick(),
    buffer: (label) => answerBuffer.read(context.localStorage, "s1", label),
  };
}

test("text typed while a backup is in flight still wins the restore after a crash", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "int main(){ret");
  r.tick();
  await flush();
  assert.equal(r.puts[0].body.clientRevision, 5);
  r.type("A", "int main(){return 0;}"); // during the round trip
  const server = { source: "int main(){ret", language: "cpp", client_revision: 5 };
  r.puts[0].resolve(server);
  await flush();
  // No keystroke follows; the app dies here. This is what the next start reads.
  assert.equal(r.buffer("A").files[0].content, "int main(){return 0;}");
  assert.equal(
    answerBuffer.chooseRestore(r.buffer("A"), server, serverIsOurs(r, "A", server)),
    "buffer"
  );
});

test("a backup answered with another device's newer copy leaves the buffer's revision alone", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "mine");
  r.tick();
  await flush();
  const other = { source: "from the spare machine", language: "cpp", client_revision: 9 };
  r.puts[0].resolve(other);
  await flush();
  assert.equal(r.buffer("A").revision, 4);
  assert.equal(
    answerBuffer.chooseRestore(r.buffer("A"), other, serverIsOurs(r, "A", other)),
    "server"
  );
});

test("a draft the server refuses does not stop the other problems being backed up", async () => {
  const r = room(["A", "B", "C"]);
  for (const label of ["A", "B", "C"]) r.type(label, `code for ${label}`);
  r.tick();
  await flush();
  assert.equal(r.puts[0].label, "A");
  r.puts[0].reject(new ApiError(422)); // over the server's draft size limit
  await flush();
  assert.deepEqual(
    r.puts.map((put) => put.label),
    ["A", "B"],
    "B was not sent in the tick where A was refused"
  );
  r.puts[1].resolve({ source: "code for B", language: "cpp", client_revision: 1 });
  await flush();
  assert.equal(r.puts[2].label, "C");
  // A network failure still ends the tick: the server is not reachable.
  r.puts[2].reject(new ApiError(0));
  await flush();
  assert.equal(r.context.draftBackupFlightRef.current, false);
  assert.equal(r.context.draftSync.closed, false);
});

test("a 409 about one problem's files leaves the other backups running, a closed session does not", async () => {
  const r = room(["A", "B", "C"]);
  for (const label of ["A", "B", "C"]) r.type(label, `code for ${label}`);
  r.tick();
  await flush();
  r.puts[0].reject(
    new ApiError(
      409,
      "this draft contains multiple files; use an app that preserves the complete workspace"
    )
  );
  await flush();
  assert.equal(r.puts[1]?.label, "B");
  assert.equal(r.context.draftSync.closed, false);
  r.puts[1].reject(new ApiError(409, "session is no longer accepting drafts"));
  await flush();
  assert.equal(r.puts.length, 2);
  assert.equal(r.context.draftSync.closed, true);
});

// B-13 follow-up: the room's revision is raised to the sent one before the
// PUT goes out, so every keystroke after the send is stored at least at the
// revision the server may already hold, whatever becomes of the reply.
// What the room's restore decides: the buffer, the server copy, and whether
// that server copy is the one this device's buffer builds on.
const serverIsOurs = (r, label, server) =>
  answerBuffer.serverIsOurs(
    answerBuffer.readRecords(r.context.localStorage, "s1", label),
    server.client_revision,
    `${server.language}\n${server.source}`
  );
function restoredText(r, label, server) {
  const choice = answerBuffer.chooseRestore(
    r.buffer(label),
    server,
    serverIsOurs(r, label, server)
  );
  return choice === "server" ? server.source : r.buffer(label).files[0].content;
}

test("a backup whose reply is lost still restores the text typed after it", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "v1");
  r.tick();
  await flush();
  assert.equal(r.puts[0].body.clientRevision, 5);
  r.type("A", "v2");
  // The server committed revision 5; the reply never arrived (8 s timeout).
  r.puts[0].reject(new ApiError(0));
  await flush();
  const server = { source: "v1", language: "cpp", client_revision: 5 };
  assert.equal(restoredText(r, "A", server), "v2");
  // The next tick sends above what the server may hold, so it is taken.
  r.tick();
  await flush();
  assert.equal(r.puts[1].body.source, "v2");
  assert.equal(r.puts[1].body.clientRevision > 5, true);
});

test("a backup whose reply is an error still restores the text typed after it", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  // As the room's restore records it: it opened the server's v0 at 4. Without
  // that record the server's 4 is a revision this device knows nothing of.
  answerBuffer.noteConfirmed(r.context.localStorage, "s1", "A", {
    revision: 4,
    fingerprint: "cpp\nv0",
  });
  r.type("A", "v1");
  r.tick();
  await flush();
  r.type("A", "v2");
  // A proxy error after the server had already committed revision 5.
  r.puts[0].reject(new ApiError(502));
  await flush();
  assert.equal(restoredText(r, "A", { source: "v1", language: "cpp", client_revision: 5 }), "v2");
  assert.equal(restoredText(r, "A", { source: "v0", language: "cpp", client_revision: 4 }), "v2");
});

test("a slow backup reply with typing in between still restores the newest text", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "v1");
  r.tick();
  await flush();
  r.type("A", "v2");
  r.type("A", "v3");
  const server = { source: "v1", language: "cpp", client_revision: 5 };
  r.puts[0].resolve(server);
  await flush();
  assert.equal(restoredText(r, "A", server), "v3");
});

test("a plain successful backup restores the newest text before and after the next keystroke", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "v1");
  r.tick();
  await flush();
  const server = { source: "v1", language: "cpp", client_revision: 5 };
  r.puts[0].resolve(server);
  await flush();
  assert.equal(r.context.draftSync.revisions.A, 5);
  assert.equal(restoredText(r, "A", server), "v1");
  r.type("A", "v2");
  assert.equal(restoredText(r, "A", server), "v2");
});

test("a draft refused for its size is not sent again until it changes", async () => {
  const r = room(["A"]);
  r.type("A", "huge");
  r.tick();
  await flush();
  r.puts[0].reject(new ApiError(422));
  await flush();
  r.tick();
  await flush();
  assert.equal(r.puts.length, 1, "the same refused draft was uploaded again");
  r.type("A", "smaller");
  r.tick();
  await flush();
  assert.equal(r.puts.length, 2);
  assert.equal(r.puts[1].body.source, "smaller");
});

test("only a refusal of that one draft is skipped", () => {
  const { skipsDraftBackup } = draftWorkspace;
  for (const status of [400, 404, 413, 422]) assert.equal(skipsDraftBackup(status), true);
  for (const status of [0, 401, 403, 408, 409, 426, 429, 500, 502, 503])
    assert.equal(skipsDraftBackup(status), false);
});

// Review follow-up to B-13. The revision counter is per candidate, not per
// device, so two devices can hold the same revision. Server at 4; device A's
// PUT at 5 never lands and the candidate keeps typing on A; on device B, which
// restored 4, newer code is written and backed up at 5; back on A, the
// server's 5 is B's copy, not A's, so it must win.
test("a backup from another device at the same revision wins over this device's failed one", async () => {
  const a = room(["A"]);
  a.context.draftSync.revisions.A = 4;
  a.type("A", "A old");
  a.tick();
  await flush();
  assert.equal(a.puts[0].body.clientRevision, 5);
  a.puts[0].reject(new ApiError(0)); // never reached the server
  await flush();
  a.type("A", "A typed before the move");
  const b = room(["A"]);
  b.context.draftSync.revisions.A = 4;
  b.type("A", "B newer code");
  b.tick();
  await flush();
  assert.equal(b.puts[0].body.clientRevision, 5);
  const server = { source: "B newer code", language: "cpp", client_revision: 5 };
  assert.equal(
    answerBuffer.chooseRestore(a.buffer("A"), server, serverIsOurs(a, "A", server)),
    "server"
  );
  // B itself, had it survived with more typing, keeps its own text.
  b.type("A", "B newer code, and more");
  assert.equal(restoredText(b, "A", server), "B newer code, and more");
});

// Review blocker on 0c4d255: one device, no other. The server holds this
// device's own C4 at revision 4; C5 is typed; the backup PUT at 5 fails; the
// app restarts with no further keystroke. Buffer and server are both at 4 and
// differ: the server copy is this device's confirmed C4, so the buffer (C5)
// must win.
for (const [name, failure] of [
  ["network failure", 0],
  ["the server refused the draft", 422],
])
  test(`one device: a failed backup and a restart keep the newer buffer (${name})`, async () => {
    const r = room(["A"]);
    r.context.draftSync.revisions.A = 4;
    // As the room's restore records it: it opened the server's C4 at 4.
    answerBuffer.noteConfirmed(r.context.localStorage, "s1", "A", {
      revision: 4,
      fingerprint: "cpp\nC4",
    });
    r.context.draftSync.server.A = "cpp\nC4";
    r.type("A", "C5 newest typed text");
    r.tick();
    await flush();
    assert.equal(r.puts[0].body.clientRevision, 5);
    r.puts[0].reject(new ApiError(failure));
    await flush();
    const server = { source: "C4", language: "cpp", client_revision: 4 };
    assert.equal(r.buffer("A").revision, 4);
    assert.equal(restoredText(r, "A", server), "C5 newest typed text");
  });

test("A typed more after a failed backup and B also wrote: B's copy opens, A's text is kept aside", async () => {
  const a = room(["A"]);
  a.context.draftSync.revisions.A = 4;
  answerBuffer.noteConfirmed(a.context.localStorage, "s1", "A", {
    revision: 4,
    fingerprint: "cpp\nS4",
  });
  a.type("A", "A first");
  a.tick();
  await flush();
  a.puts[0].reject(new ApiError(0));
  await flush();
  a.type("A", "A first, and more");
  const server = { source: "B newer", language: "cpp", client_revision: 5 };
  const ours = serverIsOurs(a, "A", server);
  assert.equal(ours, false);
  const opened = draftWorkspace.restoreDraftWorkspace("A", "A.cpp", a.buffer("A"), server, ours);
  assert.equal(opened.files[0].content, "B newer");
  assert.equal(opened.superseded, true, "A's text must be offered back, not dropped");
});

// Model check D1: with no record a differing tie cannot tell this device's
// unsent typing from another device's newer copy, so the server's copy opens
// and the room offers the buffer back as kept code (see the D1 tests below).
test("an older app's buffer with no record: a differing tie opens the server's copy", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "typed on the old version");
  const server = { source: "server copy", language: "cpp", client_revision: 4 };
  assert.equal(serverIsOurs(r, "A", server), null);
  assert.equal(restoredText(r, "A", server), "server copy");
});

test("a successful backup becomes the confirmed copy and clears the one in flight", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "v1");
  r.tick();
  await flush();
  assert.deepEqual(answerBuffer.readRecords(r.context.localStorage, "s1", "A").sent, [
    { revision: 5, fingerprint: fp("cpp\nv1") },
  ]);
  r.puts[0].resolve({ source: "v1", language: "cpp", client_revision: 5 });
  await flush();
  assert.deepEqual(answerBuffer.readRecords(r.context.localStorage, "s1", "A"), {
    confirmed: { revision: 5, fingerprint: fp("cpp\nv1") },
  });
});

// Review F1 on 8dfefa4. Device A backed up problem B at revision 3; on device
// D newer B code was saved at 5. Back on A, the restore opens D's copy for B,
// a problem not on screen. A's stale buffer for B must not be backed up over it.
test("a newer server copy opened for a problem not on screen is not overwritten by the stale buffer", async () => {
  const a = room(["A", "B"]);
  a.context.draftSync.revisions.B = 2;
  a.type("B", "B old from device A");
  a.tick();
  await flush();
  a.puts[0].resolve({ source: "B old from device A", language: "cpp", client_revision: 3 });
  await flush();
  const opened = a.restore({
    B: { source: "B newest from device D", language: "cpp", client_revision: 5 },
  });
  assert.equal(opened.B.workspace.files[0].content, "B newest from device D");
  // The buffer now holds what opened, at the server's revision.
  assert.equal(a.buffer("B").files[0].content, "B newest from device D");
  assert.equal(a.buffer("B").revision, 5);
  assert.equal(
    answerBuffer.readKept(a.context.localStorage, "s1", "B").files[0].content,
    "B old from device A"
  );
  a.tick();
  await flush();
  assert.deepEqual(
    a.puts.slice(1).map((put) => put.label),
    [],
    "the backup sent the stale buffer over the newer copy"
  );
});

test("the backup never sends a buffer older than the copy the server is known to hold", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 2;
  r.type("A", "stale text at 2");
  answerBuffer.noteConfirmed(r.context.localStorage, "s1", "A", {
    revision: 5,
    fingerprint: "cpp\nnewer",
  });
  r.context.draftSync.server.A = "cpp\nnewer";
  r.tick();
  await flush();
  assert.equal(r.puts.length, 0);
});

test("a restore of five problems rewrites every opened buffer and backs up only the newer ones", async () => {
  const labels = ["A", "B", "C", "D", "E"];
  const r = room(labels);
  // This device's buffers: A ahead of the server, B behind, C equal and the
  // same, D tied with another device's copy, E with no server copy.
  const at = (label, revision, text) => {
    r.context.draftSync.revisions[label] = revision;
    r.type(label, text);
  };
  at("A", 6, "A device newer");
  // As the room records it: it opened the server's copy at 5, and A's send at
  // 6 never landed.
  answerBuffer.noteConfirmed(r.context.localStorage, "s1", "A", {
    revision: 5,
    fingerprint: "cpp\nA server",
  });
  answerBuffer.noteSend(r.context.localStorage, "s1", "A", {
    revision: 6,
    fingerprint: "cpp\nA device newer",
  });
  at("B", 2, "B device older");
  at("C", 4, "C same");
  at("D", 5, "D device");
  answerBuffer.noteSend(r.context.localStorage, "s1", "D", {
    revision: 5,
    fingerprint: "cpp\nD device",
  });
  at("E", 1, "E only here");
  const servers = {
    A: { source: "A server", language: "cpp", client_revision: 5 },
    B: { source: "B server newer", language: "cpp", client_revision: 4 },
    C: { source: "C same", language: "cpp", client_revision: 4 },
    D: { source: "D other device", language: "cpp", client_revision: 5 },
  };
  const opened = r.restore(servers);
  const text = (label) => opened[label].workspace.files[0].content;
  assert.deepEqual(labels.map(text), [
    "A device newer",
    "B server newer",
    "C same",
    "D other device",
    "E only here",
  ]);
  // Buffers hold what opened; server copies at the server's revision.
  assert.deepEqual(
    labels.map((label) => [r.buffer(label).files[0].content, r.buffer(label).revision]),
    [
      ["A device newer", 6],
      ["B server newer", 4],
      ["C same", 4],
      ["D other device", 5],
      ["E only here", 1],
    ]
  );
  // Records: the server copies opened are confirmed.
  const confirmed = (label) =>
    answerBuffer.readRecords(r.context.localStorage, "s1", label).confirmed;
  assert.deepEqual(confirmed("B"), { revision: 4, fingerprint: fp("cpp\nB server newer") });
  assert.deepEqual(confirmed("D"), { revision: 5, fingerprint: fp("cpp\nD other device") });
  assert.deepEqual(confirmed("A"), { revision: 5, fingerprint: fp("cpp\nA server") });
  // Kept copies only where a different device text lost.
  const kept = (label) =>
    answerBuffer.readKept(r.context.localStorage, "s1", label)?.files[0].content;
  assert.deepEqual(labels.map(kept), [
    undefined,
    "B device older",
    undefined,
    "D device",
    undefined,
  ]);
  // The next tick backs up the work only this device has: A and E.
  r.tick();
  await flush();
  assert.equal(r.puts[0].label, "A");
  r.puts[0].resolve({ source: "A device newer", language: "cpp", client_revision: 7 });
  await flush();
  assert.equal(r.puts[1].label, "E");
  r.puts[1].resolve({ source: "E only here", language: "cpp", client_revision: 2 });
  await flush();
  assert.deepEqual(
    r.puts.map((put) => put.label),
    ["A", "E"]
  );
});

// Review F5 (M9): the restore records the opened server copy as confirmed, so
// typing after it is this device's own work on the next start.
test("typing after a restore that opened another device's copy survives a crash", async () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "A5");
  r.tick();
  await flush();
  r.puts[0].reject(new ApiError(0)); // in flight {5, A5}, never landed
  await flush();
  const x = { source: "X", language: "cpp", client_revision: 5 }; // B wrote X at 5
  r.restore({ A: x });
  assert.equal(answerBuffer.readKept(r.context.localStorage, "s1", "A").files[0].content, "A5");
  r.type("A", "Y"); // typed after the restore, then the app dies
  const reopened = r.restore({ A: x });
  assert.equal(reopened.A.workspace.files[0].content, "Y");
});

// Review F2: when the losing text cannot be stored aside (storage full or
// blocked for that key), it is offered from memory and nothing touches the
// problem's buffer, records or backup until the candidate chooses.
test("a restore whose kept copy cannot be stored holds the problem untouched", async () => {
  const store = new Map();
  const blocked = {
    get: (key) => store.get(key),
    set: (key, value) => {
      if (key.startsWith("ams_contest_answer_kept:")) throw new Error("QuotaExceededError");
      return store.set(key, value);
    },
    delete: (key) => store.delete(key),
  };
  const r = room(["A", "B"], blocked);
  r.context.draftSync.revisions.B = 2;
  r.type("B", "device text");
  const records = JSON.stringify(answerBuffer.readRecords(r.context.localStorage, "s1", "B"));
  const opened = r.restore({ B: { source: "server newer", language: "cpp", client_revision: 5 } });
  assert.equal(opened.B.held, true);
  assert.equal(opened.B.kept.files[0].content, "device text", "offered from memory");
  assert.equal(opened.B.workspace.files[0].content, "server newer");
  assert.equal(r.buffer("B").files[0].content, "device text", "buffer left alone");
  assert.equal(
    JSON.stringify(answerBuffer.readRecords(r.context.localStorage, "s1", "B")),
    records
  );
  r.tick();
  await flush();
  assert.deepEqual(
    r.puts.map((put) => put.label),
    [],
    "a held problem is not backed up"
  );
});

// Review F6: once the session is confirmed finished, every problem whose
// buffer the server already holds has its draft keys cleared; anything not
// confirmed (unsent work, kept code, a held problem) stays for Home to ask.
test("a finished session clears only the drafts the server already holds", () => {
  const map = new Map();
  const store = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
  const put = (label, text) =>
    answerBuffer.write(store, "s1", label, {
      language: "cpp",
      files: [{ id: `${label}:main`, name: `${label}.cpp`, content: text }],
      activeFileId: `${label}:main`,
      savedAtMs: 0,
      revision: 3,
    });
  put("A", "on the server");
  answerBuffer.noteConfirmed(store, "s1", "A", { revision: 3, fingerprint: "cpp\non the server" });
  put("B", "typed after the last backup");
  put("C", "on the server too");
  answerBuffer.keep(store, "s1", "C", answerBuffer.read(store, "s1", "C"));
  answerBuffer.noteConfirmed(store, "s1", "D", { revision: 1, fingerprint: "x" }); // records only
  put("E", "held");
  // F: a multi-file buffer that is not a valid workspace is not "on the server".
  answerBuffer.write(store, "s1", "F", {
    language: "cpp",
    files: [{ id: "F:a", name: "../bad", content: "x" }],
    activeFileId: "F:a",
    entrypoint: "../bad",
    savedAtMs: 0,
    revision: 3,
  });
  const { cleared } = clearSettledDrafts(
    store,
    "s1",
    ["A", "B", "C", "D", "E", "F"].map((id) => ({ id, multi_file_enabled: id === "F" })),
    { A: "cpp\non the server", B: "cpp\nolder", C: "cpp\non the server too", E: "cpp\nheld" },
    new Set(["E"])
  );
  assert.deepEqual(cleared, ["A", "D"]);
  assert.equal(answerBuffer.read(store, "s1", "A"), null);
  assert.deepEqual(answerBuffer.readRecords(store, "s1", "A"), {});
  assert.ok(answerBuffer.read(store, "s1", "B"));
  assert.ok(answerBuffer.readKept(store, "s1", "C"));
  assert.ok(answerBuffer.read(store, "s1", "E"));
  assert.ok(answerBuffer.read(store, "s1", "F"));
  assert.deepEqual(answerBuffer.readRecords(store, "s1", "D"), {});
});

// Tester pass 2, V18. A buffer revision above the server's proves only that
// this device tried to send. Server at 4; device A sends 5 (fails), types,
// sends 6 (fails); device B saves newer text at 5. Back on A, the server's 5
// is not a copy A knows, so it opens and A's text is kept aside.
async function failedSend(r) {
  r.tick();
  await flush();
  r.puts.at(-1).reject(new ApiError(0));
  await flush();
}
function deviceAt4() {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  answerBuffer.noteConfirmed(r.context.localStorage, "s1", "A", {
    revision: 4,
    fingerprint: "cpp\nS4",
  });
  r.context.draftSync.server.A = "cpp\nS4";
  return r;
}

test("two failed sends on A, then B saves newer at 5: B's copy opens and A's text is kept", async () => {
  const a = deviceAt4();
  a.type("A", "A old");
  await failedSend(a);
  a.type("A", "A typed before the move");
  await failedSend(a);
  a.type("A", "A final before the move");
  assert.equal(a.buffer("A").revision, 6);
  const opened = a.restore({ A: { source: "B newer", language: "cpp", client_revision: 5 } });
  assert.equal(opened.A.workspace.files[0].content, "B newer");
  assert.equal(
    answerBuffer.readKept(a.context.localStorage, "s1", "A").files[0].content,
    "A final before the move"
  );
});

test("failed sends with no other device still open this device's newer text", async () => {
  const a = deviceAt4();
  a.type("A", "A old");
  await failedSend(a);
  a.type("A", "A newer");
  await failedSend(a);
  const opened = a.restore({ A: { source: "S4", language: "cpp", client_revision: 4 } });
  assert.equal(opened.A.workspace.files[0].content, "A newer");
});

test("a send that landed with its reply lost, then a failed one, still opens this device's text", async () => {
  const a = deviceAt4();
  a.type("A", "A sent");
  a.tick();
  await flush();
  a.puts[0].reject(new ApiError(0)); // it landed; the reply was lost
  await flush();
  a.type("A", "A after");
  await failedSend(a);
  const opened = a.restore({ A: { source: "A sent", language: "cpp", client_revision: 5 } });
  assert.equal(opened.A.workspace.files[0].content, "A after");
});

// Model check D1, above the server: with no records at all a buffer ahead may
// be older code than another device's copy, so the server's copy opens and the
// buffer is kept and offered back.
test("an older app's buffer above the server opens the server's copy and is kept", () => {
  const a = room(["A"]);
  a.context.draftSync.revisions.A = 6;
  a.type("A", "old app text");
  const opened = a.restore({ A: { source: "server", language: "cpp", client_revision: 5 } });
  assert.equal(opened.A.workspace.files[0].content, "server");
  assert.equal(opened.A.kept.files[0].content, "old app text");
});

test("records of another session do not change the choice", async () => {
  const a = room(["A"]);
  a.context.draftSync.revisions.A = 6;
  a.type("A", "this session's text");
  answerBuffer.noteConfirmed(a.context.localStorage, "other", "A", {
    revision: 5,
    fingerprint: "cpp\nB",
  });
  const opened = a.restore({ A: { source: "B", language: "cpp", client_revision: 5 } });
  // This session has no records: the server's copy opens and this session's
  // text is kept. Had the other session's confirmed record counted, the
  // buffer would have opened.
  assert.equal(opened.A.workspace.files[0].content, "B");
  assert.equal(opened.A.kept.files[0].content, "this session's text");
});

// Model check D4 (10 events): a second restore that supersedes again used to
// overwrite the only kept slot. Every kept copy now stays, newest first.
test("a second superseding restore keeps both device texts", () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 2;
  r.type("A", "K1 first attempt");
  r.restore({ A: { source: "S1 other device", language: "cpp", client_revision: 4 } });
  assert.equal(
    answerBuffer.readKept(r.context.localStorage, "s1", "A").files[0].content,
    "K1 first attempt"
  );
  r.type("A", "S1 other device + typing here");
  const second = r.restore({
    A: { source: "S2 other device again", language: "cpp", client_revision: 6 },
  });
  assert.equal(second.A.kept.files[0].content, "S1 other device + typing here");
  assert.equal(second.A.kept.more, 1);
  answerBuffer.dropNewestKept(r.context.localStorage, "s1", "A");
  assert.equal(
    answerBuffer.readKept(r.context.localStorage, "s1", "A").files[0].content,
    "K1 first attempt"
  );
});

test("past three kept copies the oldest is dropped and that is recorded", () => {
  const store = new Map();
  const local = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  const copy = (text) => ({
    language: "cpp",
    files: [{ id: "A:main", name: "A.cpp", content: text }],
    activeFileId: "A:main",
    savedAtMs: 0,
    revision: 1,
  });
  for (const text of ["one", "two", "three"]) answerBuffer.keep(local, "s1", "A", copy(text));
  assert.equal(answerBuffer.readKept(local, "s1", "A").droppedOldest, undefined);
  // Already kept: not added again, but moved to the front as the latest kept.
  answerBuffer.keep(local, "s1", "A", copy("two"));
  assert.equal(answerBuffer.readKept(local, "s1", "A").more, 2);
  assert.equal(answerBuffer.readKept(local, "s1", "A").files[0].content, "two");
  assert.equal(answerBuffer.readKept(local, "s1", "A").droppedOldest, undefined);
  answerBuffer.keep(local, "s1", "A", copy("four"));
  const newest = answerBuffer.readKept(local, "s1", "A");
  assert.equal(newest.files[0].content, "four");
  assert.equal(newest.more, 2);
  assert.equal(newest.droppedOldest, true);
  // "one" was the oldest and is the copy dropped.
  const texts = JSON.parse(local.getItem("ams_contest_answer_kept:s1:A")).copies.map(
    (c) => c.files[0].content
  );
  assert.deepEqual(texts, ["four", "two", "three"]);
  // An older single kept copy is still read.
  local.setItem("ams_contest_answer_kept:s1:B", JSON.stringify(copy("legacy")));
  assert.equal(answerBuffer.readKept(local, "s1", "B").files[0].content, "legacy");
});

// Mutation N3: when the buffer write at restore fails, no confirmed record is
// written (the buffer does not hold the server's copy).
test("a restore whose buffer write fails writes no confirmed record", () => {
  const store = new Map();
  const blocked = {
    get: (key) => store.get(key),
    set: (key, value) => {
      if (key.startsWith("ams_contest_answer_buffer:") && store.has(key))
        throw new Error("QuotaExceededError");
      return store.set(key, value);
    },
    delete: (key) => store.delete(key),
  };
  const r = room(["A"], blocked);
  r.context.draftSync.revisions.A = 2;
  r.type("A", "device text");
  const opened = r.restore({ A: { source: "server newer", language: "cpp", client_revision: 5 } });
  assert.equal(opened.A.held, true);
  assert.ok(answerBuffer.readKept(r.context.localStorage, "s1", "A"), "the kept copy was stored");
  assert.deepEqual(answerBuffer.readRecords(r.context.localStorage, "s1", "A"), {});
});

// Mutations N23, N25: the held set is rebuilt by each restore of the paper.
test("each restore rebuilds the set of held problems", () => {
  const map = new Map();
  let failKeep = true;
  const store = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      if (failKeep && key.startsWith("ams_contest_answer_kept:"))
        throw new Error("QuotaExceededError");
      map.set(key, String(value));
    },
    removeItem: (key) => map.delete(key),
  };
  const put = (id, text, revision) =>
    answerBuffer.write(store, "s1", id, {
      language: "cpp",
      files: [{ id: `${id}:main`, name: `${id}.cpp`, content: text }],
      activeFileId: `${id}:main`,
      savedAtMs: 0,
      revision,
    });
  put("A", "a device", 1);
  put("B", "b device", 1);
  const item = (id) => ({
    id,
    mainName: `${id}.cpp`,
    server: { source: `${id} server`, language: "cpp", client_revision: 3 },
    fingerprint: `cpp\n${id} server`,
  });
  const held = new Set(["Z"]);
  draftWorkspace.restorePaper(store, "s1", [item("A"), item("B")], held);
  assert.deepEqual([...held].sort(), ["A", "B"], "a stale entry survived the restore");
  failKeep = false;
  draftWorkspace.restorePaper(store, "s1", [item("A"), item("B")], held);
  assert.deepEqual([...held], [], "problems no longer held stayed held");
});

// Review round 5, F6: a problem with a backup still in flight is not settled
// (type Y, its PUT goes out, undo to X, finish confirmed: X must not be
// cleared while Y may still land).
test("a finished session keeps a problem whose backup is still in flight", () => {
  const map = new Map();
  const store = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
  answerBuffer.write(store, "s1", "A", {
    language: "cpp",
    files: [{ id: "A:main", name: "A.cpp", content: "X" }],
    activeFileId: "A:main",
    savedAtMs: 0,
    revision: 3,
  });
  answerBuffer.noteConfirmed(store, "s1", "A", { revision: 3, fingerprint: "cpp\nX" });
  answerBuffer.noteSend(store, "s1", "A", { revision: 4, fingerprint: "cpp\nY" });
  const { cleared } = clearSettledDrafts(store, "s1", [{ id: "A" }], { A: "cpp\nX" }, new Set());
  assert.deepEqual(cleared, []);
  assert.ok(answerBuffer.read(store, "s1", "A"));
});

// Model check D1 (8 events): the records could not be written on device B, so
// B's buffer ties the server's revision with older code and no record of what
// the server holds. The server's copy must open and B's code be offered back.
// A store whose writes fail for the keys whose prefix is given.
function failing(...prefixes) {
  const map = new Map();
  return {
    get: (key) => map.get(key),
    set: (key, value) => {
      if (prefixes.some((prefix) => key.startsWith(prefix))) throw new Error("QuotaExceededError");
      return map.set(key, value);
    },
    delete: (key) => map.delete(key),
  };
}
const RECORDS = "ams_contest_answer_records:";
const KEPT = "ams_contest_answer_kept:";
const text = (opened, label) => opened[label].workspace.files[0].content;

async function d1Trace(bStore) {
  const b = room(["P"], bStore);
  b.type("P", "text-1"); // 1. B types text-1 (2. B's record writes fail)
  b.tick(); // 3. B starts a backup at revision 1; it never resolves
  await flush();
  assert.equal(b.puts[0].body.clientRevision, 1);
  b.type("P", "text-2"); // 4. B types text-2, stored at revision 1
  const a = room(["P"]);
  a.type("P", "text-3"); // 5. A types text-3
  a.tick(); // 6. A starts a backup at revision 1
  await flush();
  const server = { source: "text-3", language: "cpp", client_revision: 1 };
  a.puts[0].resolve(server); // 7. A's request commits
  await flush();
  assert.equal(b.buffer("P").revision, 1);
  assert.deepEqual(answerBuffer.readRecords(b.context.localStorage, "s1", "P"), {});
  // 8. The sitting moves to B: B's room starts again on the same storage.
  const moved = room(["P"], bStore);
  return { moved, server, opened: moved.restore({ P: server }) };
}

test("D1: a tie with no record opens the server's copy and offers the device's code", async () => {
  const { moved, opened } = await d1Trace(failing(RECORDS));
  assert.equal(text(opened, "P"), "text-3", "the older device code opened over the newer copy");
  assert.equal(opened.P.workspace.recovered, false);
  assert.equal(opened.P.held, false);
  assert.equal(opened.P.kept.files[0].content, "text-2", "the device's code is offered back");
  assert.equal(moved.buffer("P").files[0].content, "text-3");
  assert.equal(moved.buffer("P").revision, 1);
  // The next backup tick sends nothing: the older code never replaces the newer.
  moved.tick();
  await flush();
  assert.deepEqual(
    moved.puts.map((put) => put.body.source),
    [],
    "the backup sent the older code over the newer"
  );
});

test("D1: when the device's code cannot be set aside it is held in memory", async () => {
  const { moved, opened } = await d1Trace(failing(RECORDS, KEPT));
  assert.equal(text(opened, "P"), "text-3");
  assert.equal(opened.P.held, true);
  assert.equal(opened.P.kept.inMemory, true);
  assert.equal(opened.P.kept.files[0].content, "text-2");
  assert.equal(moved.buffer("P").files[0].content, "text-2", "the held buffer is left alone");
  moved.tick();
  await flush();
  assert.deepEqual(moved.puts, [], "a held problem is not backed up");
});

test("a sitting begun before the records existed shows its differing tie as kept code", () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "typed on the old version");
  const opened = r.restore({ A: { source: "server copy", language: "cpp", client_revision: 4 } });
  assert.equal(text(opened, "A"), "server copy");
  assert.equal(opened.A.kept.files[0].content, "typed on the old version", "nothing is lost");
  // Identical code at the same revision is the clean case: no notice.
  const same = room(["A"]);
  same.context.draftSync.revisions.A = 4;
  same.type("A", "clean");
  const clean = same.restore({ A: { source: "clean", language: "cpp", client_revision: 4 } });
  assert.equal(text(clean, "A"), "clean");
  assert.equal(clean.A.kept, null);
  assert.equal(clean.A.workspace.recovered, false);
});

// The same unknown origin above the server's revision. One device whose record
// writes all fail: the server holds its own S4, a backup at 5 fails, and more
// typing is stored at 5. Nothing tells this from another device's copy at 4,
// so the server's copy opens and the newest local code is offered, never hidden.
test("one device without records: a failed send and more typing is offered back", async () => {
  const r = room(["A"], failing(RECORDS));
  r.context.draftSync.revisions.A = 4;
  r.context.draftSync.server.A = "cpp\nS4";
  r.type("A", "C5");
  r.tick();
  await flush();
  r.puts[0].reject(new ApiError(0));
  await flush();
  r.type("A", "C6 newest");
  assert.equal(r.buffer("A").revision, 5);
  const opened = r.restore({ A: { source: "S4", language: "cpp", client_revision: 4 } });
  assert.equal(text(opened, "A"), "S4");
  assert.equal(opened.A.kept.files[0].content, "C6 newest", "the newest code is offered");
});

test("another device's copy below a buffer with no records is not overwritten", async () => {
  // B's sends at 1 and 2 never land and its records cannot be written; A
  // saves newer code at 1. Back on B, B's buffer at 2 must not replace it.
  const bStore = failing(RECORDS);
  const b = room(["P"], bStore);
  b.type("P", "b-1");
  await failedSend(b);
  b.type("P", "b-2");
  await failedSend(b);
  b.type("P", "b-3");
  assert.equal(b.buffer("P").revision, 2);
  const server = { source: "a newer", language: "cpp", client_revision: 1 };
  const moved = room(["P"], bStore);
  const opened = moved.restore({ P: server });
  assert.equal(text(opened, "P"), "a newer");
  assert.equal(opened.P.kept.files[0].content, "b-3");
  moved.tick();
  await flush();
  assert.deepEqual(moved.puts, []);
});

test("a restore of several problems with unknown and known origins", async () => {
  const labels = ["T", "S", "K", "U", "L", "N"];
  const store = new Map();
  const r = room(labels, store);
  const at = (label, revision, code) => {
    r.context.draftSync.revisions[label] = revision;
    r.type(label, code);
  };
  at("T", 3, "T device"); // tie, no record, different code
  at("S", 3, "S same"); // tie, no record, same code
  at("K", 3, "K device"); // tie, a record matches the server's copy
  answerBuffer.noteConfirmed(r.context.localStorage, "s1", "K", {
    revision: 3,
    fingerprint: "cpp\nK server",
  });
  at("U", 4, "U device"); // above, no record, different code
  at("L", 2, "L device"); // below
  at("N", 1, "N only here"); // no server copy
  const servers = {
    T: { source: "T server", language: "cpp", client_revision: 3 },
    S: { source: "S same", language: "cpp", client_revision: 3 },
    K: { source: "K server", language: "cpp", client_revision: 3 },
    U: { source: "U server", language: "cpp", client_revision: 3 },
    L: { source: "L server", language: "cpp", client_revision: 3 },
  };
  const fresh = room(labels, store);
  const opened = fresh.restore(servers);
  assert.deepEqual(
    labels.map((label) => text(opened, label)),
    ["T server", "S same", "K device", "U server", "L server", "N only here"]
  );
  assert.deepEqual(
    labels.map((label) => opened[label].kept?.files[0].content),
    ["T device", undefined, undefined, "U device", "L device", undefined]
  );
  assert.deepEqual(
    labels.map((label) => opened[label].held),
    [false, false, false, false, false, false]
  );
  fresh.tick();
  await flush();
  assert.equal(fresh.puts[0].label, "K");
  fresh.puts[0].resolve({ source: "K device", language: "cpp", client_revision: 4 });
  await flush();
  assert.equal(fresh.puts[1].label, "N");
  fresh.puts[1].resolve({ source: "N only here", language: "cpp", client_revision: 2 });
  await flush();
  assert.deepEqual(
    fresh.puts.map((put) => put.label),
    ["K", "N"],
    "only the device code the server does not hold is backed up"
  );
});

// Review of #544: a device offline long enough drops its oldest send records
// (`SENT_KEPT`, 64). The server's revision can then be one it sent and no
// longer records, so nothing is known of that copy: if the code differs, the
// server's copy opens and the device's code is offered, never hidden.
function at4(store = new Map()) {
  const r = room(["A"], store);
  r.context.draftSync.revisions.A = 4;
  answerBuffer.noteConfirmed(r.context.localStorage, "s1", "A", {
    revision: 4,
    fingerprint: "cpp\nS4",
  });
  r.context.draftSync.server.A = "cpp\nS4";
  return r;
}
// `count` backups that never land, with typing before each, then more typing.
async function offline(r, count) {
  for (let i = 1; i <= count; i++) {
    r.type("A", `A edit ${i}`);
    await failedSend(r);
  }
  r.type("A", "A newest");
}
const sentRevisions = (r) =>
  (answerBuffer.readRecords(r.context.localStorage, "s1", "A").sent ?? []).map((c) => c.revision);

test("A offline past the send records, B saves at a dropped revision: B's copy opens", async () => {
  const store = new Map();
  const a = at4(store);
  await offline(a, 65); // sends 5..69; 5 is no longer recorded
  assert.deepEqual(
    sentRevisions(a),
    Array.from({ length: 64 }, (_, i) => i + 6)
  );
  // The candidate moves to B, which restored 4 and saves newer code at 5.
  const b = at4();
  b.type("A", "B newer");
  b.tick();
  await flush();
  assert.equal(b.puts[0].body.clientRevision, 5);
  const server = { source: "B newer", language: "cpp", client_revision: 5 };
  b.puts[0].resolve(server);
  await flush();
  // Back on A.
  const moved = room(["A"], store);
  const opened = moved.restore({ A: server });
  assert.equal(opened.A.workspace.files[0].content, "B newer", "A's older code opened");
  assert.equal(opened.A.kept.files[0].content, "A newest", "A's code is offered back");
  assert.equal(opened.A.held, false);
  moved.tick();
  await flush();
  assert.deepEqual(moved.puts, [], "the backup sent A's older code over B's newer copy");
});

test("one device, more than 64 sends and none landed: the newest code opens", async () => {
  const a = at4();
  await offline(a, 65);
  const opened = a.restore({ A: { source: "S4", language: "cpp", client_revision: 4 } });
  assert.equal(opened.A.workspace.files[0].content, "A newest");
  assert.equal(opened.A.workspace.recovered, true);
  assert.equal(opened.A.kept, null, "no notice");
});

for (const [sends, recorded] of [
  [64, true],
  [65, false],
])
  test(`one device, ${sends} sends, the first landed with its reply lost`, async () => {
    const a = at4();
    a.type("A", "A edit 1");
    a.tick();
    await flush();
    a.puts[0].reject(new ApiError(0)); // it landed at 5; the reply was lost
    await flush();
    for (let i = 2; i <= sends; i++) {
      a.type("A", `A edit ${i}`);
      await failedSend(a);
    }
    a.type("A", "A newest");
    assert.equal(sentRevisions(a).includes(5), recorded);
    const opened = a.restore({ A: { source: "A edit 1", language: "cpp", client_revision: 5 } });
    if (recorded) {
      // The server's 5 is this device's send: the newest code opens.
      assert.equal(opened.A.workspace.files[0].content, "A newest");
      assert.equal(opened.A.kept, null);
    } else {
      // Its record was dropped: nothing is known, so the newest is offered.
      assert.equal(opened.A.workspace.files[0].content, "A edit 1");
      assert.equal(opened.A.kept.files[0].content, "A newest");
    }
  });

test("a confirmed record that failed to write: the newest code is offered, not hidden", async () => {
  let fail = true;
  const map = new Map();
  const store = {
    get: (key) => map.get(key),
    set: (key, value) => {
      if (fail && key.startsWith(RECORDS)) throw new Error("QuotaExceededError");
      return map.set(key, value);
    },
    delete: (key) => map.delete(key),
  };
  const r = room(["A"], store);
  r.context.draftSync.revisions.A = 2;
  r.type("A", "old");
  const server = { source: "S4", language: "cpp", client_revision: 4 };
  r.restore({ A: server }); // opens S4; its confirmed record is not written
  assert.deepEqual(answerBuffer.readRecords(r.context.localStorage, "s1", "A"), {});
  fail = false;
  r.type("A", "C5");
  await failedSend(r); // recorded: sent 5
  r.type("A", "C5 newest");
  assert.deepEqual(sentRevisions(r), [5]);
  const opened = room(["A"], store).restore({ A: server });
  assert.equal(opened.A.workspace.files[0].content, "S4");
  assert.equal(opened.A.kept.files[0].content, "C5 newest");
});

test("a revision between the confirmed copy and the first send is not this device's", async () => {
  // A's sends at 5 and 6 fail; B saves at 5; A's restore opens B's copy over
  // A's buffer at 6, so A's next send is at 7. Another device then saves at 6.
  const store = new Map();
  const a = at4(store);
  await offline(a, 2);
  const restored = room(["A"], store);
  restored.restore({ A: { source: "B at 5", language: "cpp", client_revision: 5 } });
  assert.equal(restored.context.draftSync.revisions.A, 6);
  restored.type("A", "A after the move");
  await failedSend(restored);
  assert.deepEqual(answerBuffer.readRecords(restored.context.localStorage, "s1", "A"), {
    confirmed: { revision: 5, fingerprint: fp("cpp\nB at 5") },
    sent: [{ revision: 7, fingerprint: fp("cpp\nA after the move") }],
  });
  restored.type("A", "A after the move, more");
  const server = { source: "C at 6", language: "cpp", client_revision: 6 };
  const again = room(["A"], store);
  const opened = again.restore({ A: server });
  assert.equal(opened.A.workspace.files[0].content, "C at 6");
  assert.equal(opened.A.kept.files[0].content, "A after the move, more");
  again.tick();
  await flush();
  assert.deepEqual(again.puts, []);
});

test("identical code ahead of the server with nothing known is the same copy", () => {
  const r = room(["A"]);
  r.context.draftSync.revisions.A = 6;
  r.type("A", "same text");
  const opened = r.restore({ A: { source: "same text", language: "cpp", client_revision: 5 } });
  assert.equal(opened.A.workspace.files[0].content, "same text");
  assert.equal(opened.A.workspace.recovered, false, "nothing to announce");
  assert.equal(opened.A.kept, null);
  // Recorded as confirmed, so later sends build on a copy this device knows.
  assert.deepEqual(answerBuffer.readRecords(r.context.localStorage, "s1", "A").confirmed, {
    revision: 5,
    fingerprint: fp("cpp\nsame text"),
  });
});

// Review of #544, F1: every tick sent an unchanged buffer again at a new
// revision with a new send record, so a candidate idle and offline for six
// minutes after a lost reply used up every send record, and on relaunch their
// own landed copy was unknown. The same code as the latest unanswered send now
// goes again at that send's revision, with no new record: the server takes it
// if the earlier send never landed, or answers with that same copy if it did
// (ams-api save_draft: a revision at or below the stored one returns it).
async function lostReplyThenIdle(store, idleTicks) {
  const r = room(["A"], store);
  r.type("A", "t1");
  r.tick();
  await flush();
  r.puts[0].resolve({ source: "t1", language: "cpp", client_revision: 1 });
  await flush();
  r.type("A", "t2");
  r.tick();
  await flush();
  assert.equal(r.puts[1].body.clientRevision, 2);
  r.puts[1].reject(new ApiError(0)); // it landed at 2; the reply was lost
  await flush();
  for (let i = 0; i < idleTicks; i++) await failedSend(r); // no typing: the same buffer
  return r;
}

for (const idle of [8, 20])
  test(`one device idle and offline for ${idle} ticks after a lost reply: the newest code opens`, async () => {
    const store = new Map();
    const r = await lostReplyThenIdle(store, idle);
    assert.deepEqual(
      r.puts.slice(2).map((put) => put.body.clientRevision),
      Array(idle).fill(2),
      "an unchanged buffer is sent again at the same revision"
    );
    assert.deepEqual(sentRevisions(r), [2], "no new send record per tick");
    assert.equal(r.context.draftSync.revisions.A, 2);
    r.type("A", "t3");
    const opened = room(["A"], store).restore({
      A: { source: "t2", language: "cpp", client_revision: 2 },
    });
    assert.equal(opened.A.workspace.files[0].content, "t3");
    assert.equal(opened.A.kept, null, "no notice on one device");
  });

test("a repeated send answered with the same copy confirms it", async () => {
  const r = await lostReplyThenIdle(new Map(), 0);
  r.tick();
  await flush();
  assert.equal(r.puts[2].body.clientRevision, 2);
  r.puts[2].resolve({ source: "t2", language: "cpp", client_revision: 2 }); // already stored
  await flush();
  assert.equal(answerBuffer.readRecords(r.context.localStorage, "s1", "A").sent, undefined);
  assert.equal(answerBuffer.readRecords(r.context.localStorage, "s1", "A").confirmed.revision, 2);
  r.tick();
  await flush();
  assert.equal(r.puts.length, 3, "nothing left to back up");
});

test("a repeated send answered with another device's copy at that revision is not pushed over it", async () => {
  const r = await lostReplyThenIdle(new Map(), 0);
  r.tick();
  await flush();
  // The earlier send never landed; another device saved at 2 meanwhile.
  r.puts[2].resolve({ source: "other device", language: "cpp", client_revision: 2 });
  await flush();
  r.tick();
  await flush();
  assert.equal(r.puts.length, 3, "the older buffer was sent over the other device's copy");
  const opened = r.restore({ A: { source: "other device", language: "cpp", client_revision: 2 } });
  assert.equal(opened.A.workspace.files[0].content, "other device");
  assert.equal(opened.A.kept.files[0].content, "t2");
});

// Review of #544, F2 and F3: the restore seeded the room's revision from the
// buffer and the server only, not from the sends this device recorded. After
// a relaunch, typing was stored and sent at revisions a send had already
// used: below a copy the server holds, or at one a late request then takes.
// ams-api save_draft: a write lands only above the stored revision.
function serverTakes(held, body) {
  return !held || body.clientRevision > held.client_revision
    ? { source: body.source, language: body.language, client_revision: body.clientRevision }
    : held;
}

test("the room's revision after a restore covers every send this device recorded", () => {
  const seeding = source.slice(
    source.indexOf("for (const question of questions) {", source.indexOf("const restoreItems")),
    source.indexOf("draftSync.listRead = true", source.indexOf("const restoreItems"))
  );
  assert.match(seeding, /draftSync\.opening\(localStorage, live\.uid, question, server\)/);
  assert.equal(
    answerBuffer.recordedRevision({
      confirmed: { revision: 3, fingerprint: "a" },
      sent: [
        { revision: 5, fingerprint: "b" },
        { revision: 4, fingerprint: "c" },
      ],
    }),
    5
  );
  assert.equal(answerBuffer.recordedRevision({ confirmed: { revision: 3, fingerprint: "a" } }), 3);
  assert.equal(answerBuffer.recordedRevision({}), 0);
});

test("F2: a landed send, an offline relaunch, typing, an online relaunch: the newest opens", async () => {
  const store = new Map();
  const r = room(["A"], store);
  r.type("A", "t1");
  r.type("A", "t2");
  r.tick();
  await flush();
  assert.equal(r.puts[0].body.clientRevision, 1);
  const server = serverTakes(null, r.puts[0].body); // it landed; the app died before the reply
  const offline = room(["A"], store);
  offline.restore({}); // relaunched with the network down
  offline.type("A", "t3");
  assert.equal(offline.buffer("A").revision, 1, "typing stored below the server's revision");
  const online = room(["A"], store);
  const opened = online.restore({ A: server });
  assert.equal(opened.A.workspace.files[0].content, "t3");
  assert.equal(opened.A.kept, null);
  online.tick();
  await flush();
  assert.equal(online.puts[0].body.source, "t3");
  assert.equal(online.puts[0].body.clientRevision, 2);
});

test("F3: a send that lands late after a relaunch does not hold back newer code", async () => {
  const store = new Map();
  const r = room(["A"], store);
  r.type("A", "t1");
  r.tick();
  await flush();
  const late = r.puts[0].body; // the reply fails; the request lands later
  r.puts[0].reject(new ApiError(0));
  await flush();
  const again = room(["A"], store);
  again.restore({}); // no server copy yet
  let server = serverTakes(null, late); // now it lands
  again.type("A", "t2");
  again.tick();
  await flush();
  assert.equal(again.puts[0].body.clientRevision > late.clientRevision, true);
  server = serverTakes(server, again.puts[0].body);
  again.puts[0].resolve(server);
  await flush();
  assert.equal(server.source, "t2", "the newer code did not reach the server");
  const opened = room(["A"], store).restore({ A: server });
  assert.equal(opened.A.workspace.files[0].content, "t2");
  assert.equal(opened.A.kept, null);
});

// Review of #544, nit 2: records stored the full source as the fingerprint
// (the confirmed copy and every send), so under storage pressure they were
// the first key to fail, and a failed record write now shows the notice on
// relaunch. They store a short hash; records in the old full form still match.
test("records in the old full-source form still match the server's copy", () => {
  const store = new Map();
  store.set(
    "ams_contest_answer_records:s1:A",
    JSON.stringify({ confirmed: { revision: 4, fingerprint: "cpp\nS4" } })
  );
  const r = room(["A"], store);
  r.context.draftSync.revisions.A = 4;
  r.type("A", "S4 and typing after it");
  const opened = room(["A"], store).restore({
    A: { source: "S4", language: "cpp", client_revision: 4 },
  });
  assert.equal(opened.A.workspace.files[0].content, "S4 and typing after it");
  assert.equal(opened.A.kept, null, "no notice for a sitting that spans the upgrade");
  // An old-form unanswered send of the same code is sent again at its revision.
  store.set(
    "ams_contest_answer_records:s1:B",
    JSON.stringify({ sent: [{ revision: 7, fingerprint: "cpp\nB code" }] })
  );
  const local = room(["B"], store).context.localStorage;
  assert.equal(
    answerBuffer.noteSend(local, "s1", "B", { revision: 8, fingerprint: "cpp\nB code" }),
    7
  );
});

test("records are small whatever the code's size, and keep 64 sends", () => {
  const store = new Map();
  const local = room(["A"], store).context.localStorage;
  const big = `cpp\n${"x".repeat(50_000)}`;
  answerBuffer.noteConfirmed(local, "s1", "A", { revision: 1, fingerprint: big });
  for (let revision = 2; revision <= 71; revision++)
    answerBuffer.noteSend(local, "s1", "A", { revision, fingerprint: `${big}${revision}` });
  const records = answerBuffer.readRecords(local, "s1", "A");
  assert.equal(records.sent.length, 64);
  assert.equal(records.sent[0].revision, 8);
  const bytes = store.get("ams_contest_answer_records:s1:A").length;
  assert.ok(bytes < 64 * 60, `records take ${bytes} bytes`);
  assert.equal(
    answerBuffer.serverIsOurs(records, 1, big),
    true,
    "the confirmed copy still matches by its hash"
  );
  assert.equal(answerBuffer.serverIsOurs(records, 71, `${big}71`), true);
  assert.equal(answerBuffer.serverIsOurs(records, 71, `${big}70`), false);
});

test("under storage pressure the records still fit and no notice is shown", async () => {
  // A device with room for about one copy of the code beside the buffer.
  const code = "x".repeat(4_000);
  const map = new Map();
  const used = () => [...map.values()].reduce((sum, value) => sum + value.length, 0);
  const store = {
    get: (key) => map.get(key),
    set: (key, value) => {
      const before = map.get(key)?.length ?? 0;
      if (used() - before + String(value).length > 7_000) throw new Error("QuotaExceededError");
      return map.set(key, value);
    },
    delete: (key) => map.delete(key),
  };
  const server = { source: code, language: "cpp", client_revision: 4 };
  const r = room(["A"], store);
  r.restore({ A: server }); // opens the server's copy; records it as confirmed
  r.type("A", `${code} and more`);
  await failedSend(r);
  const opened = room(["A"], store).restore({ A: server });
  assert.equal(opened.A.workspace.files[0].content, `${code} and more`);
  assert.equal(opened.A.kept, null, "a record that did not fit showed a notice");
});

// Mutation A2 on the repeat rule: only the latest unanswered send is repeated.
// Code X sent at 1 and Y at 2, neither answered, then the candidate undoes back
// to X: that is new code after Y, sent above it, never at X's old revision.
test("code undone to an earlier unanswered send goes out above the latest send", async () => {
  const r = room(["A"]);
  r.type("A", "X");
  await failedSend(r);
  r.type("A", "Y");
  await failedSend(r);
  r.type("A", "X");
  r.tick();
  await flush();
  assert.deepEqual(
    r.puts.map((put) => put.body.clientRevision),
    [1, 2, 3]
  );
});

test("a backup answered with a page that is not the server's is sent again", async (t) => {
  const h = harness();
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return bodies.length === 1
      ? new Response("<html>Wi-Fi sign-in</html>", { status: 200 })
      : Response.json(bodies.at(-1));
  });
  h.context.saveDraft = api.saveDraft;
  h.context.ProctorApiError = api.ProctorApiError;
  h.tick();
  await h.context.draftBackupPassRef.current;
  assert.deepEqual(h.context.draftSync.server, {}, "nothing is known to be stored");
  assert.equal(h.context.draftSync.closed, false);
  h.tick();
  await h.context.draftBackupPassRef.current;
  assert.deepEqual(
    bodies.map((body) => body.source),
    ["draft", "draft"]
  );
  assert.equal(h.context.draftSync.server.p1, "cpp\ndraft");
  h.tick();
  await h.context.draftBackupPassRef.current;
  assert.equal(bodies.length, 2, "and then it rests");
});
