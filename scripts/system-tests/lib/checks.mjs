import { appendFileSync } from "node:fs";

/**
 * The record of what a system test proved.
 *
 * Every check is declared before the test starts. A run passes only when each
 * declared check was reached and passed, so a job can never be green because
 * nothing ran, or because it stopped half way. A check may be skipped only when
 * its reason was declared too.
 */
export class Checks {
  #plan;
  #allowedSkips;
  #results = new Map();
  #log;

  /** Called with the id of a check that just failed, to keep what explains it. */
  onFailure = async () => {};

  /**
   * @param {Record<string, string>} plan check id to what it proves
   * @param {Record<string, string>} allowedSkips check id to why a hosted machine may not show it
   */
  constructor(plan, allowedSkips = {}, log = console.log) {
    if (Object.keys(plan).length === 0) throw new Error("a system test needs at least one check");
    for (const id of Object.keys(allowedSkips)) {
      if (!(id in plan)) throw new Error(`skip reason for an undeclared check: ${id}`);
    }
    this.#plan = plan;
    this.#allowedSkips = allowedSkips;
    this.#log = log;
  }

  /** Run one declared check. A returned value is kept as its evidence. */
  async run(id, body) {
    this.#claim(id);
    noteTime(`${id} begins`);
    const started = Date.now();
    try {
      const evidence = await body();
      this.#record(id, "passed", evidence, started);
      return true;
    } catch (error) {
      this.#record(id, "failed", error?.message ?? String(error), started);
      await Promise.resolve(id)
        .then(this.onFailure)
        .catch((problem) => this.#log(`no evidence kept for ${id}: ${problem.message}`));
      return false;
    }
  }

  /** Leave out a check whose skip was declared, with what was observed. */
  skip(id, observed) {
    this.#claim(id);
    const reason = this.#allowedSkips[id];
    if (!reason) {
      this.#record(id, "failed", `skipped without a declared reason: ${observed}`);
      return;
    }
    this.#record(id, "skipped", `${reason} Observed: ${observed}`);
  }

  /** Record what can no longer be tried, and why. Checks that have a result keep it. */
  block(ids, why) {
    for (const id of ids) {
      if (!(id in this.#plan)) throw new Error(`undeclared check: ${id}`);
      if (!this.#results.has(id)) this.#record(id, "failed", `not tried: ${why}`);
    }
  }

  /** Everything declared, with checks that were never reached counted as failed. */
  report() {
    const checks = Object.entries(this.#plan).map(([id, proves]) => ({
      id,
      proves,
      ...(this.#results.get(id) ?? { outcome: "failed", evidence: "never reached" }),
    }));
    const count = (outcome) => checks.filter((check) => check.outcome === outcome).length;
    const totals = {
      passed: count("passed"),
      failed: count("failed"),
      skipped: count("skipped"),
    };
    return { ok: totals.failed === 0 && totals.passed > 0, totals, checks };
  }

  #claim(id) {
    if (!(id in this.#plan)) throw new Error(`undeclared check: ${id}`);
    if (this.#results.has(id)) throw new Error(`check ran twice: ${id}`);
  }

  #record(id, outcome, evidence, started = Date.now()) {
    const text = typeof evidence === "string" ? evidence : JSON.stringify(evidence);
    const result = { outcome, evidence: text ?? "", ms: Date.now() - started };
    this.#results.set(id, result);
    noteTime(`${id} ${outcome} after ${result.ms} ms`);
    this.#log(`${outcome.toUpperCase().padEnd(7)} ${id} (${result.ms} ms) ${result.evidence}`);
  }
}

/** For a machine that may be lost before its report: when each check began and ended. */
function noteTime(text) {
  const file = process.env.SYSTEM_TEST_TIMES;
  if (file) appendFileSync(file, `${new Date().toISOString()} ${text}\n`);
}

/** The report as a table for the job's summary page. */
export function summaryTable(suite, { ok, totals, checks }) {
  const cell = (text) => String(text).replaceAll("|", "\\|").replace(/\s+/g, " ").slice(0, 300);
  return [
    `### ${suite}: ${ok ? "passed" : "FAILED"}`,
    "",
    `${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped with a reason`,
    "",
    "| Check | Result | Proves | Evidence |",
    "|---|---|---|---|",
    ...checks.map(
      ({ id, outcome, proves, evidence }) =>
        `| ${cell(id)} | ${outcome} | ${cell(proves)} | ${cell(evidence)} |`
    ),
    "",
  ].join("\n");
}
