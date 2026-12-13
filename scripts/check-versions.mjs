// One version, declared once.
//
// The Cargo workspace said 0.1.0 while every shipping manifest said 1.1.0, for
// several releases. Nothing noticed because `tauri.conf.json > version`
// silently overrides the crate version, so the installers were labelled
// correctly and the binary metadata was not.
//
// `tauri.conf.json` no longer declares a version at all — Tauri falls back to
// the crate — and this checks that everything else agrees with it.
//
// Cargo.lock is checked too. 5.9.0 bumped Cargo.toml but left the workspace
// crates at 5.8.0 in the lockfile, so every local build rewrote Cargo.lock and
// nothing here noticed.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  cargoLockProblems,
  inheritingCrateName,
  workspaceMembers,
} from "./cargo-lock-versions.mjs";

const root = new URL("../", import.meta.url);
const read = (path) => readFileSync(fileURLToPath(new URL(path, root)), "utf8");

function cargoWorkspaceVersion() {
  const toml = read("Cargo.toml");
  const section = toml.split("[workspace.package]")[1];
  if (!section) throw new Error("Cargo.toml has no [workspace.package] section");
  const match = section.match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!match) throw new Error("[workspace.package] has no version");
  return match[1];
}

const expected = cargoWorkspaceVersion();

const manifests = [
  "apps/desktop/package.json",
  "apps/web/package.json",
  "packages/api-client/package.json",
];

const problems = [];

// Tag releases must carry the version they advertise. Keep this opt-in so
// branch and pull-request CI can run the same manifest check without treating
// a branch name as a release tag.
const releaseTag = process.env.RELEASE_TAG;
if (releaseTag !== undefined) {
  const expectedTag = `v${expected}`;
  if (releaseTag !== expectedTag) {
    problems.push(
      `release tag is ${JSON.stringify(releaseTag)}, expected ${expectedTag} ` + `(from Cargo.toml)`
    );
  }
}

for (const path of manifests) {
  const found = JSON.parse(read(path)).version;
  if (found !== expected) {
    problems.push(`${path} is ${found}, expected ${expected} (from Cargo.toml)`);
  }
}

// Edit these entries by hand when bumping. Never `cargo update`: the lockfile
// is pinned on purpose (see RELEASE.md).
const workspaceCrates = workspaceMembers(read("Cargo.toml"))
  .map((member) => inheritingCrateName(read(`${member}/Cargo.toml`), `${member}/Cargo.toml`))
  .filter((name) => name !== null);
problems.push(...cargoLockProblems(read("Cargo.lock"), workspaceCrates, expected));

// The one that must NOT be set: if it comes back, it silently wins over the
// crate version again and the drift becomes invisible again.
if (JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json")).version !== undefined) {
  problems.push(
    "apps/desktop/src-tauri/tauri.conf.json declares a version. Remove it — " +
      "it overrides the Cargo workspace version and hides drift."
  );
}

if (problems.length > 0) {
  console.error(`Version mismatch (workspace version is ${expected}):`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(
  releaseTag === undefined
    ? `OK all manifests agree on ${expected}`
    : `OK all manifests agree on ${expected} and release tag is v${expected}`
);
