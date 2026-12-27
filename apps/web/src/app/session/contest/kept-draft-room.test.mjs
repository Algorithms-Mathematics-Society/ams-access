import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as answerBuffer from "./answer-buffer.ts";
import { DraftSync } from "./draft-sync.ts";

// Review F5 (M4): the room's own restore and dismiss handlers, and the
// notice's wiring into the editor, not only the notice component.
const client = roomSource();
const from = client.indexOf("  function offerKeptDraft(");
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
    keepDraft: answerBuffer.keep,
    keepWouldDrop: answerBuffer.keepWouldDrop,
    readKeptDraft: answerBuffer.readKept,
    dropNewestKeptDraft: answerBuffer.dropNewestKept,
    swapKeptDraft: answerBuffer.swapKept,
    activeDraftSnapshot: () => ({
      language: "cpp17",
      files: state.questionFiles.A,
      fileId: "A:main",
      source: state.questionFiles.A[0].content,
    }),
    draftSync: Object.assign(new DraftSync(), { listRead: true, revisions: { A: 5 } }),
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
  // A fresh render's handlers: they close over the kept drafts of that render.
  const fresh = () =>
    new Function(
      ...Object.keys(context),
      `${handlers}; return { restoreKeptDraft, dismissKeptDraft };`
    )(...Object.values({ ...context, keptDrafts: state.keptDrafts }));
  return {
    get api() {
      return fresh();
    },
    state,
    store,
    context,
  };
}

// Model check (D1, explicit Restore, 7 events): Restore replaced newer code
// in the editor and it was gone everywhere. Restore now swaps: the editor's
// code becomes the kept copy offered, so Restore undoes itself.
test("Restore swaps the kept code with the editor's, which is kept in its place", () => {
  const r = room();
  r.state.questionFiles.A = [{ id: "A:main", name: "main.cpp", content: "newer edits" }];
  r.api.restoreKeptDraft("A");
  assert.equal(r.state.questionFiles.A[0].content, "device code");
  assert.equal(r.state.language, "C++17");
  const buffer = answerBuffer.read(r.store, "s1", "A");
  assert.equal(buffer.files[0].content, "device code");
  assert.equal(buffer.revision, 5, "at the room's revision, so the next backup sends it");
  assert.equal(answerBuffer.readKept(r.store, "s1", "A").files[0].content, "newer edits");
  assert.equal(r.state.keptDrafts.A.files[0].content, "newer edits");
  // Restore again: back to the newer edits, the device code kept.
  r.api.restoreKeptDraft("A");
  assert.equal(r.state.questionFiles.A[0].content, "newer edits");
  assert.equal(answerBuffer.read(r.store, "s1", "A").files[0].content, "newer edits");
  assert.equal(answerBuffer.readKept(r.store, "s1", "A").files[0].content, "device code");
});

test("Restore that cannot save changes nothing and keeps everything", () => {
  const r = room();
  r.state.questionFiles.A = [{ id: "A:main", name: "main.cpp", content: "newer edits" }];
  r.store.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  r.api.restoreKeptDraft("A");
  assert.equal(r.state.questionFiles.A[0].content, "newer edits");
  assert.equal(r.state.keptDrafts.A.restoreFailed, true);
  assert.equal(answerBuffer.readKept(r.store, "s1", "A").files[0].content, "device code");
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
  assert.deepEqual(r.state.keptDrafts, {});
  assert.equal(r.context.heldDraftsRef.current.has("A"), false);
  assert.equal(r.state.writes, 1, "what is on screen is saved on this device");
});

// The notice as the room renders it, from the room's own state.
function renderNotice(state, calls) {
  return new Function(
    "React",
    "KeptDraftNotice",
    "keptDrafts",
    "currentQId",
    "restoreKeptDraft",
    "dismissKeptDraft",
    "heldDraftsRef",
    "editorLocked",
    "hiddenKeptNotices",
    "setHiddenKeptNotices",
    "panelsSuspended",
    `${notice}; return element;`
  )(
    { createElement: (type, props) => ({ type, props }) },
    "KeptDraftNotice",
    state.keptDrafts,
    "B",
    (label) => calls.push(["restore", label]),
    (label) => calls.push(["dismiss", label]),
    { current: new Set(["B"]) },
    true,
    state.hidden,
    (update) => {
      state.hidden = update(state.hidden);
    },
    false
  );
}

