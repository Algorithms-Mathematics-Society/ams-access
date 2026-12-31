import { roomSource } from "./room-source.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import { teamSubmissionBlock } from "./team-workspace-entry.ts";
import { attemptLimitError } from "./attempt-limits.ts";
import { defaultStarterFor } from "./components/language.ts";
import { readRetryRecord, replayDiffers, sendableDraft } from "./submission-state.ts";
import { DraftSync } from "./draft-sync.ts";
import { sameDraft } from "./answer-buffer.ts";

const source = roomSource();
const ast = ts.createSourceFile(
  "client.tsx",
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);

function functionSource(name) {
  let found;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node.getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(found, `${name} must remain an actual contest handler`);
  return found;
}

const handlers = ts.transpileModule(
  [
    "handleLanguageChange",
    "handleCodeChange",
    "handleResetCode",
    "activeDraftSnapshot",
    "writeLocalAnswerBuffer",
    "markUnsavedOnDevice",
    "doSave",
    "handleSave",
    "triggerRun",
    "handleSubmitSolution",
  ]
    .map(functionSource)
    .join("\n"),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }
).outputText;

let committedSnapshot;
function findCommit(node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(ast) === "useLayoutEffect" &&
    node.arguments[0]?.getText(ast).includes("latestActiveDraftRef.current =")
  ) {
    committedSnapshot = node.arguments[0].getText(ast);
  }
  ts.forEachChild(node, findCommit);
}
findCommit(ast);
assert.ok(
  committedSnapshot,
  "the committed editor must update the draft snapshot in a layout effect"
);
const commitSnapshot = ts.transpileModule(`const commit = ${committedSnapshot};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

let afterDrawing;
function findEffect(node) {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(ast) === "useEffect" &&
    /^\(\) => \{[^}]*\bwriteLocalAnswerBuffer\(\)/.test(node.arguments[0]?.getText(ast))
  )
    afterDrawing = node.arguments[0].getText(ast);
  ts.forEachChild(node, findEffect);
}
findEffect(ast);
assert.ok(afterDrawing, "what the screen shows is stored after drawing");

function fixture(overrides = {}) {
  const entries = new Map();
  const retryEntries = new Map();
  const pending = [];
  const files = [
    { id: "A:main", name: "main.cpp", content: "old" },
    { id: "A:scratch", name: "scratch.cpp", content: "notes" },
  ];
  const state = {
    questions: [{ id: "A" }],
    activeQ: 0,
    sessionId: "session-1",
    questionFiles: { A: files },
    questionActiveFile: { A: "A:main" },
    questionEntrypoints: {},
    editorFiles: files,
    activeFileId: "A:main",
    selectedLanguage: "C++23",
    editorLocked: false,
    teamPartReadOnly: false,
    desktopTeamRoom: false,
    teamSubmissionBlock,
    formatSource: (source) => source,
    resolveLanguageBundle: (language) => language,
    latestActiveDraftRef: {
      current: {
        sessionId: "session-1",
        questionId: "A",
        fileId: "A:main",
        source: "old",
        language: "cpp23",
        files,
      },
    },
    unsavedOnDeviceRef: { current: [] },
    storedByKeyRef: { current: null },
    sameDraft,
    settledDraftsRef: { current: new Set() },
    heldDraftsRef: { current: new Set() },
    staleReplayConfirmedRef: { current: null },
    setArmedReplay: () => {},
    armedReplay: null,
    readRetryRecord,
    replayDiffers,
    sendableDraft,
    draftSync: Object.assign(new DraftSync(), { listRead: true }),
    setQuestionFiles: (update) => pending.push(update),
    setHasUnsavedChanges: () => {},
    setUnsavedOnDevice: () => {},
    setSavedAnswers: () => {},
    writeAnswerBuffer: (store, sessionId, questionId, answer) => {
      entries.set(`${sessionId}:${questionId}`, structuredClone(answer));
      return true;
    },
    toLanguageId: (value) => (value === "Python 3" ? "python3" : "cpp23"),
    attemptLimitError,
    workspaceFromFiles: () => {
      throw new Error("legacy fixture must not enter multi-file path");
    },
    normalizeLanguageLabel: (value) => value,
    questionFileName: (_question, language) => (language === "Python 3" ? "main.py" : "main.cpp"),
    isPristineStarter: () => false,
    defaultStarterFor,
    setSelectedLanguage: () => {},
    isRunning: false,
    runInFlightRef: { current: false },
    runVisitRef: { current: 0 },
    setRunMode: () => {},
    setIsRunning: () => {},
    resetRunPanelState: () => {},
    setSubmitError: () => {},
    submissionFailure: null,
    setRunSourceSnapshot: (value) => (state.runSourceSnapshot = value),
    runAgainstSamples: async (_session, payload) => {
      state.runPayload = payload;
      return { uid: "run-1" };
    },
    patchRun: () => {},
    pollRun: async () => {},
    ProctorApiError: class extends Error {},
    submitInFlightRef: { current: false },
    submitPressRef: { current: 0 },
    exitInFlightRef: { current: false },
    submitKeyRef: { current: null },
    acknowledgedSubmitKeysRef: { current: {} },
    earlierRowsShownRef: { current: {} },
    retryStore: { getItem: () => null, setItem: () => true, removeItem() {} },
    setIsSubmitting: () => {},
    setSubmittingFor: () => {},
    setSubmissionError: () => {},
    newIdempotencyKey: () => "submit-1",
    submitSolution: async (_session, payload) => {
      state.submitPayload = payload;
      return { uid: "submission-1", status: "queued" };
    },
    serverNow: () => 0,
    allSubmissionsList: [],
    isSubmitReceipt: (value) => typeof value?.uid === "string" && typeof value.status === "string",
    setSubmittedSources: () => {},
    setResultSelections: () => {},
    submissionRefreshRef: { current: null },
    fetchSubmissions: async () => {},
    localStorage: {
      getItem: (key) => retryEntries.get(key) ?? null,
      setItem: (key, value) => retryEntries.set(key, String(value)),
      removeItem: (key) => retryEntries.delete(key),
    },
    ...overrides,
  };
  const api = new Function(
    ...Object.keys(state),
    `${handlers}; const currentQId = "A"; const drawn = ${afterDrawing}; return { drawn, handleLanguageChange, handleCodeChange, handleResetCode, handleSave, writeLocalAnswerBuffer, triggerRun, handleSubmitSolution };`
  )(...Object.values(state));
  return {
    api,
    entries,
    state,
    commit: () =>
      new Function(
        ...Object.keys(state),
        "currentQId",
        "currentCode",
        `${commitSnapshot}; commit();`
      )(
        ...Object.values(state),
        "A",
        state.editorFiles.find((file) => file.id === state.activeFileId)?.content ?? ""
      ),
    flush: () =>
      pending.splice(0).forEach((update) => (state.questionFiles = update(state.questionFiles))),
  };
}

test("reset restores the question template immediately without changing scratch files", () => {
  const { api, entries, state, flush } = fixture();
  state.questions[0].starter_code = "question template";
  api.handleCodeChange("edited answer");
  api.handleResetCode();
  const draft = entries.get("session-1:A");
  assert.equal(draft.files[0].content, "question template");
  assert.equal(draft.files[1].content, "notes");
  flush();
  assert.equal(state.questionFiles.A[0].content, "question template");
});

test("reset falls back to the language starter when the question has no template", () => {
  const { api, entries } = fixture();
  api.handleResetCode();
  assert.equal(entries.get("session-1:A").files[0].content, defaultStarterFor("C++23"));
});

for (const language of ["Python3", "PyPy3", "C"]) {
  test(`reset uses the ${language} template rather than the question's C++ starter`, () => {
    const { api, entries, state } = fixture({ selectedLanguage: language });
    state.questions[0].starter_code = "using namespace std;";
    api.handleResetCode();
    assert.equal(entries.get("session-1:A").files[0].content, defaultStarterFor(language));
    assert.doesNotMatch(entries.get("session-1:A").files[0].content, /using namespace std/);
  });
}

