// C-03: the heartbeat must ring the bell through the current render's
// handler. The effect is created once per session and outlives many renders,
// so a handler captured at creation keeps a stale `bellRung` (the guard never
// stops it) and a stale draft (its final save writes old code).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { write as writeAnswerBuffer, read as readAnswerBuffer } from "./answer-buffer.ts";
import { DraftSync } from "./draft-sync.ts";

const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

function transpile(text) {
  return ts.transpileModule(text, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve },
  }).outputText;
}

let heartbeatEffect;
const lifted = new Map();
// `markUnsavedOnDevice` is the save's bookkeeping (#535).
const BELL = [
  "handleContestExpiry",
  "handleSave",
  "doSave",
  "writeLocalAnswerBuffer",
  "markUnsavedOnDevice",
];
(function visit(node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(ast) === "useEffect" &&
    node.arguments[0]?.getText(ast).includes("await heartbeat(sessionId)")
  )
    heartbeatEffect = node.arguments[0].getText(ast);
  if (ts.isFunctionDeclaration(node) && [...BELL, "activeDraftSnapshot"].includes(node.name?.text))
    lifted.set(node.name.text, node.getText(ast));
  ts.forEachChild(node, visit);
})(ast);
assert.ok(heartbeatEffect, "contest heartbeat effect must exist");
assert.equal(lifted.size, 6, "bell handlers must exist");

/** One render of the room: the bell handler closed over `context`. */
function render(context) {
  const js = transpile([...lifted.values()].join("\n"));
  return new Function(...Object.keys(context), `${js}; return handleContestExpiry;`)(
    ...Object.values(context)
  );
}

function memoryStore() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => void map.set(key, String(value)),
    removeItem: (key) => void map.delete(key),
  };
}

/** The heartbeat's bell call, isolated: `beat()` reduced to what rings. */
function heartbeatBell(scope) {
  const call = /expiryHandlerRef\.current\(\)|(?<![\w.])handleContestExpiry\(\)/.exec(
    heartbeatEffect
  );
  assert.ok(call, "the heartbeat must ring the bell");
  return new Function(...Object.keys(scope), `return () => ${call[0]};`)(...Object.values(scope));
}

test("the heartbeat rings the bell through the handler ref, never the render-time function", () => {
  assert.match(heartbeatEffect, /expiryHandlerRef\.current\(\)/);
  assert.doesNotMatch(heartbeatEffect, /(?<![\w.])handleContestExpiry\(\)/);
  // The ref must follow every render, or it is the same stale closure.
  assert.match(source, /expiryHandlerRef\.current = handleContestExpiry;/);
});

test("a heartbeat after the bell leaves the Finish review and the submission error alone", () => {
  let submitConfirm = false;
  let submissionError = "Submission refused: the contest has ended.";
  let saves = 0;
  const state = (bellRung) => ({
    bellRung,
    questions: [],
    activeQ: 0,
    sessionId: "session-1",
    setBellRung() {},
    setSubmitConfirm: (value) => (submitConfirm = value),
    setRunSlices() {},
    setSubmissionError: (value) => (submissionError = value),
    unsavedOnDeviceRef: { current: [] },
    // Read by writeLocalAnswerBuffer once #535 lands; harmless before.
    settledDraftsRef: { current: new Set() },
    heldDraftsRef: { current: new Set() },
    setUnsavedOnDevice() {},
    setSavedAnswers() {},
    setHasUnsavedChanges() {},
    localStorage: {
      getItem: () => null,
      setItem: () => void saves++,
      removeItem() {},
    },
    Date,
  });
  // The render the effect was created in (no bell yet), and the current one.
  const atEffectCreation = render(state(false));
  const expiryHandlerRef = { current: render(state(true)) };
  const ring = heartbeatBell({ expiryHandlerRef, handleContestExpiry: atEffectCreation });
  // The countdown already rang; the candidate opened the Finish review.
  submitConfirm = true;
  ring();
  assert.equal(submitConfirm, true, "the review dialog was closed under the candidate");
  assert.notEqual(submissionError, null, "the submission error on screen was cleared");
  assert.equal(saves, 0, "a bell that already rang saves nothing again");
});

test("the heartbeat's final save writes the current draft, not the one from an older render", () => {
  const store = memoryStore();
  const file = (content) => [{ id: "A:main", name: "a.cpp", content }];
  const state = (editorFiles, activeQ) => ({
    bellRung: false,
    questions: [{ id: "A" }, { id: "B" }],
    activeQ,
    sessionId: "session-1",
    editorFiles,
    activeFileId: activeQ === 0 ? "A:main" : "B:main",
    selectedLanguage: "C++23",
    toLanguageId: () => "cpp",
    questionEntrypoints: {},
    latestActiveDraftRef: {
      current: {
        sessionId: "session-1",
        questionId: "B",
        fileId: "B:main",
        source: "B1",
        language: "cpp",
        files: [{ id: "B:main", name: "b.cpp", content: "B1" }],
      },
    },
    localStorage: store,
    writeAnswerBuffer,
    draftSync: Object.assign(new DraftSync(), { listRead: true, revisions: { A: 7, B: 3 } }),
    unsavedOnDeviceRef: { current: [] },
    // Read by writeLocalAnswerBuffer once #535 lands; harmless before.
    settledDraftsRef: { current: new Set() },
    heldDraftsRef: { current: new Set() },
    setUnsavedOnDevice() {},
    setSavedAnswers() {},
    setHasUnsavedChanges() {},
    setBellRung() {},
    setSubmitConfirm() {},
    setRunSlices() {},
    setSubmissionError() {},
    Date,
  });
  // The effect was re-created on a network blip: question A open, content A0.
  const atEffectCreation = render(state(file("A0 (old)"), 0));
  // Since then the candidate typed more in A and moved to B.
  writeAnswerBuffer(store, "session-1", "A", {
    language: "cpp",
    files: file("A1 (newest work)"),
    activeFileId: "A:main",
    savedAtMs: 1,
    revision: 7,
  });
  const current = render(state([{ id: "B:main", name: "b.cpp", content: "B1" }], 1));
  const ring = heartbeatBell({
    expiryHandlerRef: { current: current },
    handleContestExpiry: atEffectCreation,
  });
  ring();
  assert.equal(
    readAnswerBuffer(store, "session-1", "A").files[0].content,
    "A1 (newest work)",
    "the bell's final save replaced the newest draft of question A with an older copy"
  );
  assert.equal(readAnswerBuffer(store, "session-1", "B").files[0].content, "B1");
});
