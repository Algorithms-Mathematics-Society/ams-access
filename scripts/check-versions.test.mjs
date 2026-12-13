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

// Each form below is valid Cargo. A form the reader does not understand must
// either be checked or stop the check, never be skipped.

test("the inline-table form inherits the workspace version", () => {
  assert.equal(
    inheritingCrateName('[package]\nname = "core-rs"\nversion = { workspace = true }\n'),
    "core-rs"
  );
});

test("trailing comments do not hide the package table or its version", () => {
  const manifest =
    '[package] # the crate\nname = "core-rs" # name\nversion.workspace = true # from root\n';
  assert.equal(inheritingCrateName(manifest), "core-rs");
});

test("single-quoted strings are read", () => {
  assert.equal(
    inheritingCrateName("[package]\nname = 'core-rs'\nversion.workspace = true\n"),
    "core-rs"
  );
  assert.equal(inheritingCrateName("[package]\nname = 'own'\nversion = '0.1.0'\n"), null);
  assert.deepEqual(workspaceMembers("[workspace]\nmembers = ['packages/core-rs']\n"), [
    "packages/core-rs",
  ]);
});

test("a ] inside a comment in the members list does not end it", () => {
  const toml = '[workspace]\nmembers = [\n    "a", # see [docs]\n    "b",\n]\n';
  assert.deepEqual(workspaceMembers(toml), ["a", "b"]);
});

test("CRLF line endings are read like LF", () => {
  const crlf = (text) => text.replace(/\n/g, "\r\n");
  assert.deepEqual(workspaceMembers(crlf(workspace)), [
    "apps/desktop/src-tauri",
    "packages/core-rs",
  ]);
  assert.equal(
    inheritingCrateName(crlf('[package]\nname = "core-rs"\nversion.workspace = true\n')),
    "core-rs"
  );
  assert.deepEqual(
    cargoLockProblems(crlf(lock("1.9.0", "2.0.0")), ["ams-access", "core-rs"], "2.0.0"),
    ["Cargo.lock lists ams-access at 1.9.0, expected 2.0.0 (from Cargo.toml)"]
  );
});

test("a member that neither inherits nor pins a version stops the check", () => {
  assert.throws(
    () => inheritingCrateName('[package]\nname = "odd"\nversion = 3\n', "packages/odd/Cargo.toml"),
    /packages\/odd\/Cargo.toml \[package\] neither inherits the workspace version nor pins its own/
  );
});

test("an empty members list stops the check", () => {
  assert.throws(() => workspaceMembers("[workspace]\nmembers = []\n"), /members list is empty/);
});

test("an empty crate list stops the check instead of passing", () => {
  assert.throws(() => cargoLockProblems(lock("1.0.0", "1.0.0"), [], "2.0.0"), /nothing to check/);
});