for (const overrides of [{ editorLocked: true }, { activeFileId: "A:scratch" }]) {
  test(`reset rejects locked or scratch context: ${JSON.stringify(overrides)}`, () => {
    const { api, entries } = fixture(overrides);
    api.handleResetCode();
    assert.equal(entries.size, 0);
  });
}

test("each edit reaches the local buffer before React commits, preserving scratch tabs", async () => {
  const { api, entries, flush } = fixture();
  api.handleCodeChange("first");
  api.handleCodeChange("second");
  const draft = entries.get("session-1:A");
  assert.equal(draft.files.find((file) => file.id === "A:main")?.content, "second");
  assert.equal(draft.files.find((file) => file.id === "A:scratch")?.content, "notes");
  await api.handleSave();
  assert.equal(entries.get("session-1:A").files[0].content, "second");
  flush();
  assert.equal(api.writeLocalAnswerBuffer(), true); // stale redirect closure
  assert.equal(entries.get("session-1:A").files[0].content, "second");
});

test("one key is stored once, and at once", () => {
  const written = [];
  let full = false;
  const { api, state, commit, flush } = fixture({
    writeAnswerBuffer: (_store, _session, _question, answer) => (
      written.push(answer.files.map((file) => file.content).join("|")),
      !full
    ),
  });
  const draw = () => {
    flush();
    state.editorFiles = state.questionFiles.A;
    commit();
    api.drawn();
  };
  const since = () => written.splice(0);
  api.handleCodeChange("a");
  assert.deepEqual(since(), ["a|notes"], "before anything is drawn");
  draw();
  assert.deepEqual(since(), [], "not the same text again");
  api.drawn();
  assert.deepEqual(since(), ["a|notes"], "another reason to store it counts");

  api.handleCodeChange("ab");
  api.handleCodeChange("abc");
  draw();
  assert.deepEqual(since(), ["ab|notes", "abc|notes"], "two keys before one drawing");

  api.handleCodeChange("abcd");
  state.questionFiles.A = state.questionFiles.A.map((file) =>
    file.id === "A:scratch" ? { ...file, content: "more notes" } : file
  );
  since();
  draw();
  assert.deepEqual(since(), ["abcd|more notes"], "what is on the screen is something else");

  full = true;
  api.handleCodeChange("abcde");
  since();
  full = false;
  draw();
  assert.deepEqual(since(), ["abcde|more notes"], "the first write failed, so it is tried again");
});

