import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as draftWorkspace from "./draft-workspace.ts";
import * as answerBuffer from "./answer-buffer.ts";

// Review round 5, F1 (blocker), with the review's probe as a test: one rule
// for "a buffer write failed". The room's real backup effect and its real
// save, dismiss and restore handlers share one context, as in the room.
const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const transpile = (from, to) =>
  ts.transpileModule(client.slice(from, to), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
const bStart = client.indexOf(
  "  useEffect(() => {",
  client.indexOf("// Background backup of the device buffer")
);
const backupCode = transpile(bStart, client.indexOf("  // Flush the moment", bStart));
const hFrom = client.indexOf("  function writeLocalAnswerBuffer(");
const handlers = transpile(hFrom, client.indexOf("  function clearLocalAnswerBuffer(", hFrom));
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
class ApiError extends Error {
  constructor(status) {
    super();
    this.status = status;
  }
}

function room() {
  const map = new Map();
  const storage = { full: false };
  const store = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      if (storage.full) throw new Error("QuotaExceededError");
      map.set(key, String(value));
    },
    removeItem: (key) => map.delete(key),
  };
  const puts = [];
  let tick;
  const state = { keptDrafts: {}, unsaved: [], screen: "" };
  const shared = {
    sessionId: "s1",
    questions: [{ id: "A" }, { id: "B" }],
    localStorage: store,
    settledDraftsRef: { current: new Set() },
    heldDraftsRef: { current: new Set() },
    unsavedOnDeviceRef: { current: [] },
    serverRevisionsRef: { current: {} },
    serverDraftRef: { current: {} },
    draftRevisionsRef: { current: {} },
  };
  vm.runInNewContext(backupCode, {
    ...shared,
    DRAFT_BACKUP_MS: 45000,
    draftBackupFlightRef: { current: false },
    draftBackupPassRef: { current: Promise.resolve() },
    lastDraftSaveRef: { current: null },
    exitInFlightRef: { current: false },
    editorDraft: (id) => ({
      language: "cpp",
      files: [{ id: `${id}:main`, name: `${id}.cpp`, content: state.screen }],
      activeFileId: `${id}:main`,
      savedAtMs: 0,
      revision: shared.draftRevisionsRef.current[id] ?? 0,
    }),
    draftBackupOffRef: { current: false },
    readAnswerBuffer: answerBuffer.read,
    draftBackup: draftWorkspace.draftBackup,
    saveDraft: (_s, label, body) =>
      new Promise((resolve, reject) => puts.push({ label, body, resolve, reject })),
    ProctorApiError: ApiError,
    stopsDraftBackup: draftWorkspace.stopsDraftBackup,
    skipsDraftBackup: draftWorkspace.skipsDraftBackup,
    noteDraftSend: answerBuffer.noteSend,
    noteDraftConfirmed: answerBuffer.noteConfirmed,
    readDraftRecords: answerBuffer.readRecords,
    useEffect: (f) => void f(),
    repeatInSlot: (_session, _period, f) => {
      tick = f;
      return () => {};
    },
  });
  const context = {
    ...shared,
    activeQ: 1,
    activeDraftSnapshot: () => ({
      language: "cpp",
      files: [{ id: "B:main", name: "B.cpp", content: state.screen }],
      fileId: "B:main",
      source: state.screen,
    }),
    writeAnswerBuffer: answerBuffer.write,
    setUnsavedOnDevice: (value) => {
      state.unsaved = value;
    },
    keepDraft: answerBuffer.keep,
    keepWouldDrop: answerBuffer.keepWouldDrop,
    readKeptDraft: answerBuffer.readKept,
    dropNewestKeptDraft: answerBuffer.dropNewestKept,
    swapKeptDraft: answerBuffer.swapKept,
    setKeptDrafts: (update) => {
      state.keptDrafts = typeof update === "function" ? update(state.keptDrafts) : update;
    },
    keptDrafts: state.keptDrafts,
    setQuestionFiles: () => {},
    setQuestionActiveFile: () => {},
    setQuestionEntrypoints: () => {},
    setSelectedLanguage: () => {},
    setSavedAnswers: () => {},
    LANGUAGE_ID_MAP: {},
    normalizeLanguageLabel: (label) => label,
    activeContent: answerBuffer.activeContent,
    editorLocked: false,
  };
  const api = () =>
    new Function(
      ...Object.keys(context),
      `${handlers}; return { writeLocalAnswerBuffer, dismissKeptDraft, restoreKeptDraft };`
    )(...Object.values({ ...context, keptDrafts: state.keptDrafts }));
  const restore = (server) => {
    const fingerprint = `${server.language}\n${server.source}`;
    shared.serverDraftRef.current.B = fingerprint;
    const buffered = answerBuffer.read(store, "s1", "B");
    shared.draftRevisionsRef.current.B = Math.max(buffered?.revision ?? 0, server.client_revision);
    const results = draftWorkspace.restorePaper(
      store,
      "s1",
      [{ id: "B", mainName: "B.cpp", server, fingerprint }],
      shared.heldDraftsRef.current
    );
    // What the room does with the results (client.tsx restore).
    shared.serverRevisionsRef.current.B = server.client_revision;
    if (results.B.held) {
      shared.unsavedOnDeviceRef.current = [...shared.unsavedOnDeviceRef.current, "B"];
      state.unsaved = shared.unsavedOnDeviceRef.current;
    }
    state.keptDrafts = results.B.kept ? { B: results.B.kept } : {};
    state.screen = results.B.workspace.files[0].content;
    return results.B;
  };
  const type = (text, revision) =>
    answerBuffer.write(store, "s1", "B", {
      language: "cpp",
      files: [{ id: "B:main", name: "B.cpp", content: text }],
      activeFileId: "B:main",
      savedAtMs: 0,
      revision,
    });
  return { store, storage, puts, state, shared, api, restore, type, tick: () => tick() };
}

