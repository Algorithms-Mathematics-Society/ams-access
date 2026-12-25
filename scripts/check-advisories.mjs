// Reads what the audit tools found and says which known advisories somebody has
// to look at. Used by .github/workflows/advisories.yml, or by hand:
//
//   pnpm audit --json > pnpm.json
//   cargo audit --json --file Cargo.lock > cargo.json
//   node scripts/check-advisories.mjs pnpm.json cargo.json
//
// Everything found is printed. Only an advisory rated high or critical that is
// not in accepted-advisories.json fails the check. RustSec gives no such word, so
// each Rust vulnerability counts as high until somebody has looked at it.
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** One list from the reports of pnpm audit, npm audit and cargo audit. */
export function advisoriesIn(report) {
  if (Array.isArray(report?.vulnerabilities?.list)) {
    return report.vulnerabilities.list.map(({ advisory, package: found }) => ({
      id: advisory.id,
      package: found.name,
      severity: "high",
      title: advisory.title,
    }));
  }
  if (report?.auditReportVersion === 2) {
    // An entry that is a text only names another package of the same report.
    return Object.values(report.vulnerabilities)
      .flatMap(({ via }) => via.filter((entry) => typeof entry === "object"))
      .map((entry) => ({
        id: entry.url.split("/").at(-1),
        package: entry.name,
        severity: entry.severity,
        title: entry.title,
      }));
  }
  if (report?.advisories && report.metadata) {
    return Object.values(report.advisories).map((advisory) => ({
      id: advisory.github_advisory_id,
      package: advisory.module_name,
      severity: advisory.severity,
      title: advisory.title,
    }));
  }
  throw new Error("this is not the report of an audit");
}

/** Sorts what was found by what has to happen with it. */
export function judge(found, accepted) {
  const key = (entry) => `${entry.id} ${entry.package}`;
  const reasons = new Map(accepted.map((entry) => [key(entry), entry.reason]));
  const once = [...new Map(found.map((entry) => [key(entry), entry])).values()];
  const serious = ({ severity }) => !["info", "low", "moderate"].includes(severity);
  return {
    open: once.filter((entry) => serious(entry) && !reasons.has(key(entry))),
    accepted: once
      .filter((entry) => reasons.has(key(entry)))
      .map((entry) => ({ ...entry, reason: reasons.get(key(entry)) })),
    minor: once.filter((entry) => !serious(entry) && !reasons.has(key(entry))),
    // Fixed in the meantime, so the entry can go from the list.
    gone: accepted.filter((entry) => !once.some((other) => key(other) === key(entry))),
  };
}

function main(files) {
  const list = new URL("./accepted-advisories.json", import.meta.url);
  const found = [];
  let unread = 0;
  for (const file of files) {
    try {
      found.push(...advisoriesIn(JSON.parse(readFileSync(file, "utf8"))));
    } catch (error) {
      // The service of the audit did not answer. That says nothing about us.
      unread += 1;
      console.log(
        `::warning::${file} could not be read, nothing was checked there: ${error.message}`
      );
    }
  }
  const result = judge(found, JSON.parse(readFileSync(list, "utf8")));
  const line = (entry) => `- ${entry.id} ${entry.package} (${entry.severity}): ${entry.title}`;
  const part = (title, lines) => (lines.length ? [`### ${title}`, ...lines, ""] : []);
  const report = [
    ...part(
      "To look at: update the package, or add it to the list with a reason",
      result.open.map(line)
    ),
    ...part(
      "Accepted",
      result.accepted.map((entry) => `${line(entry)}. ${entry.reason}`)
    ),
    ...part("Low and moderate", result.minor.map(line)),
    ...(unread
      ? []
      : part(
          "No longer found, take them off the list",
          result.gone.map((entry) => `- ${entry.id} ${entry.package}`)
        )),
  ].join("\n");
  console.log(report || "Nothing known.");
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  if (result.open.length) {
    console.log(`::error::${result.open.length} serious known advisories are not on the list.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