test("an immediate language switch keeps the last uncommitted edit and every tab", async () => {
  const { api, entries } = fixture();
  api.handleCodeChange("latest code");
  api.handleLanguageChange("Python 3");
  api.handleCodeChange("latest code plus one");
  const draft = entries.get("session-1:A");
  assert.equal(draft.language, "python3");
  assert.deepEqual(
    draft.files.map(({ name, content }) => ({ name, content })),
    [
      { name: "main.py", content: "latest code plus one" },
      { name: "scratch.cpp", content: "notes" },
    ]
  );
  await api.handleSave();
  assert.equal(entries.get("session-1:A").files[0].content, "latest code plus one");
});

test("a committed scratch-tab change replaces the immediate snapshot before later saves", () => {
  const { api, entries, state, commit, flush } = fixture();
  api.handleCodeChange("new main");
  flush();
  state.questionFiles.A = state.questionFiles.A.map((file) =>
    file.id === "A:scratch" ? { ...file, content: "new scratch" } : file
  );
  state.questionActiveFile.A = "A:scratch";
  state.editorFiles = state.questionFiles.A;
  state.activeFileId = "A:scratch";
  commit();
  api.writeLocalAnswerBuffer(); // old render's writer must use the committed snapshot
  assert.equal(entries.get("session-1:A").activeFileId, "A:scratch");
  assert.deepEqual(
    entries.get("session-1:A").files.map((file) => file.content),
    ["new main", "new scratch"]
  );
});

