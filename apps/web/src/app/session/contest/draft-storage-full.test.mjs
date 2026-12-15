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
    setInterval: (f) => {
      tick = f;
      return 1;
    },
    clearInterval: () => {},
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
    clearKeptDraft: answerBuffer.clearKept,
    keepDraft: answerBuffer.keep,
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

// V23: Restore deletes the durable kept copy only after the restored text is
// in the buffer. If that write fails, the kept copy and the notice stay.
test("a Restore whose buffer write fails keeps the kept copy and the notice", () => {
  const r = room();
  r.type("device text", 2);
  const opened = r.restore({ source: "server text", language: "cpp", client_revision: 5 });
  assert.equal(opened.held, false);
  assert.ok(answerBuffer.readKept(r.store, "s1", "B"));
  r.storage.full = true;
  r.api().restoreKeptDraft("B");
  assert.ok(answerBuffer.readKept(r.store, "s1", "B"), "the kept copy was deleted");
  assert.ok(r.state.keptDrafts.B, "the notice was closed");
  assert.equal(r.state.keptDrafts.B.restoreFailed, true);
  assert.deepEqual(r.state.unsaved, ["B"]);
  r.storage.full = false;
  r.api().restoreKeptDraft("B");
  assert.equal(answerBuffer.readKept(r.store, "s1", "B"), null);
  assert.deepEqual(r.state.keptDrafts, {});
  assert.equal(answerBuffer.read(r.store, "s1", "B").files[0].content, "device text");
  assert.deepEqual(r.state.unsaved, []);
});
