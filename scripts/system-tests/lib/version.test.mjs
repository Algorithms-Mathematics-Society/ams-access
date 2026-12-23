import assert from "node:assert/strict";
import test from "node:test";
import { compareVersions, workspaceVersion } from "./version.mjs";

test("reads the workspace version and nothing else", () => {
  const manifest =
    '[workspace]\nmembers = []\n[workspace.package]\nversion = "7.8.9"\n[x]\nversion = "1.0.0"\n';
  assert.equal(workspaceVersion(manifest), "7.8.9");
  assert.throws(() => workspaceVersion('[package]\nversion = "1.0.0"\n'), /no version/);
  assert.match(workspaceVersion(), /^\d+\.\d+\.\d+$/);
});

test("compares by number, not by text", () => {
  assert.ok(compareVersions("6.0.10", "6.0.9") > 0);
  assert.ok(compareVersions("5.11.0", "6.0.0") < 0);
  assert.equal(compareVersions("6.0.1", "6.0.1"), 0);
});
