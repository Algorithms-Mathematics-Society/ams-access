// ICPC and IOI: what the room says about the rules and the scores. The
// numbers mirror ams-api services/scoreboard.py and cp-judge judge.py.
import test from "node:test";
import assert from "node:assert/strict";
import * as scoring from "./classic-scoring.ts";
import { parseCpQuestionInfo } from "./cp-question.ts";

const attempt = (attempt_no, score, over = {}) => ({
  id: `s${attempt_no}`,
  attempt_no,
  status: "COMPLETED",
  final_verdict: "WA",
  score,
  ...over,
});
const cp = (over = {}) =>
  parseCpQuestionInfo(
    { scoring: "ioi", test_count: 10, max_score: 100, languages: [], ...over },
    1000
  );

test("IOI best score is the best single submission, not the latest", () => {
  assert.deepEqual(scoring.bestScore([attempt(3, 37), attempt(2, 163), attempt(1, 0)]), {
    score: 163,
    attemptNo: 2,
  });
  // The first of equal scores: that is when the board says it was reached.
  assert.equal(scoring.bestScore([attempt(3, 60), attempt(1, 60)]).attemptNo, 1);
  // Unjudged and failed rows are not scores; a compile error is a judged 0.
  assert.equal(scoring.bestScore([]), null);
  assert.equal(
    scoring.bestScore([
      attempt(1, 0, { status: "QUEUED", final_verdict: null }),
      attempt(2, 0, { status: "FAILED", final_verdict: null }),
      attempt(3, 90, { final_verdict: "SE" }),
    ]),
    null
  );
  assert.equal(scoring.bestScore([attempt(1, 0, { final_verdict: "CE" })]).score, 0);
  assert.equal(scoring.outOf(163, 250), "163 of 250 points");
  assert.equal(scoring.outOf(1, null), "1 point");
});

test("the contest's own setting decides the mode; a problem's icpc alone is unconfirmed", () => {
  const problem = (mode) => [{ judge_engine: "cp", cp: { scoring: mode } }];
  const read = scoring.readContestScoring;
  assert.deepEqual(read({ scoring_mode: "icpc", penalty_minutes: 10 }), {
    mode: "icpc",
    penaltyMinutes: 10,
  });
  assert.equal(read({ penalty_minutes: 20 }), null, "an older server says nothing");
  const mode = scoring.classicMode;
  assert.deepEqual(mode(null, problem("icpc")), { mode: "icpc", confirmed: false });
  assert.deepEqual(mode(null, problem("ioi")), { mode: "ioi", confirmed: true });
  // ams-api writes "icpc" on a Polygon problem of an AMS contest.
  assert.equal(mode({ mode: "ams", penaltyMinutes: 20 }, problem("icpc")).mode, null);
  assert.equal(mode({ mode: "bench", penaltyMinutes: 20 }, problem("bench")).mode, null);
  assert.equal(mode(null, [{ judge_engine: "cxxprobe" }]).mode, null);
});

test("the ICPC rules carry the contest's real penalty and never IOI wording", () => {
  const all = (...args) =>
    [scoring.problemRule("icpc", ...args), ...scoring.contestRules("icpc", ...args)].join(" ");
  assert.match(all(true, 10), /10 penalty minutes/);
  assert.match(all(true, 1), /1 penalty minute\b/);
  assert.doesNotMatch(all(true, 10), /20/);
  assert.match(all(true, 0), /Rejected submissions add no penalty/);
  assert.match(all(true, 20), /Compile errors are free/);
  assert.doesNotMatch(all(true, 20), /best single|subtask|points/i);
  // Mode not confirmed: an AMS contest does charge for compile errors.
  assert.doesNotMatch(all(false, null), /free|\d/);
  assert.match(all(false, null), /can add penalty time/);
  const ioi = scoring.contestRules("ioi", true, null).join(" ");
  assert.match(ioi, /best single submission counts for each problem/);
  assert.match(ioi, /does not replace it/);
  assert.match(ioi, /Compile errors are free/);
  assert.doesNotMatch(ioi, /penalty/);
});

