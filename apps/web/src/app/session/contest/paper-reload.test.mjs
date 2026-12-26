// A paper that arrives again because staff corrected a problem mid contest.
// End to end run of 2026-12-23, bugs 4 and 5.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as answerBuffer from "./answer-buffer.ts";
import * as sourceWorkspace from "./source-workspace.ts";
import { indexAfterReload, restorePaper } from "./draft-workspace.ts";
import {
  expectRejudge,
  newSubmissionHistory,
  refreshSubmissionHistory,
} from "./attempt-adapter.ts";
import { DraftSync } from "./draft-sync.ts";

const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const slice = (from, to) => {
  const start = client.indexOf(from);
  const end = client.indexOf(to, start);
  assert.ok(start >= 0 && end > start, from);
  return ts.transpileModule(client.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
};
// The room's own code from the paper's arrival to the paper on screen.
const applyPaper = slice(
  "      // A paper with nothing in it corrects nothing.",
  "    })().catch((error) => {"
);

const problem = (id, more = {}) => ({ id, judge_engine: "cp", ...more });

function room({ paperShown = true, onScreen = "A" } = {}) {
  const stored = new Map([["ams_active_session", "x".repeat(500)]]);
  const localStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => {
      // A full store still takes a value no longer than the one it replaces.
      if (r.storageFull && value.length > (stored.get(key)?.length ?? 0))
        throw new Error("QuotaExceededError");
      stored.set(key, value);
    },
    removeItem: (key) => stored.delete(key),
  };
  const r = {
    storageFull: false,
    draftSync: new DraftSync(),
    live: { uid: "s1" },
    /** What the paper on screen was built from. */
    revision: { current: null },
    /** Corrections that were put off to the next heartbeat. */
    later: 0,
    /** Pictures of the paper on screen that were given up. */
    released: [],
    paperAssets: { current: ["blob:shown"] },
    serverDrafts: [],
    state: { questionFiles: {}, corrections: 0 },
    opened: [],
    owner: { fullAt: 1_000, history: newSubmissionHistory() },
    unsaved: { current: [] },
    held: { current: new Set() },
    onScreen: { current: onScreen },
    /** What the editor holds, for problems this device could not store. */
    screen: {},
    localStorage,
    write: (id, content, more = {}) =>
      answerBuffer.write(localStorage, "s1", id, {
        language: "cpp23",
        files: [{ id: `${id}:main`, name: "main.cpp", content }],
        activeFileId: `${id}:main`,
        savedAtMs: 1,
        revision: 1,
        ...more,
      }),
  };
  const set = (key) => (value) => {
    r.state[key] = typeof value === "function" ? value(r.state[key]) : value;
  };
  r.load = async (questions) => {
    const scope = {
      questions,
      paperShown,
      localStorage,
      contestId: "c1",
      index: { uid: "c1", title: "Finals", phase: "running", ends_at: null },
      loadedObjectUrls: [],
      paperAssets: r.paperAssets,
      releaseCandidateQuestionAssets: (urls) => r.released.push(...urls),
      readReferenceSheet: () => null,
      referenceRevisionRef: { current: 0 },
      referenceDueRef: { current: false },
      whole: r.whole ?? null,
      statementRevisionRef: r.revision,
      lastStatementRevisionRef: { current: 8 },
      ACTIVE_SESSION_KEY: "ams_active_session",
      readContestScoring: () => null,
      isBell: () => false,
      serverNow: () => 0,
      setContest: () => {},
      setSelectedLanguage: set("language"),
      setContestPhase: () => {},
      setClockSynced: () => {},
      setBellRung: () => {},
      setSessionId: () => {},
      screenDraftRef: { current: (id) => r.screen[id] ?? null },
      indexAfterReload,
      live: r.live,
      isCurrentLoad: () => true,
      readAnswerBuffer: answerBuffer.read,
      ...sourceWorkspace,
      questionFileName: () => "main.cpp",
      restorePaper,
      expectRejudge,
      submissionRefreshRef: { current: r.owner },
      activeProblemRef: r.onScreen,
      unsavedOnDeviceRef: r.unsaved,
      heldDraftsRef: r.held,
      draftSync: r.draftSync,
      mainFileName: (question) => question.starter_filename ?? "main.cpp",
      shownIds: r.shown ?? questions.map((question) => question.id),
      roomStands: paperShown,
      correctLater: () => r.later++,
      readServerDrafts: async () => {
        r.whileReading?.();
        return r.serverDrafts;
      },
      loadedTeamWorkspace: { current: null },
      autoLoadRetriesRef: { current: 2 },
      workspaceIdentity: null,
      markUnsavedOnDevice: (id, unsaved) => {
        if (unsaved && !r.unsaved.current.includes(id)) r.unsaved.current.push(id);
      },
      loadQuestionWithAnswers: (question, answers) =>
        r.opened.push([question.id, answers[question.id]]),
      failRetryable: (message) => assert.fail(message),
      setQuestionFiles: set("questionFiles"),
      setQuestionActiveFile: set("activeFile"),
      setQuestionEntrypoints: set("entrypoints"),
      setSavedAnswers: set("savedAnswers"),
      setRestoredFromDevice: set("restored"),
      setKeptDrafts: set("kept"),
      setHasUnsavedChanges: set("dirty"),
      setActiveQ: set("activeQ"),
      setQuestions: set("questions"),
      setPaperCorrections: set("corrections"),
      setLoadError: set("error"),
      setLoading: set("loading"),
      setLateImages: set("lateImages"),
      setImagesPending: set("imagesPending"),
      leavingWorkspaceRef: { current: false },
      earlyDrafts: null,
    };
    await new Function(...Object.keys(scope), `return (async () => {${applyPaper}})();`)(
      ...Object.values(scope)
    );
  };
  return r;
}

