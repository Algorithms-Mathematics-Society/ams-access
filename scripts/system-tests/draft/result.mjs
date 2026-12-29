/**
 * Every check of the draft's files on one page, also those that had no computer.
 *
 *   node scripts/system-tests/draft/result.mjs <folder with the evidence of all jobs>
 *
 * Needs GH_TOKEN, which may read actions, and the numbers of the two runs in
 * RELEASE_RUN and CI_RUN.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { workspaceVersion } from "../lib/version.mjs";

/** `name of a job -> where its evidence is, and the suites it has to bring`. */
export const JOBS = {
  "Draft files (Windows installers)": ["windows-installers", ["files", "installers"]],
  "Draft files (Windows app)": ["windows-app", ["files", "app", "side-buttons"]],
  "Draft files (macOS)": ["macos", ["files", "mac-files", "app", "side-buttons"]],
};
const RESULT = { passed: "ok", failed: "**NOT OK**", skipped: "not tried" };

/** Why a job has left no report. */
export function whyNothing(job) {
  if (job === undefined) return "the job did not start";
  // GitHub gives up after a while when it has no free Mac.
  if (job.conclusion === "cancelled" && !job.runner_name) {
    return "the job never got a computer from GitHub, so nothing was tested and nothing is known to be broken. Choose 'Re-run failed jobs'";
  }
  return `the job ended with ${job.conclusion ?? job.status} and left no report`;
}

/** One row for each check: where, id, outcome, what it proves, evidence. */
export function rowsOf({ jobs, readReport }) {
  return Object.entries(JOBS).flatMap(([name, [folder, suites]]) =>
    suites.flatMap((suite) => {
      const report = readReport(folder, suite);
      if (!report) {
        const job = jobs.find((one) => one.name === name);
        return [[name, suite, "failed", "every check of this part", whyNothing(job)]];
      }
      return [
        ...report.checks.map((one) => [name, one.id, one.outcome, one.proves, one.evidence]),
        ...report.problems.map((problem) => [name, suite, "failed", "the test itself", problem]),
      ];
    })
  );
}

/** Both runs have to be of the commit of the tag, and of the right workflow. */
export function sourceRows({ commit, release, ci }) {
  const row = (id, run, file, proves) => {
    const good =
      run.head_sha === commit && run.path === `.github/workflows/${file}` && run.event === "push";
    const seen = `${run.path} of ${run.head_sha}, ${run.event}; the tag is ${commit}`;
    return ["Source", id, good ? "passed" : "failed", proves, seen];
  };
  return [
    row("release-run", release, "release.yml", "the files come from the release run of the tag"),
    row("ci-run", ci, "ci.yml", "the test programs were built by CI from the same commit"),
  ];
}

export function page(rows) {
  const cell = (text) =>
    String(text).replaceAll("|", "\\|").replaceAll("<", "&lt;").replace(/\s+/g, " ").slice(0, 300);
  const count = (outcome) => rows.filter((row) => row[2] === outcome).length;
  return [
    `### The files of the draft: ${count("failed") ? "NOT OK" : "ok"}`,
    "",
    `${count("passed")} ok, ${count("failed")} not ok, ${count("skipped")} not tried for a declared reason`,
    "",
    "| Where | Check | Result | Proves | Evidence |",
    "|---|---|---|---|---|",
    ...rows.map(
      ([where, id, outcome, ...rest]) =>
        `| ${cell(where)} | ${cell(id)} | ${RESULT[outcome]} | ${rest.map(cell).join(" | ")} |`
    ),
    "",
  ].join("\n");
}

function main([folder]) {
  const { GITHUB_REPOSITORY, GITHUB_RUN_ID, RELEASE_RUN, CI_RUN, GITHUB_STEP_SUMMARY } =
    process.env;
  const ask = (question) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${GITHUB_REPOSITORY}/${question}`], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      })
    );
  const readReport = (job, suite) => {
    try {
      const file = path.join(folder, `draft-evidence-${job}`, suite, "report.json");
      return JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  const rows = [
    ...sourceRows({
      commit: ask(`commits/v${workspaceVersion()}`).sha,
      release: ask(`actions/runs/${Number(RELEASE_RUN)}`),
      ci: ask(`actions/runs/${Number(CI_RUN)}`),
    }),
    ...rowsOf({
      jobs: ask(`actions/runs/${GITHUB_RUN_ID}/jobs?filter=latest&per_page=100`).jobs,
      readReport,
    }),
  ];
  if (GITHUB_STEP_SUMMARY) appendFileSync(GITHUB_STEP_SUMMARY, page(rows));
  for (const [where, id, outcome, , evidence] of rows) {
    console.log(`${outcome.toUpperCase().padEnd(7)} ${where}: ${id}`);
    if (outcome !== "failed") continue;
    console.log(`::error title=${where}::${id}: ${evidence.replace(/\s+/g, " ")}`);
  }
  return rows.some(([, , outcome]) => outcome === "failed") ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exit(main(process.argv.slice(2)));
}
