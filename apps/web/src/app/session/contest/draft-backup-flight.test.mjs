import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as draftWorkspace from "./draft-workspace.ts";
import * as answerBuffer from "./answer-buffer.ts";
const { stopsDraftBackup, draftBackup } = draftWorkspace;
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
  constructor(status) {
    super();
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
    draftBackupOffRef: { current: false },
    serverDraftRef: { current: {} },
    draftRevisionsRef: { current: {} },
    localStorage: {},
    readAnswerBuffer: () => ({}),
    draftBackup: () => ({ source: "draft", language: "cpp" }),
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
    adoptBackupRevision: () => {},
    useEffect: (f) => {
      cleanup = f();
    },
    setInterval: (f) => {
      tick = f;
      return 1;
    },
    clearInterval: () => {},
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
  assert.deepEqual(h.context.serverDraftRef.current, {});
  assert.deepEqual(h.context.draftRevisionsRef.current, {});
  h.tick();
  assert.equal(h.calls(), 2);
  h.resolve();
  await flush();
  assert.equal(h.context.serverDraftRef.current.p1, "cpp\ndraft");
  assert.equal(h.context.draftRevisionsRef.current.p1, 1);
});
test("a failed old backup cannot disable the new session's backups", async () => {
  const h = harness();
  h.tick();
  h.stop();
  h.reject();
  await flush();
  assert.equal(h.context.draftBackupOffRef.current, false);
  assert.equal(h.context.draftBackupFlightRef.current, false);
});
test("a current permanent failure still stops backups", async () => {
  const h = harness();
  h.tick();
  h.reject();
  await flush();
  assert.equal(h.context.draftBackupOffRef.current, true);
  h.tick();
  assert.equal(h.calls(), 1);
});
test("the next backup sends the draft after a transient network failure", async () => {
  const h = harness();
  h.tick();
  h.reject(0);
  await flush();
  assert.equal(h.context.draftBackupOffRef.current, false);
  h.tick();
  assert.equal(h.calls(), 2);
  h.resolve();
  await flush();
  assert.equal(h.context.serverDraftRef.current.p1, "cpp\ndraft");
});

// B-13: the real effect with the real buffer and backup modules, several
// problems, and one PUT per call that the test settles by hand.
function room(labels) {
  const store = new Map();
  const puts = [];
  let tick;
  const context = {
    sessionId: "s1",
    questions: labels.map((id) => ({ id })),
    DRAFT_BACKUP_MS: 45000,
    draftBackupFlightRef: { current: false },
    draftBackupOffRef: { current: false },
    serverDraftRef: { current: {} },
    draftRevisionsRef: { current: {} },
    localStorage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key),
    },
    readAnswerBuffer: answerBuffer.read,
    adoptBackupRevision: answerBuffer.adoptBackupRevision,
    draftBackup,
    saveDraft: (_session, label, body) =>
      new Promise((resolve, reject) => puts.push({ label, body, resolve, reject })),
    ProctorApiError: ApiError,
    stopsDraftBackup,
    skipsDraftBackup: draftWorkspace.skipsDraftBackup,
    useEffect: (f) => void f(),
    setInterval: (f) => {
      tick = f;
      return 1;
    },
    clearInterval: () => {},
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
      revision: context.draftRevisionsRef.current[label] ?? 0,
    });
  return {
    context,
    puts,
    type,
    tick: () => tick(),
    buffer: (label) => answerBuffer.read(context.localStorage, "s1", label),
  };
}

test("text typed while a backup is in flight still wins the restore after a crash", async () => {
  const r = room(["A"]);
  r.context.draftRevisionsRef.current.A = 4;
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
  assert.equal(answerBuffer.chooseRestore(r.buffer("A"), server), "buffer");
});

test("a backup answered with another device's newer copy leaves the buffer's revision alone", async () => {
  const r = room(["A"]);
  r.context.draftRevisionsRef.current.A = 4;
  r.type("A", "mine");
  r.tick();
  await flush();
  const other = { source: "from the spare machine", language: "cpp", client_revision: 9 };
  r.puts[0].resolve(other);
  await flush();
  assert.equal(r.buffer("A").revision, 4);
  assert.equal(answerBuffer.chooseRestore(r.buffer("A"), other), "server");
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
  assert.equal(r.context.draftBackupOffRef.current, false);
});

test("only a refusal of that one draft is skipped", () => {
  const { skipsDraftBackup } = draftWorkspace;
  for (const status of [400, 404, 413, 422]) assert.equal(skipsDraftBackup(status), true);
  for (const status of [0, 401, 403, 408, 409, 426, 429, 500, 502, 503])
    assert.equal(skipsDraftBackup(status), false);
});