// ── verdicts (bug 4) ──────────────────────────────────────────────────────

const row = (uid, problem_label, verdict) => ({
  uid,
  problem_label,
  verdict,
  status: "completed",
  created_at: "2026-12-23T10:00:00Z",
});

test("a corrected paper makes the next history read a full one", async () => {
  const r = room();
  r.owner.history.rows.set("b1", row("b1", "B", "WA"));
  await r.load([problem("A"), problem("B")]);
  assert.equal(r.owner.fullAt, null);
  assert.equal(r.state.corrections, 1);
});

test("the first paper, and a room with nothing judged, ask for no extra read", async () => {
  const first = room({ paperShown: false, onScreen: "" });
  first.owner.history.rows.set("b1", row("b1", "B", "WA"));
  await first.load([problem("A"), problem("B")]);
  assert.equal(first.state.corrections, 0);
  assert.equal(first.owner.fullAt, 1_000);

  const nothing = room();
  await nothing.load([problem("A"), problem("B")]);
  assert.equal(nothing.state.corrections, 0);
  assert.equal(nothing.owner.fullAt, 1_000, "no verdict here can have changed");
});

test("after a correction, attempts older than the newest page are read again too", async () => {
  const history = newSubmissionHistory();
  let verdict = "WA";
  const list = async (label) =>
    label === "A" ? [row("a1", "A", verdict)] : [row("b2", "B", verdict), row("b1", "B", verdict)];
  const refresh = () => refreshSubmissionHistory(history, ["A", "B"], 2, list);
  await refresh();
  verdict = "AC";
  await refresh();
  assert.equal(history.rows.get("a1").verdict, "WA", "an ordinary read leaves A alone");
  assert.equal(expectRejudge({ fullAt: 1, history }), true);
  await refresh();
  assert.equal(history.rows.get("a1").verdict, "AC");
});

test("the history is read once more a minute or two after a correction", () => {
  const effect = slice(
    "  useEffect(() => {\n    if (!paperCorrections) return;",
    "  const prevSubmissionsRef"
  );
  const run = (paperCorrections, random) => {
    const timers = [];
    const seen = { reads: 0, cleared: 0 };
    const scope = {
      paperCorrections,
      useEffect: (body) => {
        seen.stop = body();
      },
      fetchSubmissionsRef: { current: () => void seen.reads++ },
      Math: { random: () => random },
      setTimeout: (callback, ms) => timers.push({ callback, ms }),
      clearTimeout: () => seen.cleared++,
    };
    new Function(...Object.keys(scope), effect)(...Object.values(scope));
    return { timers, seen };
  };
  assert.equal(run(0, 0).timers.length, 0, "no correction, no read");
  assert.equal(run(1, 0).timers[0].ms, 60_000);
  const { timers, seen } = run(2, 0.5);
  assert.equal(timers[0].ms, 90_000);
  assert.equal(seen.reads, 0);
  timers[0].callback();
  assert.equal(seen.reads, 1);
  seen.stop();
  assert.equal(seen.cleared, 1);
});