test("Run and Submit send the latest edit before React commits it", async () => {
  const { api, state } = fixture();
  api.handleLanguageChange("Python 3");
  api.handleCodeChange("fresh solution");
  await api.triggerRun();
  await api.handleSubmitSolution();
  assert.equal(state.runPayload.source, "fresh solution");
  assert.equal(state.runPayload.language, "python3");
  assert.equal(state.runSourceSnapshot.source, "fresh solution");
  assert.equal(state.runSourceSnapshot.filename, "main.py");
  assert.equal(state.submitPayload.source, "fresh solution");
  assert.equal(state.submitPayload.language, "python3");
});

test("a snapshot from another session cannot be written under this session", () => {
  const { api, entries, state } = fixture();
  state.latestActiveDraftRef.current.sessionId = "previous-session";
  state.latestActiveDraftRef.current.files = [{ id: "A:main", name: "main.cpp", content: "other" }];
  api.writeLocalAnswerBuffer();
  assert.equal(entries.get("session-1:A").files[0].content, "old");
});

test("teammate views keep Run but reject editing, reset, language mutation and scored Submit", async () => {
  let error = null;
  const h = fixture({
    teamPartReadOnly: true,
    desktopTeamRoom: true,
    lobbyState: {
      status: "team",
      board: {
        phase: { name: "locked" },
        allocation: { locked: true },
        parts: [
          { problem_label: "A", holder: "Teammate", holder_is_me: false },
          { problem_label: "B", holder: "Me", holder_is_me: true },
        ],
      },
    },
    setSubmissionError: (value) => {
      error = value;
    },
  });
  h.api.handleCodeChange("unauthorized edit");
  h.api.handleLanguageChange("Python 3");
  h.api.handleResetCode();
  h.flush();
  assert.equal(h.state.questionFiles.A[0].content, "old");
  await h.api.triggerRun();
  assert.equal(h.state.runPayload.problemLabel, "A");
  await h.api.handleSubmitSolution();
  assert.equal(h.state.submitPayload, undefined);
  assert.equal(error, "Held by Teammate");
});

test("scored Submit rechecks the server deadline at click time", async () => {
  let error = null;
  const h = fixture({
    desktopTeamRoom: true,
    lobbyState: {
      status: "team",
      sampledAt: 0,
      board: {
        phase: { name: "locked" },
        allocation: { locked: true },
        server_time: "2026-11-11T10:00:00Z",
        submission: { deadline: "2026-11-11T10:00:00Z", submitted_revision: null },
        parts: [{ problem_label: "A", holder: "Me", holder_is_me: true }],
      },
    },
    setSubmissionError: (value) => {
      error = value;
    },
  });
  await h.api.handleSubmitSolution();
  assert.equal(h.state.submitPayload, undefined);
  assert.equal(error, "The team submission deadline has passed.");
});

// Review F2: a problem whose losing text could not be stored aside is held:
// editing it must not overwrite the device buffer that still holds that text.
test("a held problem's buffer is not written until the candidate chooses", () => {
  const { api, entries, state } = fixture();
  state.heldDraftsRef.current.add("A");
  assert.equal(api.writeLocalAnswerBuffer(), false);
  api.handleCodeChange("typed while held");
  assert.equal(entries.has("session-1:A"), false);
  state.heldDraftsRef.current.delete("A");
  api.handleCodeChange("typed after choosing");
  assert.equal(entries.get("session-1:A").files[0].content, "typed after choosing");
});