test("the notice is wired to the problem on screen and to the room's handlers", () => {
  const calls = [];
  const copyOfB = { more: 2, droppedOldest: true };
  const state = { keptDrafts: { B: copyOfB }, hidden: { A: {} } };
  const element = renderNotice(state, calls);
  assert.equal(element.type, "KeptDraftNotice");
  assert.equal(element.props.onlyInMemory, true);
  assert.equal(element.props.more, 2);
  assert.equal(element.props.droppedOldest, true);
  assert.equal(element.props.locked, true);
  assert.equal(element.props.hidden, false, "A's choice does not hide B's notice");
  element.props.onRestore();
  element.props.onDismiss();
  assert.deepEqual(calls, [
    ["restore", "B"],
    ["dismiss", "B"],
  ]);
});

// Mutant K6 and review of #541, nit 4b: Hide puts B's notice away for the
// copy on screen; Show brings it back; a copy kept later shows again.
test("Hide holds for the copy it hid, and a copy kept later shows again", () => {
  const state = { keptDrafts: { B: { more: 0 } }, hidden: {} };
  renderNotice(state, []).props.onHide();
  assert.equal(renderNotice(state, []).props.hidden, true);
  assert.ok("A" in state.hidden === false);
  renderNotice(state, []).props.onShow();
  assert.equal(renderNotice(state, []).props.hidden, false);
  renderNotice(state, []).props.onHide();
  state.keptDrafts = { B: { more: 1 } };
  assert.equal(renderNotice(state, []).props.hidden, false, "a new copy stayed hidden");
});

// Mutation N26: Restore from a held problem releases the hold, so the
// restored code is saved and backed up again.
test("Restore of a held problem releases the hold", () => {
  const r = room({ held: true });
  r.api.restoreKeptDraft("A");
  assert.equal(r.context.heldDraftsRef.current.has("A"), false);
  assert.equal(answerBuffer.read(r.store, "s1", "A").files[0].content, "device code");
});

// Dismiss discards only the copy offered; an older kept copy is offered next.
test("Dismiss discards the offered copy and offers the next one", () => {
  const r = room();
  answerBuffer.keep(r.store, "s1", "A", {
    language: "cpp17",
    files: [{ id: "A:main", name: "main.cpp", content: "newer device code" }],
    activeFileId: "A:main",
    savedAtMs: 0,
    revision: 4,
  });
  r.state.keptDrafts = { A: answerBuffer.readKept(r.store, "s1", "A") };
  assert.equal(r.state.keptDrafts.A.more, 1);
  r.api.dismissKeptDraft("A");
  assert.equal(r.state.keptDrafts.A.files[0].content, "device code");
  r.api.dismissKeptDraft("A");
  assert.deepEqual(r.state.keptDrafts, {});
});

// Mutation R4: a swap whose buffer write fails keeps the copy it would have
// restored (and the editor's code it kept first).
test("a swap whose buffer write fails keeps the kept copy", () => {
  const r = room();
  const current = {
    language: "cpp17",
    files: [{ id: "A:main", name: "main.cpp", content: "editor code" }],
    activeFileId: "A:main",
    savedAtMs: 0,
    revision: 5,
  };
  const restored = answerBuffer.swapKept(r.store, "s1", "A", current, () => false);
  assert.equal(restored, null);
  const kept = answerBuffer.readKept(r.store, "s1", "A");
  assert.equal(kept.files[0].content, "device code");
  assert.equal(kept.more, 1, "the editor's code is kept too");
});

// Mutation R24: dismissing a copy held only in memory discards that copy,
// never a stored one; the stored copy is offered next.
test("dismissing a copy held only in memory leaves the stored copies", () => {
  const r = room();
  r.state.keptDrafts = {
    A: {
      language: "cpp17",
      files: [{ id: "A:main", name: "main.cpp", content: "memory only" }],
      activeFileId: "A:main",
      savedAtMs: 0,
      revision: 3,
      inMemory: true,
    },
  };
  r.api.dismissKeptDraft("A");
  assert.equal(answerBuffer.readKept(r.store, "s1", "A").files[0].content, "device code");
  assert.equal(r.state.keptDrafts.A.files[0].content, "device code");
});