test("each subtask states its own policy, requirements and contest points", () => {
  const info = cp({
    subtasks: [
      { name: "1", points: 20, policy: "complete-group", dependencies: [], tests: 3 },
      { name: "2", points: 30, policy: "each-test", dependencies: ["1"], tests: 4 },
      { name: "3", points: 40, policy: "complete-group", dependencies: ["1", "2"], tests: 2 },
      { name: "4", points: 0, tests: 0 },
    ],
  });
  assert.deepEqual(scoring.subtaskRows(info, 250), [
    { name: "1", points: "50", tests: "3", rule: "All tests must pass" },
    {
      name: "2",
      points: "75",
      tests: "4",
      rule: "Each passed test scores. Judged only if every test in subtask 1 passes",
    },
    {
      name: "3",
      points: "100",
      tests: "2",
      rule: "All tests must pass. Judged only if every test in subtasks 1, 2 passes",
    },
    { name: "4", points: "0", tests: "0", rule: "Not stated" },
    { name: "Other tests", points: "25", tests: "1", rule: "Each passed test scores" },
  ]);
  assert.equal(scoring.subtaskRows(info, undefined)[0].points, "20");
  assert.deepEqual(scoring.subtaskRows(cp(), 100), []);
});

test("the pass count uses the problem's real test count", () => {
  const rows = (...verdicts) => verdicts.map((verdict, i) => ({ verdict, testcase_no: i + 1 }));
  const count = scoring.passedTests;
  assert.equal(
    count("icpc", rows("AC", "AC", "WA"), 50),
    "2 of 50 tests passed, then judging stopped"
  );
  assert.equal(count("icpc", rows("AC", "AC", "WA"), 3), "2 of 3 tests passed");
  assert.equal(count("icpc", rows("AC", "AC"), 2), "2 of 2 tests passed");
  assert.equal(count("icpc", rows("AC", "WA"), 0), "1 test passed before the first failure");
  assert.equal(count("ioi", rows("AC", "WA", "SK", "SK"), 4), "1 of 4 tests passed, 2 not run");
});

test("only a sample test borrows the statement's example", () => {
  const examples = [{ input: "3 3" }, { input: "4 4" }];
  const of = (testcase_no, tests = [3, 4]) =>
    scoring.sampleOfTest({ testcase_no }, tests, examples);
  assert.equal(of(1), null, "hidden test 1 is not sample 1");
  assert.equal(of(3), examples[0]);
  assert.equal(of(4), examples[1]);
  // The statement shows other examples than the marked tests: no guess.
  assert.equal(of(3, [3]), null);
  assert.equal(of(3, []), null);
  assert.equal(scoring.sampleOfTest({ testcase_no: 1 }, [1], undefined), null);
});

test("the cp block keeps the sample test numbers and each group's policy", () => {
  const info = cp({
    sample_tests: [3, "4", 4, -1],
    subtasks: [{ name: "a", points: 1, tests: 1, policy: "each-test" }, { policy: "odd" }],
  });
  assert.deepEqual(info.sample_tests, [3, 4]);
  assert.equal(info.subtasks[0].policy, "each-test");
  assert.equal(info.subtasks[1].policy, undefined);
  assert.equal(cp().sample_tests, undefined, "absent on an older server is not an empty list");
});

test("the reminder is due on entry, ten minutes and one minute before the end", () => {
  const stage = scoring.submitReminderStage;
  assert.equal(stage(null), null, "an untimed contest never runs out");
  assert.equal(stage(5 * 3600_000), "start");
  assert.equal(stage(10 * 60_000 + 1), "start");
  assert.equal(stage(10 * 60_000), "ten");
  assert.equal(stage(60_000), "one");
  assert.equal(stage(0), null, "the bell has its own notice");
  assert.match(scoring.submitReminderTitle("ten"), /10 minutes left/);
  assert.match(scoring.submitReminderTitle("one"), /1 minute left/);
  assert.match(scoring.NOT_AUTO_SUBMITTED, /Nothing is submitted automatically/);
});
