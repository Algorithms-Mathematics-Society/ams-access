import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Checks, summaryTable } from "./checks.mjs";

/**
 * Run one system test from start to exit code.
 *
 * `body` gets the checks and a folder for artefacts. Whatever it registers with
 * `defer` is undone in reverse order, also after a failure or a timeout, so a
 * broken test cannot leave the machine locked or offline.
 *
 * `attempt(what, action, ids)` is for a part that the parts after it do not
 * need: an error in it fails the run and the checks `ids` that it did not
 * reach, and the body goes on. It returns what `action` returned.
 */
export async function runSuite({ suite, plan, allowedSkips, timeoutMs, body }) {
  const artefacts = path.resolve(process.env.SYSTEM_TEST_ARTEFACTS ?? `system-test-${suite}`);
  mkdirSync(artefacts, { recursive: true });
  const checks = new Checks(plan, allowedSkips);
  const problems = [];
  const undo = [];
  const writeReport = () => {
    const report = { suite, problems, ...checks.report() };
    writeFileSync(path.join(artefacts, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    return report;
  };
  const attempt = async (what, action, ids = []) => {
    try {
      return await action();
    } catch (error) {
      problems.push(`${what}: ${error.stack ?? error}`);
      checks.block(ids, `${what}: ${error.message}`);
    }
  };

  await withDeadline(
    body({ checks, artefacts, attempt, defer: (what, action) => undo.push({ what, action }) }),
    timeoutMs,
    `${suite} did not finish within ${timeoutMs / 1000} s`
  ).catch((error) => problems.push(error.stack ?? String(error)));

  writeReport(); // The job may be cancelled during the cleanup.
  for (const { what, action } of undo.reverse()) {
    await withDeadline(Promise.resolve().then(action), 60_000, "no answer within 60 s").catch(
      (error) => problems.push(`cleanup "${what}": ${error.message}`)
    );
  }

  const report = writeReport();
  const ok = report.ok && problems.length === 0;
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryTable(suite, { ...report, ok }));
  }
  for (const problem of problems) console.error(`PROBLEM ${problem}`);
  for (const check of report.checks.filter(({ outcome }) => outcome === "failed")) {
    console.error(`::error title=${suite}::${check.id}: ${check.evidence.replace(/\s+/g, " ")}`);
  }
  console.log(`${suite}: ${ok ? "passed" : "failed"} ${JSON.stringify(report.totals)}`);
  // Exit even if the timed out body still holds a socket or a child open.
  process.exit(ok ? 0 : 1);
}

function withDeadline(work, ms, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}
