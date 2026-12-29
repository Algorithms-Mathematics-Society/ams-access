// The paper loader, run for real: what reaches the room for a Polygon problem
// is the checked cp block, not the JSON as it arrived.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as cpQuestion from "./cp-question.ts";
import * as retryJitter from "../../../lib/retry-jitter.ts";

const source = readFileSync(new URL("./load-contest-problems.ts", import.meta.url), "utf8");
const loaded = { exports: {} };
// Filled in by the paper tests below.
const api = {};
new Function(
  "require",
  "module",
  "exports",
  ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
)(
  (name) => {
    if (name === "./cp-question") return cpQuestion;
    if (name === "@/lib/proctor-api") return api;
    if (name === "@/lib/retry-jitter") return retryJitter;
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

// ── the start of a 10,000 candidate contest ───────────────────────────────

const { isFirstEntry, loadContestPaper, loadWholePaper } = loaded.exports;
const refused = (status, retryAfterSeconds = 0) =>
  Object.assign(new Error(`refused ${status}`), { status, retryAfterSeconds });
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
/** A paper of `labels`; `fail` maps a label to the errors its reads meet. */
function paper(t, labels, fail = {}) {
  const run = { reads: [], open: 0, peak: 0, waits: [], progress: [], hold: null };
  t.mock.method(globalThis, "setTimeout", (resume, ms) => {
    run.waits.push(ms);
    queueMicrotask(resume);
    return 0;
  });
  const answer = async (name) => {
    run.reads.push(name);
    run.peak = Math.max(run.peak, ++run.open);
    await (run.hold?.(name) ?? flush());
    run.open--;
    const error = fail[name]?.shift();
    if (error) throw error;
  };
  api.getContest = async () => {
    await answer("index");
    return { phase: "running", problems: labels.map((label) => ({ label })) };
  };
  api.getProblem = async (_uid, label) => {
    await answer(label);
    return projection({ label });
  };
  run.load = (options = {}) =>
    loadContestPaper("contest", undefined, { onProgress: (p) => run.progress.push(p), ...options });
  return run;
}

test("the first problem is read alone, then the others three at a time, in order", async (t) => {
  const run = paper(t, ["A", "B", "C", "D", "E", "F", "G"]);
  let peakAtFirst = 0;
  const release = {};
  run.hold = (name) => {
    if (name !== "A") return null;
    peakAtFirst = run.reads.length;
    return new Promise((resolve) => (release.A = resolve));
  };
  const loading = run.load();
  for (let i = 0; i < 5; i++) await flush();
  assert.deepEqual(run.reads, ["index", "A"], "something was read beside the first problem");
  release.A();
  const { questions } = await loading;
  assert.equal(peakAtFirst, 2);
  assert.equal(run.peak, 3);
  assert.equal(questions.map((q) => q.id).join(""), "ABCDEFG");
  assert.deepEqual(run.progress.at(-1), { loaded: 7, total: 7, trouble: null });
  assert.deepEqual(run.waits, []);
});

test("a busy or unreachable server is waited out, and nothing read is read again", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const run = paper(t, ["A", "B"], {
    index: [refused(503, 4)],
    B: [refused(429, 7), refused(0), refused(502)],
  });
  const { questions } = await run.load();
  assert.equal(questions.length, 2);
  assert.deepEqual(run.reads, ["index", "index", "A", "B", "B", "B", "B"]);
  // Retry-After first, then the jittered part on top of it.
  assert.deepEqual(run.waits, [5000, 8000, 1500, 2500]);
  assert.deepEqual(run.progress.map((p) => p.trouble).filter(Boolean), [
    "busy",
    "busy",
    "offline",
    "busy",
  ]);
});

test("a refusal that is an answer ends the load at once", async (t) => {
  for (const status of [401, 403, 404, 409, 426]) {
    const run = paper(t, ["A", "B", "C"], { A: [refused(status)] });
    await assert.rejects(run.load(), { status });
    assert.deepEqual(run.reads, ["index", "A"]);
    assert.deepEqual(run.waits, []);
    t.mock.restoreAll();
  }
});

test("a screen that no longer wants the paper sends nothing more", async (t) => {
  const run = paper(t, ["A", "B", "C"], { A: [refused(503)] });
  let current = true;
  run.hold = (name) => {
    if (name === "A") current = false;
    return flush();
  };
  await assert.rejects(run.load({ isCurrent: () => current }));
  assert.deepEqual(run.reads, ["index", "A"]);
});

test("only a session seconds old on a running contest is a first entry", () => {
  const T = Date.parse("2026-12-23T10:00:00Z");
  const session = (age, over = {}) => ({
    status: "active",
    phase: "running",
    resume_count: 0,
    started_at: new Date(T).toISOString(),
    server_time: new Date(T + age).toISOString(),
    ...over,
  });
  assert.equal(isFirstEntry(session(0)), true);
  assert.equal(isFirstEntry(session(29_000)), true);
  assert.equal(isFirstEntry(session(60_000)), false, "restarted in the middle of the contest");
  for (const over of [
    { status: "pending", started_at: null },
    { phase: "verification" },
    { resume_count: 1 },
    { started_at: null },
  ])
    assert.equal(isFirstEntry(session(500, over)), false, JSON.stringify(over));
});

// ── the paper in one request ──────────────────────────────────────────────

/** `answers` are the replies of the paper route, in order; the last repeats. */
function wholePaper(t, ...answers) {
  const run = paper(t, ["A", "B"]);
  api.request = async (method, path) => {
    run.reads.push(`${method} ${path}`);
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  run.whole = (options = {}) =>
    loadWholePaper("contest", { onProgress: (p) => run.progress.push(p), ...options });
  return run;
}
const WHOLE = "GET /participant/contests/contest/paper";
const reply = {
  contest_uid: "contest",
  server_time: "2026-12-23T10:00:05Z",
  contest: { uid: "contest", phase: "running", reference_sheet: null, problems: [] },
  problems: ["B", "A", "C"].map((label) => ({ label, problem: projection({ label }) })),
};

test("one request brings the index and every statement, in paper order", async (t) => {
  const run = wholePaper(t, reply);
  const { index, questions } = await run.whole();
  assert.deepEqual(run.reads, [WHOLE]);
  assert.equal(index, reply.contest);
  assert.equal(questions.map((q) => q.id).join(""), "BAC");
  assert.deepEqual(
    questions.map((q) => q.order_index),
    [0, 1, 2]
  );
  assert.deepEqual(run.progress.at(-1), { loaded: 3, total: 3, trouble: null });
});

test("both ways of loading give the room the same questions", async (t) => {
  const run = wholePaper(t, {
    ...reply,
    problems: ["A", "B"].map((label) => ({ label, problem: projection({ label }) })),
  });
  assert.deepEqual((await run.whole()).questions, (await run.load()).questions);
});

test("a server without the route, a team round or an odd reply leaves it to the old reads", async (t) => {
  for (const answer of [refused(404), refused(403), refused(405), "<html>", null, {}]) {
    const run = wholePaper(t, answer);
    assert.equal(await run.whole(), null);
    assert.deepEqual(run.reads, [WHOLE], "asked once");
    t.mock.restoreAll();
  }
});

test("a busy or lost server is waited out, never sooner than it asked", async (t) => {
  t.mock.method(Math, "random", () => 0.5);
  const run = wholePaper(t, refused(503, 4), refused(429, 7), refused(0), reply);
  assert.equal((await run.whole()).questions.length, 3);
  assert.equal(run.reads.length, 4);
  assert.deepEqual(run.waits, [5000, 8500, 2500]);
  assert.deepEqual(run.progress.map((p) => p.trouble).filter(Boolean), ["busy", "busy", "offline"]);
});

test("an answer about this candidate ends the load, as the old reads do", async (t) => {
  for (const status of [401, 409, 426]) {
    const run = wholePaper(t, refused(status));
    await assert.rejects(run.whole(), { status });
    assert.deepEqual(run.reads, [WHOLE]);
    t.mock.restoreAll();
  }
});

test("a link too slow for one large reply goes back to small ones", async (t) => {
  const run = wholePaper(t, Object.assign(refused(0), { code: "TIMEOUT" }));
  assert.equal(await run.whole(), null);
  assert.equal(run.reads.length, 2);
});

test("a screen that no longer wants the paper does not ask again", async (t) => {
  const run = wholePaper(t, refused(503));
  await assert.rejects(run.whole({ isCurrent: () => false }));
  assert.deepEqual(run.reads, [WHOLE]);
  assert.deepEqual(run.waits, []);
});

// ── the first problem opens the room, the other images follow ─────────────

const picture = (name) => ({
  path: `statement/${name}.png`,
  sha256: name,
  content_type: "image/png",
  size_bytes: 1,
});
/** Problems B and A with one image each, C without; B is the first on screen. */
const illustrated = {
  ...reply,
  problems: ["B", "A", "C"].map((label) => ({
    label,
    problem: projection({ label, assets: label === "C" ? [] : [picture(label)] }),
  })),
};
/** `files.open.A("image" | "refused" | "lost")` answers the read of A's image. */
function pictures(t) {
  const files = { asked: [], open: {}, revoked: [] };
  let made = 0;
  api.fetchProblemAsset = (_uid, label, _sha256, onLost) => {
    files.asked.push(label);
    return new Promise((resolve) => {
      files.open[label] = (how = "image") => {
        if (how === "lost") onLost?.();
        resolve(how === "image" ? { label } : null);
      };
    });
  };
  t.after(() => delete api.fetchProblemAsset);
  t.mock.method(URL, "createObjectURL", (blob) => `blob:${blob.label}${++made}`);
  t.mock.method(URL, "revokeObjectURL", (url) => files.revoked.push(url));
  return files;
}
const settled = async () => {
  for (let i = 0; i < 5; i++) await flush();
};
/** The paper with B's image answered, and what the room is shown afterwards. */
async function opened(t, how) {
  const files = pictures(t);
  const run = wholePaper(t, illustrated);
  const loading = run.whole();
  await settled();
  files.open.B(how);
  const whole = await loading;
  const shown = [];
  const room = { here: true };
  const start = () =>
    whole.loadLateImages(
      (label, assets, last) =>
        shown.push([label, assets && assets.map((asset) => asset.object_url), last]),
      () => room.here
    );
  return { files, run, whole, shown, room, start };
}

test("only the first problem's images hold the room back", async (t) => {
  const files = pictures(t);
  const run = wholePaper(t, illustrated);
  let whole = null;
  const loading = run.whole().then((read) => (whole = read));
  await settled();
  assert.deepEqual(files.asked, ["B"]);
  assert.equal(whole, null, "the problem on screen is complete before the room opens");
  files.open.B();
  await loading;
  assert.deepEqual(files.asked, ["B"], "no other image was asked for yet");
  assert.equal(whole.questions[0].cxxprobe.assets[0].object_url, "blob:B1");
  assert.deepEqual(whole.imagesPending, ["A"], "a problem without images is not waiting");
  assert.equal(whole.questions.map((q) => q.id).join(""), "BAC");
});

test("the other images follow, each problem once", async (t) => {
  const { files, shown, start } = await opened(t);
  const late = start();
  await settled();
  files.open.A();
  await late;
  assert.deepEqual(shown, [["A", ["blob:A2"], true]]);
  assert.deepEqual(files.asked, ["B", "A"]);
  assert.deepEqual(files.revoked, []);
});

test("an image lost with the connection is asked for again, a refused one is not", async (t) => {
  const { files, run, shown, start } = await opened(t);
  const late = start();
  await settled();
  files.open.A("lost");
  await settled();
  assert.deepEqual(shown, [], "nothing came: nothing is drawn, and the note stays");
  assert.equal(run.waits.length, 1);
  assert.ok(run.waits[0] >= 3000);
  files.open.A();
  await late;
  assert.deepEqual(shown, [["A", ["blob:A2"], true]]);

  t.mock.restoreAll();
  const other = await opened(t);
  const refused = other.start();
  await settled();
  other.files.open.A("refused");
  await refused;
  assert.deepEqual(other.shown, [["A", null, true]], "the note goes, the gap stays");
  assert.deepEqual(other.files.asked, ["B", "A"]);
});

test("a first problem whose image was lost opens the room and gets it later", async (t) => {
  const { files, whole, shown, start } = await opened(t, "lost");
  assert.deepEqual(whole.imagesPending, ["B", "A"]);
  assert.deepEqual(whole.questions[0].cxxprobe.assets, []);
  const late = start();
  await settled();
  files.open.B();
  files.open.A();
  await late;
  assert.deepEqual(shown.map(([label]) => label).sort(), ["A", "B"]);
});

test("a lost image is given up after ten tries", async (t) => {
  const { files, run, shown, start } = await opened(t);
  const late = start();
  for (let i = 0; i < 10; i++) {
    await settled();
    files.open.A("lost");
  }
  await late;
  assert.equal(files.asked.length, 11);
  assert.equal(run.waits.length, 9);
  assert.ok(Math.max(...run.waits) <= 63_000);
  assert.deepEqual(shown, [["A", null, true]]);
});

test("an image that arrives after the room was left is released, not shown", async (t) => {
  const { files, shown, room, start } = await opened(t);
  const late = start();
  await settled();
  room.here = false;
  files.open.A();
  await late;
  assert.deepEqual(shown, []);
  assert.deepEqual(files.revoked, ["blob:A2"]);
});
