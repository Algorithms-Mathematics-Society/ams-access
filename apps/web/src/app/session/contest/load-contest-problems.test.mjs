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

// B-01. ams-api writes `starter_files` for every pack that declares
// attachments (services/projection.py) and names the one that compiles in
// `entrypoint`; the benchmark baseline is measured from exactly that file
// (api/routes/bench_rounds.py). The legacy `starter` key is optional.
const STARTER = "#include <vector>\nint slow() { return 0; }\nint main() { return slow(); }\n";
const file = (path, content) => ({
  path,
  content,
  sha256: "0".repeat(64),
  size_bytes: content.length,
});
const pack = (over = {}) =>
  projection({
    judge: undefined,
    starter_files: [file("main.cpp", STARTER)],
    reference_docs: [],
    entrypoint: "main.cpp",
    compilation_units: ["main.cpp"],
    multi_file_enabled: false,
    ...over,
  });

test("a starter declared only as an attachment opens in the single-file editor", () => {
  const question = toCandidateQuestion(pack(), 0);
  assert.equal(question.starter_code, STARTER);
  assert.equal(question.starter_filename, "main.cpp");
  assert.equal(question.multi_file_enabled, false);
  assert.equal(question.starter_files, undefined, "the workspace stays single-file");
});

test("the attachment starter is the same with the multi-file workspace on", () => {
  const question = toCandidateQuestion(pack({ multi_file_enabled: true }), 0);
  assert.equal(question.starter_code, STARTER);
  assert.deepEqual(question.starter_files, [{ path: "main.cpp", content: STARTER }]);
  assert.equal(question.entrypoint, "main.cpp");
});

test("a starter the server sends is used whenever no attachment is the entrypoint", () => {
  const legacy = {
    filename: "solution.cpp",
    source: "int main() {}\n",
    sha256: "1".repeat(64),
    size_bytes: 14,
  };
  const headers = [file("a.hpp", "struct A {};\n"), file("b.hpp", "struct B {};\n")];
  const shapes = [
    { starter_files: [], entrypoint: null },
    { starter_files: undefined },
    { starter_files: headers, entrypoint: null, compilation_units: [] },
    { starter_files: headers, entrypoint: "gone.cpp", compilation_units: [] },
    { starter_files: [file("main.cpp", STARTER)], entrypoint: null, compilation_units: [] },
  ];
  for (const shape of shapes) {
    for (const multi of [false, true]) {
      const question = toCandidateQuestion(
        pack({ ...shape, starter: legacy, multi_file_enabled: multi }),
        0
      );
      assert.equal(question.starter_code, "int main() {}\n");
      assert.equal(question.starter_filename, "solution.cpp");
      assert.equal(question.cxxprobe.starter.content, "int main() {}\n");
    }
  }
});

test("the entrypoint attachment wins over the legacy starter, as the baseline does", () => {
  // services/packages.py fills `starter` from the alphabetically first
  // declared C++ file, so main.cpp + helper.hpp gives starter = helper.hpp,
  // while api/routes/bench_rounds.py measures the baseline from the
  // attachment named by `entrypoint`.
  const helper = "inline int helper() { return 1; }\n";
  const question = toCandidateQuestion(
    pack({
      starter_files: [file("helper.hpp", helper), file("main.cpp", STARTER)],
      entrypoint: "main.cpp",
      compilation_units: ["main.cpp"],
      starter: { filename: "helper.hpp", source: helper, sha256: "2".repeat(64), size_bytes: 34 },
    }),
    0
  );
  assert.equal(question.starter_code, STARTER);
  assert.equal(question.starter_filename, "main.cpp");
  assert.equal(question.cxxprobe.starter.content, STARTER);
  assert.equal(question.cxxprobe.starter.filename, "main.cpp");
});

test("a legacy starter with no source counts as absent", () => {
  for (const source of ["", undefined]) {
    const starter = { filename: "solution.cpp", source, sha256: "1".repeat(64), size_bytes: 0 };
    const single = toCandidateQuestion(
      pack({
        starter,
        starter_files: [file("solo.cpp", STARTER)],
        entrypoint: null,
        compilation_units: [],
      }),
      0
    );
    assert.equal(single.starter_code, STARTER);
    assert.equal(single.starter_filename, "solo.cpp");
    const none = toCandidateQuestion(pack({ starter, starter_files: [], entrypoint: null }), 0);
    assert.equal(none.starter_code, null);
    assert.equal(none.cxxprobe.starter, null);
  }
});

test("with several attachments the server's entrypoint is the starter", () => {
  const question = toCandidateQuestion(
    pack({
      starter_files: [file("include/grid.hpp", "struct Grid {};\n"), file("src/main.cpp", STARTER)],
      entrypoint: "src/main.cpp",
      compilation_units: ["src/main.cpp"],
    }),
    0
  );
  assert.equal(question.starter_code, STARTER);
  assert.equal(question.starter_filename, "main.cpp", "the file name, as `starter.filename` is");
});

test("one attachment and no entrypoint is still unambiguous", () => {
  const question = toCandidateQuestion(
    pack({
      starter_files: [file("solution.hpp", "inline int f();\n")],
      entrypoint: null,
      compilation_units: [],
    }),
    0
  );
  assert.equal(question.starter_code, "inline int f();\n");
  assert.equal(question.starter_filename, "solution.hpp");
});

test("several attachments and no usable entrypoint are not guessed at", () => {
  const headers = [file("a.hpp", "struct A {};\n"), file("b.hpp", "struct B {};\n")];
  for (const entrypoint of [null, undefined, "gone.cpp"]) {
    const question = toCandidateQuestion(
      pack({ starter_files: headers, entrypoint, compilation_units: [] }),
      0
    );
    assert.equal(question.starter_code, null);
    assert.equal(question.starter_filename, null);
  }
});

test("no attachments, or an empty one, leaves the language template in charge", () => {
  assert.equal(
    toCandidateQuestion(pack({ starter_files: [], entrypoint: null }), 0).starter_code,
    null
  );
  assert.equal(toCandidateQuestion(pack({ starter_files: undefined }), 0).starter_code, null);
  assert.equal(
    toCandidateQuestion(pack({ starter_files: [file("main.cpp", "")] }), 0).starter_code,
    null
  );
  // A Polygon problem ships none (projection.build_cp).
  const polygon = toCandidateQuestion(
    projection({ starter_files: [], entrypoint: null, cp: {} }),
    0
  );
  assert.equal(polygon.starter_code, null);
});

test("B-10 the server label travels with the question, for every surface to show", () => {
  const paper = ["B", "A", "AA"].map((label, i) => toCandidateQuestion(projection({ label }), i));
  assert.deepEqual(
    paper.map((q) => [q.id, q.label]),
    [
      ["B", "B"],
      ["A", "A"],
      ["AA", "AA"],
    ]
  );
});
