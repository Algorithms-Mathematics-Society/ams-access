import test from "node:test";
import assert from "node:assert/strict";
import {
  cpLanguageLimitRows,
  cpTimeLimitLabel,
  formatSeconds,
  parseCpQuestionInfo,
} from "./cp-question.ts";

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
  const parsed = parseCpQuestionInfo({}, null);
  assert.equal(parsed.time_limit_ms, 0);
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

test("the time limit falls back to the paper's, then to unknown, and never costs the block", () => {
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: undefined }), 1500).time_limit_ms, 1500);
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: -1 }), 1500).time_limit_ms, 1500);
  // 0 is the server's own "no limit recorded" (projection.py), so it is ours.
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: null }), null).time_limit_ms, 0);
  assert.equal(parseCpQuestionInfo(cp({ time_limit_ms: Infinity }), 0).time_limit_ms, 0);
});

test("a contest that allows only Python still offers Python when every limit is bad", () => {
  // Dropping the block here left the picker on its C++17 default, a language
  // the server then refused, and lost the interactive note and IOI scoring.
  const parsed = parseCpQuestionInfo(
    cp({
      interactive: true,
      time_limit_ms: 0,
      memory_limit_mb: -1,
      languages: [language({ id: "python3", name: "Python 3", time_limit_ms: -5 })],
    }),
    0
  );
  assert.deepEqual(
    parsed.languages.map((l) => [l.id, l.name, l.time_limit_ms]),
    [["python3", "Python 3", 0]]
  );
  assert.equal(parsed.interactive, true);
  assert.equal(parsed.scoring, "ioi");
  assert.equal(parsed.subtasks.length, 1);
  // What the room shows for it: no limit line and no table, never "NaN s".
  assert.equal(cpTimeLimitLabel(parsed), null);
  assert.deepEqual(cpLanguageLimitRows(parsed), []);
  // The picker's own label divides this by 1000, so it has to be a number.
  for (const l of parsed.languages) assert.ok(Number.isFinite(l.time_limit_ms / 1000));
});

test("a language with no limit of its own takes the problem's, scaled as the server scales it", () => {
  // cp_languages.describe: int(time_limit_ms * tl_multiplier).
  const parsed = parseCpQuestionInfo(
    cp({
      languages: [
        language(),
        language({ id: "python3", name: "Python 3", time_limit_ms: null, tl_multiplier: 2.5 }),
      ],
    }),
    2000
  );
  assert.deepEqual(
    parsed.languages.map((l) => l.time_limit_ms),
    [2000, 5000]
  );
  assert.equal(cpTimeLimitLabel(parsed), "2 s");
  assert.deepEqual(cpLanguageLimitRows(parsed), [
    { id: "cpp17", name: "C++17", limit: "2 s" },
    { id: "python3", name: "Python 3", limit: "5 s" },
  ]);
  // Every language on the problem's own limit: the header says it once.
  assert.deepEqual(
    cpLanguageLimitRows(parseCpQuestionInfo(cp({ languages: [language()] }), 0)),
    []
  );
});

test("the server's default shape passes unchanged", () => {
  // projection.py build({}) then _cp_binding with no limits: zeros, not nulls.
  const produced = {
    interactive: false,
    input_file: "",
    output_file: "",
    test_count: 0,
    sample_count: 0,
    sample_tests: [],
    subtasks: [],
    max_score: 0,
    time_limit_ms: 0,
    memory_limit_mb: 0,
    languages: [
      { id: "cpp17", name: "GNU C++17", editor: "cpp", time_limit_ms: 0, tl_multiplier: 1.0 },
      { id: "python3", name: "Python 3", editor: "python", time_limit_ms: 0, tl_multiplier: 2.5 },
    ],
    scoring: "icpc",
  };
  // sample_tests is not part of the shape the room reads.
  const { sample_tests: _unused, ...expected } = produced;
  assert.deepEqual(parseCpQuestionInfo(produced, null), expected);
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

test("the language picker never prints a limit it does not know", async () => {
  const { cpLanguageOption } = await import("./components/language.ts");
  assert.deepEqual(cpLanguageOption({ id: "python3", name: "Python 3", time_limit_ms: 2500 }), {
    value: "Python3",
    label: "Python 3 · 2.5 s",
  });
  // An unknown limit reaches the picker as 0: name only, never "0 s" or "NaN s".
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
    assert.deepEqual(cpLanguageOption({ id: "python3", name: "Python 3", time_limit_ms: bad }), {
      value: "Python3",
      label: "Python 3",
    });
});
