// Rules that every workflow keeps, so that nobody but us decides what a release
// contains. A change that breaks one of them fails in CI, not after a release.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { jobsOf, stepTextsOf } from "./workflow-files.mjs";

const folder = new URL("../.github/workflows/", import.meta.url);
const workflows = new Map(
  readdirSync(folder).map((file) => [file, readFileSync(new URL(file, folder), "utf8")])
);

// Jobs that may change something on GitHub, and what. A new one has to be
// written down here, where the reviewer of the pull request sees it.
const MAY_WRITE = {
  "release.yml": { upload: "contents: write", "updater-manifest": "contents: write" },
};
const RELEASES = ["release.yml", "store-release.yml"];

const text = (file) => workflows.get(file).replace(/^\s*#.*\n/gm, "");
const everyUse = (action) =>
  [...workflows.keys()].reduce(
    (sum, file) => sum + text(file).split(`uses: ${action}@`).length - 1,
    0
  );

test("the workflows are read correctly", () => {
  assert.ok(workflows.has("ci.yml") && RELEASES.every((file) => workflows.has(file)));
  for (const file of workflows.keys()) {
    const jobs = [...jobsOf(workflows.get(file)).values()];
    assert.ok(jobs.length > 0, file);
    // Every `uses:` is in a step that stepTextsOf finds, or a rule below looks past it.
    const found = jobs.flatMap((job) => stepTextsOf(job).join("").match(/uses:/g) ?? []);
    assert.equal(found.length, text(file).match(/uses:/g).length, file);
  }
});

test("every action is named by its full commit, with the version beside it", () => {
  for (const file of workflows.keys()) {
    for (const [, action] of text(file).matchAll(/uses: *(.*)/g)) {
      assert.match(
        action,
        /^[\w-]+\/[\w./-]+@[0-9a-f]{40} # (v\d+\.\d+\.\d+|master, \d{4}-)/,
        file
      );
    }
  }
});

test("one action is the same commit everywhere", () => {
  const seen = new Map();
  for (const file of workflows.keys()) {
    for (const [, name, commit] of text(file).matchAll(/uses: ([^@]+)@(.*)/g)) {
      assert.equal(seen.get(name) ?? commit, commit, `${name} in ${file}`);
      seen.set(name, commit);
    }
  }
});

test("the Rust compiler is the same version everywhere, and not the newest of the day", () => {
  const lab = readFileSync(
    new URL("../tests/linux-e2e/docker/Dockerfile", import.meta.url),
    "utf8"
  );
  const versions = [
    lab.match(/^ARG RUST=(.*)$/m)[1],
    ...[...workflows.keys()].flatMap((file) =>
      [...text(file).matchAll(/uses: dtolnay\/rust-toolchain@.*\n +with:\n +toolchain: (.*)/g)].map(
        (found) => found[1]
      )
    ),
  ];
  assert.equal(versions.length - 1, everyUse("dtolnay/rust-toolchain"), "each says its version");
  assert.match(versions[0], /^\d+\.\d+\.\d+$/);
  assert.deepEqual([...new Set(versions)], [versions[0]]);
});

test("nothing is built before Cargo.lock is known to be current", () => {
  let builders = 0;
  for (const file of workflows.keys()) {
    for (const [name, job] of jobsOf(workflows.get(file))) {
      const steps = stepTextsOf(job);
      const setup = steps.findIndex((step) => step.includes("uses: dtolnay/rust-toolchain@"));
      if (setup < 0) {
        assert.doesNotMatch(job, /\bcargo (build|test)\b|tauri build/, `${file} ${name}`);
        continue;
      }
      builders++;
      // Cargo keeps to a current file. Only with a stale one it takes other versions.
      assert.match(steps[setup + 1], /^ {8}run: cargo metadata --locked /m, `${file} ${name}`);
    }
  }
  assert.ok(builders >= 5, "the jobs that build were not found");
});

test("a workflow may only read, except the jobs named here", () => {
  for (const file of workflows.keys()) {
    const [top] = text(file).split(/^jobs:\n/m);
    assert.match(top, /^permissions:\n {2}contents: read\n(?! )/m, file);
    const writing = {};
    for (const [name, job] of jobsOf(workflows.get(file))) {
      const block = job.match(/^ {4}permissions:(.*)\n((?: {6}.*\n)*)/m);
      if (block === null) continue;
      assert.equal(block[1], "", `${file} ${name}: permissions are listed one by one`);
      const rights = block[2].trim().split(/\n\s*/);
      const write = rights.filter((right) => !/^[\w-]+: (read|none)$/.test(right));
      if (write.length > 0) writing[name] = write.join(", ");
    }
    assert.deepEqual(writing, MAY_WRITE[file] ?? {}, file);
  }
});

test("no checkout leaves the token of the job on the disk", () => {
  for (const file of workflows.keys()) {
    for (const [name, job] of jobsOf(workflows.get(file))) {
      for (const step of stepTextsOf(job)) {
        if (!step.includes("actions/checkout@")) continue;
        assert.match(step, /^ {10}persist-credentials: false$/m, `${file} ${name}`);
      }
    }
  }
});

test("a release is built from the source alone, not from what an earlier run left", () => {
  for (const file of RELEASES) {
    assert.doesNotMatch(text(file), /actions\/cache|sccache|^\s*cache: /im, file);
  }
});
