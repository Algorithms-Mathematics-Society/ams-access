import assert from "node:assert/strict";
import test from "node:test";
import {
  cargoLockProblems,
  inheritingCrateName,
  workspaceMembers,
} from "./cargo-lock-versions.mjs";

const workspace = `[workspace]
resolver = "2"
exclude = ["packages/standalone"]
members = [
    "apps/desktop/src-tauri",
    "packages/core-rs",
]

[workspace.package]
version = "2.0.0"
`;

const lock = (appVersion, coreVersion) => `version = 4

[[package]]
name = "ams-access"
version = "${appVersion}"
dependencies = [
 "core-rs",
]

[[package]]
name = "core-rs"
version = "${coreVersion}"

[[package]]
name = "core-rs"
version = "0.9.0"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "00"
`;

test("reads the workspace members, not the excluded crates", () => {
  assert.deepEqual(workspaceMembers(workspace), ["apps/desktop/src-tauri", "packages/core-rs"]);
});

test("refuses member globs instead of silently checking nothing", () => {
  assert.throws(
    () => workspaceMembers('[workspace]\nmembers = ["packages/*"]\n'),
    /globs are not supported/
  );
});

test("only crates that inherit the workspace version are checked", () => {
  const inherits = '[package]\nname = "core-rs"\nversion.workspace = true\n\n[dependencies]\n';
  const pinned = '[package]\nname = "own-version"\nversion = "0.1.0"\n';
  assert.equal(inheritingCrateName(inherits), "core-rs");
  assert.equal(inheritingCrateName(pinned), null);
});

test("passes when every workspace crate carries the workspace version", () => {
  assert.deepEqual(
    cargoLockProblems(lock("2.0.0", "2.0.0"), ["ams-access", "core-rs"], "2.0.0"),
    []
  );
});

test("names each stale workspace crate and ignores registry crates of the same name", () => {
  assert.deepEqual(cargoLockProblems(lock("1.9.0", "1.9.0"), ["ams-access", "core-rs"], "2.0.0"), [
    "Cargo.lock lists ams-access at 1.9.0, expected 2.0.0 (from Cargo.toml)",
    "Cargo.lock lists core-rs at 1.9.0, expected 2.0.0 (from Cargo.toml)",
  ]);
});

test("a workspace crate missing from Cargo.lock is a problem", () => {
  assert.deepEqual(cargoLockProblems(lock("2.0.0", "2.0.0"), ["network-helper"], "2.0.0"), [
    "Cargo.lock has no entry for workspace crate network-helper",
  ]);
});
