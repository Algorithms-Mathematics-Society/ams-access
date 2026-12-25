import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { advisoriesIn, judge } from "./check-advisories.mjs";

// The shapes of pnpm 10, npm 11 and cargo-audit 0.23, cut down to what is read.
const pnpm = (id, severity) => ({
  advisories: {
    1: { github_advisory_id: id, module_name: "left", severity, title: "a title" },
  },
  metadata: {},
});
const npm = {
  auditReportVersion: 2,
  vulnerabilities: {
    outer: { via: ["inner"] },
    inner: {
      via: [
        {
          name: "inner",
          severity: "critical",
          title: "a title",
          url: "https://github.com/advisories/GHSA-n",
        },
      ],
    },
  },
};
const cargo = {
  vulnerabilities: {
    list: [{ advisory: { id: "RUSTSEC-1", title: "a title" }, package: { name: "crate" } }],
  },
  warnings: { yanked: [{ package: { name: "other" } }] },
};

test("the reports of all three tools are read", () => {
  const ids = (report) =>
    advisoriesIn(report).map((entry) => [entry.id, entry.package, entry.severity]);
  assert.deepEqual(ids(pnpm("GHSA-p", "low")), [["GHSA-p", "left", "low"]]);
  assert.deepEqual(ids(npm), [["GHSA-n", "inner", "critical"]]);
  assert.deepEqual(ids(cargo), [["RUSTSEC-1", "crate", "high"]]);
  assert.throws(() => advisoriesIn({ error: { code: "ENOAUDIT" } }));
});

test("only a serious advisory that nobody has judged is open", () => {
  const entry = (id, severity, name = "left") => ({ id, package: name, severity, title: "" });
  const found = [
    entry("A", "high"),
    entry("A", "high"),
    entry("B", "critical"),
    entry("C", "moderate"),
    entry("D", "low"),
    entry("E", "a new word"),
    entry("F", "high", "right"),
  ];
  const accepted = [
    { id: "B", package: "left", reason: "why" },
    { id: "F", package: "left", reason: "for another package" },
  ];
  const result = judge(found, accepted);
  const ids = (list) => list.map((item) => item.id);
  assert.deepEqual(ids(result.open), ["A", "E", "F"]);
  assert.deepEqual(ids(result.accepted), ["B"]);
  assert.deepEqual(ids(result.minor), ["C", "D"]);
  assert.deepEqual(ids(result.gone), ["F"]);
});

test("an open advisory fails the check, a report that is missing does not", () => {
  const folder = mkdtempSync(join(tmpdir(), "ams-advisories-"));
  try {
    const run = (name, text) => {
      writeFileSync(join(folder, name), text);
      const script = fileURLToPath(new URL("./check-advisories.mjs", import.meta.url));
      const env = { ...process.env, GITHUB_STEP_SUMMARY: "" };
      return spawnSync(process.execPath, [script, join(folder, name)], { encoding: "utf8", env });
    };
    const open = run("open.json", JSON.stringify(pnpm("GHSA-not-on-the-list", "high")));
    assert.equal(open.status, 1);
    assert.match(open.stdout, /GHSA-not-on-the-list left \(high\)/);
    assert.equal(run("low.json", JSON.stringify(pnpm("GHSA-low", "low"))).status, 0);
    const missing = run("empty.json", "");
    assert.equal(missing.status, 0);
    assert.match(missing.stdout, /::warning::.*nothing was checked there/);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test("every accepted advisory has a reason and is named once", () => {
  const list = JSON.parse(
    readFileSync(new URL("./accepted-advisories.json", import.meta.url), "utf8")
  );
  for (const entry of list) {
    assert.deepEqual(Object.keys(entry), ["id", "package", "reason"]);
    assert.ok(entry.reason.length > 20, `${entry.id} needs a reason`);
  }
  assert.equal(new Set(list.map((entry) => `${entry.id} ${entry.package}`)).size, list.length);
});