test("dismissing a held problem while storage stays full never backs up the discarded text", async () => {
  const r = room();
  r.type("B discarded device text", 2);
  r.storage.full = true;
  const opened = r.restore({ source: "B newer server copy", language: "cpp", client_revision: 5 });
  assert.equal(opened.held, true);
  assert.deepEqual(r.state.unsaved, ["B"], "a held problem is not saved on this device");
  // The held path records nothing: the server copy is not confirmed here.
  assert.deepEqual(answerBuffer.readRecords(r.store, "s1", "B"), {});
  r.api().dismissKeptDraft("B");
  assert.equal(r.shared.heldDraftsRef.current.has("B"), false);
  assert.deepEqual(r.state.unsaved, ["B"], "the write after dismiss failed");
  r.tick();
  await flush();
  assert.deepEqual(
    r.puts.map((put) => put.label),
    [],
    "the discarded text went to the server"
  );
  // Storage frees up: the next save succeeds and backup resumes from it.
  r.storage.full = false;
  r.state.screen = "B newer server copy, edited";
  assert.equal(r.api().writeLocalAnswerBuffer(), true);
  assert.deepEqual(r.state.unsaved, []);
  r.tick();
  await flush();
  assert.equal(r.puts[0].label, "B");
  assert.equal(r.puts[0].body.source, "B newer server copy, edited");
});

test("a buffer below the highest server revision seen is never sent, with no record at all", async () => {
  const r = room();
  r.type("older text", 2);
  r.shared.serverRevisionsRef.current.B = 5;
  r.shared.serverDraftRef.current.B = "cpp\nnewer";
  r.tick();
  await flush();
  assert.equal(r.puts.length, 0);
});

test("text typed in a held problem is reported as not saved on this device", () => {
  const r = room();
  r.shared.heldDraftsRef.current.add("B");
  r.state.screen = "typed while held";
  assert.equal(r.api().writeLocalAnswerBuffer(), false);
  assert.deepEqual(r.state.unsaved, ["B"]);
  assert.equal(answerBuffer.read(r.store, "s1", "B"), null);
});

// V23 and the model check's Restore swap: a Restore that cannot write leaves
// everything as it was: the kept copy, the notice, the editor and the buffer.
test("a Restore whose writes fail changes nothing and keeps the kept copy", () => {
  const r = room();
  r.type("device text", 2);
  const opened = r.restore({ source: "server text", language: "cpp", client_revision: 5 });
  assert.equal(opened.held, false);
  assert.ok(answerBuffer.readKept(r.store, "s1", "B"));
  r.storage.full = true;
  r.api().restoreKeptDraft("B");
  assert.equal(answerBuffer.readKept(r.store, "s1", "B").files[0].content, "device text");
  assert.equal(r.state.keptDrafts.B.restoreFailed, true, "the notice says it failed");
  assert.equal(answerBuffer.read(r.store, "s1", "B").files[0].content, "server text");
  r.storage.full = false;
  r.api().restoreKeptDraft("B");
  // Swapped: the device text in the buffer, the server text kept.
  assert.equal(answerBuffer.read(r.store, "s1", "B").files[0].content, "device text");
  assert.equal(answerBuffer.readKept(r.store, "s1", "B").files[0].content, "server text");
  assert.deepEqual(r.state.unsaved, []);
});

// Mutation survivors of this round, each with a sequence where only that
// mechanism stands between the device and a wrong outcome.

// N26 with the swap: a held problem stays held while its Restore cannot
// write (nothing changed); once it can, Restore releases the hold and the
// code typed afterwards is saved.
test("a held problem is released by the Restore that succeeds", () => {
  const r = room();
  r.type("device text", 2);
  r.storage.full = true;
  r.restore({ source: "server text", language: "cpp", client_revision: 5 });
  assert.equal(r.shared.heldDraftsRef.current.has("B"), true);
  r.api().restoreKeptDraft("B");
  assert.equal(r.shared.heldDraftsRef.current.has("B"), true, "nothing changed");
  r.storage.full = false;
  r.api().restoreKeptDraft("B");
  assert.equal(r.shared.heldDraftsRef.current.has("B"), false);
  assert.equal(answerBuffer.read(r.store, "s1", "B").files[0].content, "device text");
  assert.equal(answerBuffer.readKept(r.store, "s1", "B").files[0].content, "server text");
  r.state.screen = "typed after storage freed";
  assert.equal(r.api().writeLocalAnswerBuffer(), true);
});