// ── the problem on screen, and typed code (bug 5) ─────────────────────────

const paper = (...ids) => ids.map((id) => problem(id));
const text = (r, id) => r.state.questionFiles[id]?.[0].content;

test("a correction leaves the candidate on the problem they are working on", async () => {
  const r = room({ onScreen: "B" });
  r.write("B", "print(1)", { language: "python3" });
  await r.load(paper("A", "B", "C"));
  assert.equal(r.state.activeQ, 1);
  assert.deepEqual(r.opened, [["B", { language: "python3", content: "print(1)" }]]);
});

test("the problem is found by its letter, not by its place", async () => {
  const r = room({ onScreen: "B" });
  await r.load(paper("A", "A2", "B"));
  assert.equal(r.state.activeQ, 2);
  assert.equal(r.opened[0][0], "B");
});

test("a first paper, or one without that problem, opens on the first problem", async () => {
  const first = room({ paperShown: false, onScreen: "B" });
  await first.load(paper("A", "B"));
  assert.equal(first.state.activeQ, 0);
  assert.equal(first.state.language, "C++23");

  const removed = room({ onScreen: "B" });
  removed.write("B", "kept");
  await removed.load(paper("A", "C"));
  assert.equal(removed.state.activeQ, 0);
  assert.equal(removed.opened[0][0], "A");
  assert.equal(answerBuffer.read(removed.localStorage, "s1", "B").files[0].content, "kept");
});

/** What the room has in the editor for a problem. */
const typed = (id, content) => ({
  workspace: {
    files: [{ id: `${id}:main`, name: "main.py", content }],
    activeFileId: `${id}:main`,
    entrypoint: undefined,
    language: "python3",
    recovered: false,
    superseded: false,
  },
  kept: null,
});

test("a correction hands back what the editor holds, whatever was stored or backed up", async () => {
  const r = room({ onScreen: "B" });
  // A backup that was confirmed while the correction loaded is newer than what
  // a list from before it says, and typing is newer than both.
  r.write("A", "old a");
  r.write("B", "old b", { revision: 7 });
  r.serverDrafts = [
    { problem_label: "B", source: "older b", language: "cpp23", client_revision: 9 },
  ];
  r.screen = { A: typed("A", "new a"), B: typed("B", "new b") };
  r.whileReading = () => assert.fail("no problem here is new, so no list is needed");
  await r.load(paper("A", "B"));
  assert.equal(text(r, "A"), "new a");
  assert.equal(text(r, "B"), "new b");
  assert.deepEqual(r.opened, [["B", { language: "python3", content: "new b" }]]);
  assert.deepEqual([...r.held.current], []);
});

test("a problem that a correction adds comes back with the code that was saved for it", async () => {
  const r = room({ onScreen: "A" });
  r.shown = ["A"];
  r.write("A", "old a");
  r.screen = { A: typed("A", "new a") };
  r.serverDrafts = [
    { problem_label: "A", source: "older a", language: "cpp23", client_revision: 9 },
    { problem_label: "C", source: "my c", language: "cpp23", client_revision: 3 },
  ];
  await r.load(paper("A", "C"));
  assert.equal(text(r, "A"), "new a");
  assert.equal(text(r, "C"), "my c");
  assert.equal(r.draftSync.revisions.C, 3);
  assert.equal(r.draftSync.listRead, true);
});

test("a paper that opens without the server's list may not write to the server yet", async () => {
  const r = room({ paperShown: false, onScreen: "" });
  r.serverDrafts = null;
  await r.load(paper("A"));
  assert.equal(r.state.loading, false);
  assert.equal(r.draftSync.listRead, false);
});

test("the paper is as new as the session that was read before it, not as the last heartbeat", async () => {
  const r = room();
  r.live = { uid: "s1", statement_revision: 5 };
  await r.load(paper("A"));
  assert.equal(r.revision.current, 5, "a heartbeat said 8 while this paper was loading");
  // A server that does not say it with the session.
  r.live = { uid: "s1" };
  await r.load(paper("A"));
  assert.equal(r.revision.current, 8);
});

