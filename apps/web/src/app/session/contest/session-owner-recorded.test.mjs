import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import ts from "typescript";

// The room's own effect, lifted from client.tsx: a sign-out removes a
// participant's drafts only for sessions recorded as theirs.
const source = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
const start = source.indexOf(
  "  useEffect(() => {",
  source.indexOf("// Whose this session's drafts and retry keys")
);
const end = source.indexOf("  // Background backup of the device buffer", start);
const code = ts.transpileModule(source.slice(start, end), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

function run(context) {
  const marked = [];
  let deps;
  const bindings = {
    markSessionOwner: (id) => marked.push(id),
    useEffect: (f, d) => {
      deps = d;
      f();
    },
    ...context,
  };
  vm.runInNewContext(code, bindings);
  return { marked, deps };
}

test("the room records the session owner once the entry is ready", () => {
  const { marked, deps } = run({ sessionId: "s1", entryReady: true });
  assert.deepEqual([...marked], ["s1"]);
  assert.deepEqual([...deps], ["s1", true], "re-runs when the session or the entry gate changes");
});

test("the room records no owner before the entry is ready", () => {
  assert.equal(run({ sessionId: "s1", entryReady: false }).marked.length, 0);
});

test("the room records no owner without a session", () => {
  assert.equal(run({ sessionId: null, entryReady: true }).marked.length, 0);
});
