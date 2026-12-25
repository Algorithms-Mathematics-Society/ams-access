import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { beforeBuild, beforeUpload } from "./updater-release-state.mjs";

const release = (draft, ...names) => ({
  tag_name: "v6.1.0",
  draft,
  assets: names.map((name, id) => ({ id: id + 1, name })),
});
const other = { tag_name: "v6.0.1", draft: false, assets: [{ id: 9, name: "latest.json" }] };

test("a new tag and a draft get update files", () => {
  assert.deepEqual(beforeBuild([other], "v6.1.0"), { manifest: true, stale: null });
  assert.deepEqual(beforeBuild([other, release(true, "a.exe")], "v6.1.0"), {
    manifest: true,
    stale: null,
  });
});

test("a latest.json left on a draft is found, because its files are about to change", () => {
  assert.deepEqual(beforeBuild([release(true, "a.exe", "latest.json")], "v6.1.0"), {
    manifest: true,
    stale: 2,
  });
});

test("a published release never gets update files later", () => {
  assert.deepEqual(beforeBuild([release(false, "a.exe")], "v6.1.0"), {
    manifest: false,
    stale: null,
  });
});

test("a published release with a latest.json is not rebuilt", () => {
  assert.throws(
    () => beforeBuild([release(false, "a.exe", "latest.json")], "v6.1.0"),
    /must not change/
  );
});

test("the upload needs one unpublished draft without a latest.json", () => {
  beforeUpload([other, release(true, "a.exe")], "v6.1.0");
  assert.throws(() => beforeUpload([other], "v6.1.0"), /no draft/);
  assert.throws(() => beforeUpload([release(false, "a.exe")], "v6.1.0"), /already published/);
  assert.throws(() => beforeUpload([release(true, "latest.json")], "v6.1.0"), /already has/);
});

test("two releases for one tag stop both steps", () => {
  const twice = [release(true), release(false)];
  assert.throws(() => beforeBuild(twice, "v6.1.0"), /2 releases/);
  assert.throws(() => beforeUpload(twice, "v6.1.0"), /2 releases/);
});

// The command, with a stand-in for `gh` that answers from a file and writes
// down what it was asked to do.

function command(step, releases, status = 0) {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-release-state-"));
  try {
    writeFileSync(path.join(dir, "answer.json"), JSON.stringify([releases, [other]]));
    writeFileSync(path.join(dir, "output"), "");
    writeFileSync(path.join(dir, "calls"), "");
    writeFileSync(
      path.join(dir, "gh"),
      `#!/bin/sh\necho "$@" >> '${dir}/calls'\ncat '${dir}/answer.json'\nexit ${status}\n`
    );
    chmodSync(path.join(dir, "gh"), 0o755);
    const script = fileURLToPath(new URL("updater-release-state.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script, step, "v6.1.0"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GITHUB_REPOSITORY: "owner/name",
        GITHUB_OUTPUT: path.join(dir, "output"),
      },
    });
    return {
      status: result.status,
      output: readFileSync(path.join(dir, "output"), "utf8"),
      calls: readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n"),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the command tells the workflow what to do", () => {
  const list = "api --paginate --slurp repos/owner/name/releases?per_page=100";
  assert.deepEqual(command("before-build", [release(true, "a.exe")]), {
    status: 0,
    output: "update_manifest=true\n",
    calls: [list],
  });
  assert.deepEqual(command("before-build", [release(false, "a.exe")]), {
    status: 0,
    output: "update_manifest=false\n",
    calls: [list],
  });
  assert.deepEqual(command("before-build", [release(true, "latest.json")]), {
    status: 0,
    output: "update_manifest=true\n",
    calls: [list],
  });
});

test("before the files are replaced, the latest.json that names the old ones goes", () => {
  const list = "api --paginate --slurp repos/owner/name/releases?per_page=100";
  assert.deepEqual(command("before-files", [release(true, "latest.json")]), {
    status: 0,
    output: "",
    calls: [list, "api --method DELETE repos/owner/name/releases/assets/1"],
  });
  for (const releases of [[], [release(true, "a.exe")], [release(false, "a.exe")]]) {
    assert.deepEqual(command("before-files", releases), { status: 0, output: "", calls: [list] });
  }
  const published = command("before-files", [release(false, "latest.json")]);
  assert.equal(published.status, 1);
  assert.deepEqual(published.calls, [list]);
});

test("the command changes nothing when it refuses or GitHub does not answer", () => {
  const published = command("before-build", [release(false, "latest.json")]);
  assert.equal(published.status, 1);
  assert.equal(published.output, "");
  assert.equal(published.calls.length, 1);
  assert.equal(command("before-build", [], 1).status, 1);
  assert.equal(command("before-build", [], 1).output, "");
  assert.equal(command("before-upload", [release(false)]).status, 1);
  assert.equal(command("before-upload", [release(true)]).status, 0);
});
