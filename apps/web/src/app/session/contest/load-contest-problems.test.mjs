// The paper loader, run for real: what reaches the room for a Polygon problem
// is the checked cp block, not the JSON as it arrived.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as cpQuestion from "./cp-question.ts";

const source = readFileSync(new URL("./load-contest-problems.ts", import.meta.url), "utf8");
const loaded = { exports: {} };
new Function(
  "require",
  "module",
  "exports",
  ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
)(
  (name) => {
    if (name === "./cp-question") return cpQuestion;
    if (name === "@/lib/proctor-api") return {};
    throw new Error(`unexpected import ${name}`);
  },
  loaded,
  loaded.exports
);
const { toCandidateQuestion } = loaded.exports;

const projection = (over = {}) => ({
  label: "A",
  title: "Sum",
  score: 100,
  statement: { markdown: "Add them.", sha256: "0".repeat(64), size_bytes: 9 },
  limits: { cpu_time_ms: 0, wall_time_ms: 0, memory_mb: 0 },
  samples: [],
  families: [],
  judge: "cp",
  ...over,
});

test("a Python-only Polygon problem with no usable limits still offers Python", () => {
  const question = toCandidateQuestion(
    projection({
      cp: {
        interactive: true,
        time_limit_ms: 0,
        scoring: "ioi",
        languages: [{ id: "python3", name: "Python 3", time_limit_ms: -1 }],
      },
    }),
    0
  );
  assert.equal(question.judge_engine, "cp");
  assert.deepEqual(
    question.cp.languages.map((l) => [l.id, l.time_limit_ms]),
    [["python3", 0]]
  );
  assert.equal(question.cp.interactive, true);
  assert.equal(question.cp.scoring, "ioi");
});

test("a misshapen cp block reaches the room as lists it can render", () => {
  const question = toCandidateQuestion(
    projection({
      limits: { cpu_time_ms: 1500, wall_time_ms: 0, memory_mb: 256 },
      cp: { languages: null, subtasks: "none" },
    }),
    0
  );
  assert.deepEqual(question.cp.languages, []);
  assert.deepEqual(question.cp.subtasks, []);
  assert.equal(question.cp.time_limit_ms, 1500, "the paper's own limit stands in");
});

test("no cp block is no cp block, and other judges never get one", () => {
  assert.equal(toCandidateQuestion(projection({ cp: "broken" }), 0).cp, null);
  const other = toCandidateQuestion(projection({ judge: undefined, cp: { languages: [] } }), 0);
  assert.equal(other.judge_engine, "cxxprobe");
  assert.equal(other.cp, null);
});
