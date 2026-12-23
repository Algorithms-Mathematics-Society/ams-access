import assert from "node:assert/strict";
import test from "node:test";
import { workspaceVersion } from "../lib/version.mjs";
import { upgradeBases } from "./public-release.mjs";

const versions = (current, published) =>
  upgradeBases(
    current,
    published?.map((version) => ({ version }))
  ).map(({ version }) => version);

test("upgrades from the newest older release", () => {
  assert.deepEqual(versions("6.1.0", ["6.0.1", "6.0.0"]), ["6.0.1"]);
});

test("before the version bump also installs over the release with the same number", () => {
  assert.deepEqual(versions("6.0.1", ["6.0.1", "6.0.0", "5.11.0"]), ["6.0.1", "6.0.0"]);
});

test("a version with nothing to upgrade from is an error, not an empty test", () => {
  assert.throws(() => versions("6.0.0", ["6.0.1", "6.0.0"]), /no published release is older/);
});

test("this checkout has a release to upgrade from", () => {
  assert.ok(versions(workspaceVersion()).length >= 1);
});
