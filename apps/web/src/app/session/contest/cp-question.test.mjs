import test from "node:test";
import assert from "node:assert/strict";
import { formatSeconds, parseCpQuestionInfo } from "./cp-question.ts";

const language = (over = {}) => ({
  id: "cpp17",
  name: "C++17",
  editor: "cpp",
  time_limit_ms: 2000,
  tl_multiplier: 1,
  ...over,
});
const cp = (over = {}) => ({
  interactive: false,
  input_file: "stdin",
  output_file: "stdout",
  test_count: 12,
  sample_count: 2,
  subtasks: [{ name: "1", points: 30, tests: [1, 2, 3] }],
  max_score: 100,
  time_limit_ms: 2000,
  memory_limit_mb: 256,
  languages: [language(), language({ id: "python3", name: "Python 3", time_limit_ms: 5000 })],
  scoring: "ioi",
  ...over,
});

test("a well-formed block passes through unchanged", () => {
  assert.deepEqual(parseCpQuestionInfo(cp(), 2000), cp());
});

test("a block that is not an object is no block, never a crash", () => {
  for (const raw of [null, undefined, "cp", 7, [], true])
    assert.equal(parseCpQuestionInfo(raw, 2000), null);
});

test("missing lists become empty lists the paper can render", () => {
  // The problem pane calls languages.some and maps subtasks on every render:
  // one absent field used to take the whole contest room down with it.
  const parsed = parseCpQuestionInfo({ time_limit_ms: 1000 }, null);
  assert.deepEqual(parsed.languages, []);
  assert.deepEqual(parsed.subtasks, []);
  assert.equal(parsed.interactive, false);
  assert.equal(parsed.input_file, "");
  assert.equal(parsed.scoring, "icpc");
  assert.equal(parsed.max_score, 0);
});

test("malformed languages are dropped and the rest keep a usable limit", () => {
  const parsed = parseCpQuestionInfo(
    cp({
      languages: [
        null,
        "cpp17",
        { name: "no id" },
        language({ id: "java21", name: undefined, time_limit_ms: "3000", tl_multiplier: NaN }),
        language(),
        language(),
      ],
    }),
    2000
  );
  assert.deepEqual(
    parsed.languages.map((l) => [l.id, l.name, l.time_limit_ms, l.tl_multiplier]),
    [
      ["java21", "java21", 2000, 1],
      ["cpp17", "C++17", 2000, 1],
    ],
    "no name falls back to the id, no limit to the problem's, and an id is listed once"
  );
});

test("the time limit falls back to the paper's, and without either there is no block", () => {
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: undefined }), 1500).time_limit_ms, 1500);
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: -1 }), 1500).time_limit_ms, 1500);
  // "NaN s" beside every language is worse than the plain paper.
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: null }), null), null);
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: Infinity }), 0), null);
});

test("subtasks survive odd shapes", () => {
  const parsed = parseCpQuestionInfo(
    cp({
      subtasks: [
        { name: 2, points: "40", tests: 5 },
        { name: "three", points: 30, tests: [3, "x", 4.5, 4, -1] },
        { points: 10 },
        "not a subtask",
      ],
    }),
    2000
  );
  assert.deepEqual(parsed.subtasks, [
    { name: "2", points: null, tests: 5 },
    { name: "three", points: 30, tests: [3, 4] },
    { name: "", points: 10, tests: [] },
  ]);
});

test("seconds never end in a bare point", () => {
  assert.equal(formatSeconds(2000), "2 s");
  assert.equal(formatSeconds(1500), "1.5 s");
  assert.equal(formatSeconds(1250), "1.25 s");
  // 1.001 rounds to "1.00"; stripping its zeros used to leave "1. s".
  assert.equal(formatSeconds(1001), "1 s");
  assert.equal(formatSeconds(2999), "3 s");
});