// R3: at an equal revision only the "not saved on this device" skip stops the
// backup: the dismissed device text is at the server's revision.
test("a dismissed held problem at the server's revision is not backed up while unsaved", async () => {
  const r = room();
  r.type("device text at 5", 5);
  answerBuffer.noteSend(r.store, "s1", "B", { revision: 5, fingerprint: "cpp\ndevice text at 5" });
  r.storage.full = true;
  const opened = r.restore({ source: "other device at 5", language: "cpp", client_revision: 5 });
  assert.equal(opened.held, true);
  r.api().dismissKeptDraft("B");
  r.tick();
  await flush();
  assert.deepEqual(
    r.puts.map((put) => put.label),
    []
  );
});

test("code this device cannot store is backed up from the editor", async () => {
  const r = room();
  r.type("stored earlier", 1);
  r.storage.full = true;
  r.state.screen = "only in the editor";
  assert.equal(r.api().writeLocalAnswerBuffer(), false);
  r.tick();
  await flush();
  assert.deepEqual(
    r.puts.map((put) => [put.label, put.body.source, put.body.clientRevision]),
    [["B", "only in the editor", 1]]
  );
  r.puts[0].resolve({ source: "only in the editor", language: "cpp", client_revision: 1 });
  await flush();
  r.tick();
  await flush();
  assert.equal(r.puts.length, 1, "the server holds it");
});

test("the editor's code does not go over another device's newer copy", async () => {
  const r = room();
  r.storage.full = true;
  r.state.screen = "mine";
  r.api().writeLocalAnswerBuffer();
  r.tick();
  await flush();
  r.puts[0].resolve({ source: "another device's", language: "cpp", client_revision: 7 });
  await flush();
  r.tick();
  await flush();
  assert.equal(r.puts.length, 1);
});

// R2: when the records cannot be written, only the in-memory highest revision
// seen (raised by each reply) keeps a stale buffer from being sent.
test("a reply's revision guards the next tick even when records cannot be written", async () => {
  const r = room();
  r.shared.draftRevisionsRef.current.B = 4;
  r.type("mine", 4);
  r.tick();
  await flush();
  r.storage.full = true; // records and buffers can no longer be written
  r.puts[0].resolve({ source: "another device's copy", language: "cpp", client_revision: 9 });
  await flush();
  r.shared.serverDraftRef.current.B = "cpp\nsomething else";
  r.tick();
  await flush();
  assert.equal(r.puts.length, 1, "a buffer below revision 9 was sent");
});

// R13: the room's own restore loop counts a held problem as not saved on this
// device (the code after restorePaper in client.tsx).
test("the room's restore loop marks a held problem as not saved on this device", () => {
  const from = client.indexOf(
    "      for (const question of questions) {\n        const { workspace, kept, held } = restoredPaper[question.id];"
  );
  const to = client.indexOf("      setQuestionFiles(restoredFiles);", from);
  assert.ok(from >= 0 && to > from);
  const loop = transpile(from, to);
  const marked = [];
  new Function(
    "questions",
    "restoredPaper",
    "markUnsavedOnDevice",
    "keptOnDevice",
    "restoredFiles",
    "restoredActiveFiles",
    "restoredEntrypoints",
    "isCompilationUnit",
    "answersMap",
    "restored",
    loop
  )(
    [{ id: "A" }, { id: "B" }],
    {
      A: { workspace: null, kept: null, held: false },
      B: { workspace: null, kept: { files: [] }, held: true },
    },
    (id, unsaved) => marked.push([id, unsaved]),
    {},
    {},
    {},
    {},
    () => false,
    {},
    []
  );
  assert.deepEqual(marked, [["B", true]]);
});

test("a problem keeps its language when its code cannot be stored", async () => {
  const from = client.indexOf("  async function doSave()");
  const code = transpile(from, client.indexOf("  function handleSave()", from));
  for (const written of [false, true]) {
    let saved = {};
    const dirty = [];
    const scope = {
      questions: [{ id: "A" }],
      activeQ: 0,
      sessionId: "s1",
      writeLocalAnswerBuffer: () => written,
      activeDraftSnapshot: () => ({ language: "python3", source: "print(1)" }),
      setSavedAnswers: (update) => (saved = update(saved)),
      setHasUnsavedChanges: (value) => dirty.push(value),
    };
    const save = new Function(...Object.keys(scope), `${code}; return doSave;`)(
      ...Object.values(scope)
    );
    assert.equal(await save(), written);
    assert.equal(saved.A.language, "python3");
    assert.deepEqual(dirty, written ? [false] : [], "code that is stored nowhere stays unsaved");
  }
});