test("images that come after the paper are shown, until a correction brings its own", async () => {
  const r = room({ paperShown: false });
  let show, wanted;
  r.whole = {
    imagesPending: ["B"],
    loadLateImages: async (...given) => void ([show, wanted] = given),
  };
  await r.load([problem("A"), problem("B")]);
  assert.deepEqual(r.state.imagesPending, ["B"]);
  assert.equal(wanted(), true);
  const image = { object_url: "blob:b" };
  show("B", [image], false);
  assert.deepEqual(r.state.lateImages, { B: [image] });
  assert.deepEqual(r.state.imagesPending, ["B"], "one of its images is still missing");
  show("B", null, true);
  assert.deepEqual(r.state.lateImages, { B: [image] });
  assert.deepEqual(r.state.imagesPending, []);
  assert.deepEqual(r.paperAssets.current, ["blob:b"], "released with the paper");

  r.whole = null;
  r.released.length = 0;
  await r.load([problem("A"), problem("B")]);
  assert.equal(wanted(), false, "an image of the old paper is not shown on the new one");
  assert.deepEqual(r.state.lateImages, {});
  assert.deepEqual(r.released, ["blob:b"]);
});

test("a corrected paper with nothing in it does not empty the room", async () => {
  const r = room({ onScreen: "A" });
  await r.load([]);
  assert.equal(r.later, 1);
  assert.deepEqual(r.released, [], "its pictures are still on screen");
  assert.equal(r.state.questions, undefined);
});

test("code this device could not store survives a correction, on every problem", async () => {
  const r = room({ onScreen: "B" });
  r.write("A", "old a");
  r.write("B", "old b");
  // The server's backup is newer than the buffer and older than the editor.
  r.serverDrafts = [
    { problem_label: "B", source: "middle b", language: "cpp23", client_revision: 5 },
  ];
  r.storageFull = true;
  r.unsaved.current = ["A", "B"];
  r.screen = { A: typed("A", "new a"), B: typed("B", "new b") };
  // B is also held: its buffer lost to another copy that could not be stored.
  const offered = { files: [], inMemory: true };
  r.screen.B.kept = offered;
  r.held.current.add("B");
  await r.load(paper("A", "B", "C"));
  assert.equal(text(r, "A"), "new a");
  assert.equal(text(r, "B"), "new b");
  assert.deepEqual(r.opened, [["B", { language: "python3", content: "new b" }]]);
  assert.deepEqual([...r.held.current], ["B"], "B is still written nowhere");
  assert.equal(r.state.kept.B, offered, "and its other copy is still offered");
  assert.deepEqual(r.unsaved.current, ["A", "B"]);
  assert.equal(answerBuffer.read(r.localStorage, "s1", "B").files[0].content, "old b");
});

test("the editor's draft is the last keystroke on screen, else the problem's files", () => {
  const draft = slice("  screenDraftRef.current = (id) => {", "\n  // The local buffer is");
  const files = (content) => [{ id: "main", name: "main.cpp", content }];
  const scope = {
    screenDraftRef: { current: null },
    sessionId: "s1",
    latestActiveDraftRef: {
      current: {
        sessionId: "s1",
        questionId: "B",
        fileId: "main",
        language: "python3",
        files: files("last keystroke"),
      },
    },
    questionFiles: { A: files("a"), B: files("before it") },
    questionActiveFile: {},
    questionEntrypoints: {},
    savedAnswers: { A: { language: "java", content: "" } },
    selectedLanguage: "Python3",
    toLanguageId: (label) => label.toLowerCase(),
    keptDrafts: { A: "offered" },
  };
  new Function(...Object.keys(scope), draft)(...Object.values(scope));
  const read = (id) => {
    const found = scope.screenDraftRef.current(id);
    return found && [found.workspace.files[0].content, found.workspace.language, found.kept];
  };
  assert.deepEqual(read("B"), ["last keystroke", "python3", null]);
  assert.deepEqual(read("A"), ["a", "java", "offered"]);
  assert.equal(read("C"), null);
});

test("a device with no room left still opens the paper", async () => {
  const r = room({ paperShown: false, onScreen: "" });
  r.localStorage.setItem("ams_active_session", '{"id":"s1"}');
  r.storageFull = true;
  await r.load(paper("A", "B"));
  assert.equal(r.state.questions.length, 2);
  assert.equal(r.state.loading, false);
  assert.equal(r.localStorage.getItem("ams_active_session"), '{"id":"s1"}');
});