const copyOf = (content, revision = 1) => ({
  language: "cpp17",
  files: [{ id: "A:main", name: "main.cpp", content }],
  activeFileId: "A:main",
  savedAtMs: 0,
  revision,
});
const keptTexts = (store) => {
  const raw = JSON.parse(store.getItem("ams_contest_answer_kept:s1:A") ?? "null");
  return (raw?.copies ?? []).map((copy) => copy.files[0].content);
};

// Mutant D10: a successful Restore takes the problem off the "not saved on
// this device" list: the restored code is now in its buffer.
test("a successful Restore clears the problem's not-saved mark", () => {
  const r = room();
  r.state.unsaved = ["A"];
  r.state.questionFiles.A = [{ id: "A:main", name: "main.cpp", content: "newer edits" }];
  r.api.restoreKeptDraft("A");
  assert.equal(answerBuffer.read(r.store, "s1", "A").files[0].content, "device code");
  assert.deepEqual(r.state.unsaved, []);
});

// Review of 39743e4: Restore of a copy held only in memory kept the editor's
// code with `keep`, which drops the oldest stored copy when three are kept.
// Review of #541: refusing that every time ("Restore again to retry") left
// no way forward. With the list full, the first press says so and changes
// nothing; the notice's one action then discards the oldest stored copy and
// completes the Restore. Nothing is dropped without that press.
test("Restore of a held copy with three copies stored asks, then makes room", () => {
  const r = room({ held: true });
  for (const text of ["K2", "K3"]) answerBuffer.keep(r.store, "s1", "A", copyOf(text));
  assert.deepEqual(keptTexts(r.store), ["K3", "K2", "device code"]);
  r.state.keptDrafts = { A: { ...copyOf("memory only", 3), inMemory: true } };
  r.state.questionFiles.A = [{ id: "A:main", name: "main.cpp", content: "editor code" }];
  r.api.restoreKeptDraft("A");
  assert.deepEqual(keptTexts(r.store), ["K3", "K2", "device code"], "a stored copy was dropped");
  assert.equal(r.state.questionFiles.A[0].content, "editor code", "nothing changed");
  assert.equal(r.state.keptDrafts.A.listFull, true, "the list is full, not the storage");
  // The explicit action: the oldest stored copy goes, the Restore completes.
  r.api.restoreKeptDraft("A");
  assert.equal(r.state.questionFiles.A[0].content, "memory only");
  assert.deepEqual(keptTexts(r.store), ["editor code", "K3", "K2"]);
  assert.equal(r.context.heldDraftsRef.current.has("A"), false);
});

test("a held-copy Restore that storage refuses is not taken for a full list", () => {
  const r = room({ held: true });
  r.state.keptDrafts = { A: { ...copyOf("memory only", 3), inMemory: true } };
  r.store.setItem = () => {
    throw new Error("QuotaExceededError");
  };
  r.api.restoreKeptDraft("A");
  assert.equal(r.state.keptDrafts.A.restoreFailed, true);
  assert.notEqual(r.state.keptDrafts.A.listFull, true);
  assert.deepEqual(keptTexts(r.store), ["device code"]);
});

// Review of 39743e4: with device storage full, the room says that discarding
// kept copies frees space, when there are kept copies to discard.
test("the storage-full banner says discarding kept copies frees space", () => {
  const from = client.indexOf("{activeUnsavedOnDevice && (");
  const to = client.indexOf("/>", from) + 2;
  assert.ok(from >= 0 && to > from);
  const js = ts.transpileModule(`const element = ${client.slice(from + 1, to)};`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
  }).outputText;
  const render = (keptDrafts) =>
    new Function(
      "React",
      "Banner",
      "activeUnsavedOnDevice",
      "keptDrafts",
      `${js}; return element;`
    )({ createElement: (type, props) => ({ type, props }) }, "Banner", true, keptDrafts).props
      .description;
  assert.match(render({ A: {} }), /Discarding kept copies of your code frees space/);
  assert.doesNotMatch(render({}), /kept copies/);
});
