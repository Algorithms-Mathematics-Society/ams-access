import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as answerBuffer from "./answer-buffer.ts";

// Review F5 (M4): the room's own restore and dismiss handlers, and the
// notice's wiring into the editor, not only the notice component.
const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const from = client.indexOf("  function dismissKeptDraft(");
const to = client.indexOf("  function clearLocalAnswerBuffer(", from);
assert.ok(from >= 0 && to > from);
const handlers = ts.transpileModule(client.slice(from, to), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const jsxFrom = client.indexOf("{keptDrafts[currentQId] && (");
const jsxTo = client.indexOf(")}", client.indexOf("/>", jsxFrom)) + 2;
const notice = ts.transpileModule(`const element = ${client.slice(jsxFrom + 1, jsxTo - 1)};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;

function room({ locked = false, held = false } = {}) {
  const map = new Map();
  const store = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
  const kept = {
    language: "cpp17",
    files: [{ id: "A:main", name: "main.cpp", content: "device code" }],
    activeFileId: "A:main",
    savedAtMs: 0,
    revision: 3,
  };
  answerBuffer.keep(store, "s1", "A", kept);
  const state = {
    questionFiles: { A: [{ id: "A:main", name: "main.cpp", content: "server code" }] },
    keptDrafts: { A: kept },
    writes: 0,
  };
  const set = (name) => (update) => {
    state[name] = typeof update === "function" ? update(state[name] ?? {}) : update;
  };
  const context = {
    sessionId: "s1",
    localStorage: store,
    keptDrafts: state.keptDrafts,
    setKeptDrafts: set("keptDrafts"),
    setQuestionFiles: set("questionFiles"),
    setQuestionActiveFile: set("activeFile"),
    setQuestionEntrypoints: set("entrypoints"),
    setSelectedLanguage: set("language"),
    setSavedAnswers: set("savedAnswers"),
    LANGUAGE_ID_MAP: { "C++17": "cpp17" },
    normalizeLanguageLabel: (label) => label,
    activeContent: answerBuffer.activeContent,
    writeAnswerBuffer: answerBuffer.write,
    clearKeptDraft: answerBuffer.clearKept,
    draftRevisionsRef: { current: { A: 5 } },
    heldDraftsRef: { current: new Set(held ? ["A"] : []) },
    questions: [{ id: "A" }],
    activeQ: 0,
    editorLocked: locked,
    markUnsavedOnDevice: (label, unsaved) => {
      state.unsaved = unsaved ? [label] : [];
    },
    writeLocalAnswerBuffer: () => {
      state.writes++;
      return true;
    },
  };
  const api = new Function(
    ...Object.keys(context),
    `${handlers}; return { restoreKeptDraft, dismissKeptDraft };`
  )(...Object.values(context));
  return { api, state, store, context };
}

test("Restore puts the kept code back in the editor and the buffer, and clears it", () => {
  const r = room();
  r.api.restoreKeptDraft("A");
  assert.equal(r.state.questionFiles.A[0].content, "device code");
  assert.equal(r.state.language, "C++17");
  const buffer = answerBuffer.read(r.store, "s1", "A");
  assert.equal(buffer.files[0].content, "device code");
  assert.equal(buffer.revision, 5, "at the room's revision, so the next backup sends it");
  assert.equal(answerBuffer.readKept(r.store, "s1", "A"), null);
  assert.deepEqual(r.state.keptDrafts, {});
});

test("Restore does nothing after the bell; the code stays kept", () => {
  const r = room({ locked: true });
  r.api.restoreKeptDraft("A");
  assert.equal(r.state.questionFiles.A[0].content, "server code");
  assert.equal(answerBuffer.read(r.store, "s1", "A"), null);
  assert.ok(answerBuffer.readKept(r.store, "s1", "A"));
});

test("dismissing discards the kept code and lets a held problem save again", () => {
  const r = room({ held: true });
  r.api.dismissKeptDraft("A");
  assert.equal(answerBuffer.readKept(r.store, "s1", "A"), null);
  assert.equal(r.context.heldDraftsRef.current.has("A"), false);
  assert.equal(r.state.writes, 1, "what is on screen is saved on this device");
});

test("the notice is wired to the problem on screen and to the room's handlers", () => {
  const calls = [];
  const element = new Function(
    "React",
    "KeptDraftNotice",
    "keptDrafts",
    "currentQId",
    "restoreKeptDraft",
    "dismissKeptDraft",
    "heldDraftsRef",
    "editorLocked",
    `${notice}; return element;`
  )(
    { createElement: (type, props) => ({ type, props }) },
    "KeptDraftNotice",
    { B: { replacedEarlier: true } },
    "B",
    (label) => calls.push(["restore", label]),
    (label) => calls.push(["dismiss", label]),
    { current: new Set(["B"]) },
    true
  );
  assert.equal(element.type, "KeptDraftNotice");
  assert.equal(element.props.onlyInMemory, true);
  assert.equal(element.props.replacedEarlier, true);
  assert.equal(element.props.locked, true);
  element.props.onRestore();
  element.props.onDismiss();
  assert.deepEqual(calls, [
    ["restore", "B"],
    ["dismiss", "B"],
  ]);
});

// Mutation N26: Restore from a held problem releases the hold, so the
// restored code is saved and backed up again.
test("Restore of a held problem releases the hold", () => {
  const r = room({ held: true });
  r.api.restoreKeptDraft("A");
  assert.equal(r.context.heldDraftsRef.current.has("A"), false);
  assert.equal(answerBuffer.read(r.store, "s1", "A").files[0].content, "device code");
});
