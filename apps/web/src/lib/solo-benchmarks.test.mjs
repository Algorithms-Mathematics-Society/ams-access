import { strict as assert } from "node:assert";
import {
  bestSpeedup,
  bestSummary,
  formatSpeedup,
  parseSoloBenchmarks,
  problemsOf,
  runsForProblem,
} from "./solo-benchmarks.ts";
import { benchmarkStatus } from "./team-benchmarks.ts";

const run = (over = {}) => ({
  uid: "11111111-1111-1111-1111-111111111111",
  revision: 3,
  status: "ok",
  median_ns: 250_000,
  iqr_ns: 500,
  repetitions: 7,
  instructions: 400,
  has_profile: true,
  problem_label: "B",
  speedup: 4,
  baseline_median_ns: 1_000_000,
  ...over,
});

// The solo fields ride along with the shared parse.
const parsed = parseSoloBenchmarks([run()]);
assert.equal(parsed[0].problemLabel, "B");
assert.equal(parsed[0].speedup, 4);
assert.equal(parsed[0].baselineMedian, 1_000_000);
assert.equal(parsed[0].median, 250_000);

// The shared validation still applies: a malformed run is rejected outright
// rather than silently dropped, so a bad payload never reads as lost work.
assert.throws(() => parseSoloBenchmarks([run(), run()]));
assert.throws(() => parseSoloBenchmarks([run({ uid: "../../secret" })]));
assert.throws(() => parseSoloBenchmarks("not an array"));

// A server that has not measured the starter yet sends no speedup. It must
// read as unknown, never as parity with a starter nobody has timed.
const unmeasured = parseSoloBenchmarks([run({ speedup: null, baseline_median_ns: null })]);
assert.equal(unmeasured[0].speedup, null);
assert.equal(unmeasured[0].baselineMedian, null);
assert.equal(formatSpeedup(null), "—");
// Zero and negatives are not speedups; they must not pass as ones.
assert.equal(parseSoloBenchmarks([run({ speedup: 0 })])[0].speedup, null);
assert.equal(parseSoloBenchmarks([run({ speedup: -2 })])[0].speedup, null);

// An older server does not send problem_label at all.
assert.equal(parseSoloBenchmarks([run({ problem_label: undefined })])[0].problemLabel, "");

// Slower than the starter is spelled out, not left as "0.5×" for the reader
// to work out.
assert.match(formatSpeedup(3.456), /3\.46. faster/);
assert.match(formatSpeedup(0.5), /2. slower/);
assert.match(formatSpeedup(1), /1. faster/);

// Problems are separate lanes and must never be mixed into one history.
const many = parseSoloBenchmarks([
  run({ uid: "11111111-1111-1111-1111-111111111111", problem_label: "B", speedup: 2 }),
  run({ uid: "22222222-2222-2222-2222-222222222222", problem_label: "A", speedup: 9 }),
  run({ uid: "33333333-3333-3333-3333-333333333333", problem_label: "B", speedup: 5 }),
]);
assert.deepEqual(problemsOf(many), ["A", "B"]);
assert.equal(runsForProblem(many, "B").length, 2);
// Numeric-aware ordering, so problem 10 does not sort before problem 2.
assert.deepEqual(
  problemsOf(
    parseSoloBenchmarks([
      run({ uid: "44444444-4444-4444-4444-444444444444", problem_label: "10" }),
      run({ uid: "55555555-5555-5555-5555-555555555555", problem_label: "2" }),
    ])
  ),
  ["2", "10"]
);

// The best measured speedup, not the latest: a later attempt that came out
// slower must not cost someone the faster one they already demonstrated.
assert.equal(bestSpeedup(runsForProblem(many, "B")), 5);
assert.equal(bestSpeedup([]), null);
// Only settled, unsuperseded, measured runs count toward it.
assert.equal(
  bestSpeedup(
    parseSoloBenchmarks([
      run({ uid: "66666666-6666-6666-6666-666666666666", status: "noisy", speedup: 99 }),
    ])
  ),
  null
);
assert.equal(
  bestSpeedup(
    parseSoloBenchmarks([
      run({ uid: "77777777-7777-7777-7777-777777777777", superseded: true, speedup: 99 }),
    ])
  ),
  null
);
assert.equal(
  bestSpeedup(
    parseSoloBenchmarks([
      run({
        uid: "88888888-8888-8888-8888-888888888888",
        status: "noisy",
        pending_remeasurement: true,
        speedup: 99,
      }),
    ])
  ),
  null
);
// The server flags every queued run as a re-measurement, and "is there an
// older settled run" has to be asked of the same problem. Asked of the whole
// history, a first submission to B read "Re-measuring, not a regression"
// because A had already been measured.
{
  const [firstOnB, settledOnA] = parseSoloBenchmarks([
    run({
      uid: "99999999-9999-9999-9999-999999999999",
      problem_label: "B",
      status: "queued",
      pending_remeasurement: true,
    }),
    run({ uid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", problem_label: "A" }),
  ]);
  assert.equal(firstOnB.pending, false, "a problem's first run is not a re-measurement");
  assert.equal(benchmarkStatus(firstOnB), "Queued");
  assert.equal(settledOnA.pending, false);
  // Within one problem the rule is unchanged.
  const [again] = parseSoloBenchmarks([
    run({
      uid: "99999999-9999-9999-9999-999999999999",
      problem_label: "A",
      status: "queued",
      pending_remeasurement: true,
    }),
    run({ uid: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", problem_label: "A" }),
  ]);
  assert.equal(again.pending, true);
}
// The banner above the measurements. A best that is slower than the starter
// is not a success, and a server that names no problem must not print "null".
assert.deepEqual(bestSummary("B", 3.456), {
  status: "success",
  title: "Your best on problem B: 3.46\u00d7 faster than the starter.",
});
assert.equal(bestSummary("B", 0.5).status, "warning");
assert.equal(
  bestSummary("B", 0.5).title,
  "Your best on problem B: 2\u00d7 slower than the starter."
);
assert.equal(bestSummary(null, 2).title, "Your best: 2\u00d7 faster than the starter.");
console.log("solo-benchmarks ok");
