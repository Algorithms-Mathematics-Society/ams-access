// May this commit be released? Only when it is on main and every job of ci.yml
// succeeded for it there.
//
//   node scripts/release-gate.mjs            (in the checkout of the tag)
//
// Needs GH_TOKEN, which may read contents and actions, and GITHUB_REPOSITORY.
// Which jobs there have to be is read from the ci.yml of the commit itself, so a
// new job counts from the day it exists.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { checkNamesOf } from "./workflow-files.mjs";

const AGAIN = 'open the run, choose "Re-run failed jobs", wait until it is green';

/** What is wrong with one job, or null. */
function problemOf(name, job) {
  if (job === undefined) return `${name}: did not run`;
  if (job.status !== "completed") return `${name}: not finished`;
  if (job.conclusion === "success") return null;
  // GitHub gives up after a while when it has no free Mac. Nothing was tested then.
  if (job.conclusion === "cancelled" && !job.runner_name) {
    return `${name}: never got a computer from GitHub, so nothing was tested`;
  }
  return `${name}: ${job.conclusion}`;
}

/**
 * Throws with what to do, unless the commit may be released.
 * `position` is where GitHub sees the commit compared with main, `runs` are the
 * runs of ci.yml for the commit on main, and `jobsOfRun` asks for the jobs of one.
 */
export function gate({ position, runs, jobsOfRun, required }) {
  if (required.length === 0) throw new Error("ci.yml names no job, so nothing can be checked");
  if (position !== "identical" && position !== "behind") {
    throw new Error(
      "This commit is not on main. Merge it with a pull request, and tag the commit that is on main."
    );
  }
  if (runs.length === 0) {
    throw new Error(
      "CI has not run for this commit on main. Tag the commit of a merge, or the newest commit of a push: only those are tested."
    );
  }
  const run = runs.reduce((newest, other) => (other.id > newest.id ? other : newest));
  const jobs = new Map(jobsOfRun(run.id).map((job) => [job.name, job]));
  const problems = required.map((name) => problemOf(name, jobs.get(name))).filter(Boolean);
  if (problems.length === 0) return run;

  const waiting = required.some((name) => jobs.has(name) && jobs.get(name).status !== "completed");
  const next = waiting
    ? "CI is still running. Wait until it is finished and green"
    : `To repair it, ${AGAIN}. If a test fails again, fix it on main and make a new tag`;
  throw new Error(
    `CI is not green for this commit:\n  ${problems.join("\n  ")}\n${next}. Then choose "Re-run failed jobs" in this release run.\n${run.html_url}`
  );
}

function main() {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error("GITHUB_REPOSITORY is required");
  const ask = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", `repos/${repository}/${path}`], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      })
    );
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const run = gate({
    position: ask(`compare/main...${commit}`).status,
    runs: ask(`actions/workflows/ci.yml/runs?head_sha=${commit}&branch=main&event=push`)
      .workflow_runs,
    jobsOfRun: (id) => ask(`actions/runs/${id}/jobs?filter=latest&per_page=100`).jobs,
    required: checkNamesOf(readFileSync(".github/workflows/ci.yml", "utf8")),
  });
  console.log(`OK ${commit} is on main and every check is green: ${run.html_url}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (error) {
    // GitHub shows an annotation with its line breaks only in this form.
    console.error(`::error::${error.message.replaceAll("%", "%25").replaceAll("\n", "%0A")}`);
    process.exit(1);
  }
}
