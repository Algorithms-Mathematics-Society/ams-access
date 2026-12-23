// An upgrade must not start the new network helper while launchd is still
// taking the old one down. Runs the shell command of the real install script
// up to that point, with stand-ins for launchctl and sleep.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { helperScript } from "./helper-script.mjs";

function stopOldHelper(goneAfter) {
  const script = helperScript("install_network_helper", {
    helper_binary: "/a",
    plist_source: "/b",
    client_binary: "/c",
  });
  const start = script.indexOf("(/bin/launchctl bootout");
  const end = script.indexOf(" && /bin/rm -f ", start);
  assert.ok(start > 0 && end > start, "the script stops the old helper before it removes files");
  const dir = mkdtempSync(path.join(tmpdir(), "helper-upgrade-"));
  try {
    const log = path.join(dir, "log");
    const tool = (name, body) => {
      const file = path.join(dir, name);
      writeFileSync(file, `#!/bin/sh\necho "${name} $1" >> '${log}'\n${body}\n`);
      chmodSync(file, 0o755);
      return file;
    };
    // Known to launchd for the first `goneAfter` questions, then no longer.
    const launchctl = tool(
      "launchctl",
      `[ "$1" = print ] || exit 0\n[ "$(grep -c 'launchctl print' '${log}')" -le ${goneAfter} ]`
    );
    const command = script
      .slice(start, end)
      .replace('" & quoted form of plistDest & "', "/x.plist")
      .replaceAll("/bin/launchctl", launchctl)
      .replaceAll("/bin/sleep", tool("sleep", "exit 0"));
    execFileSync("/bin/sh", ["-ec", command]);
    const lines = readFileSync(log, "utf8").trim().split("\n");
    return {
      first: lines[0],
      asked: lines.filter((line) => line === "launchctl print").length,
      waited: lines.filter((line) => line.startsWith("sleep")).length,
    };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

test("waits until launchd no longer knows the old helper", () => {
  assert.deepEqual(stopOldHelper(3), { first: "launchctl bootout", asked: 4, waited: 3 });
});

test("does not wait when no helper was installed", () => {
  assert.deepEqual(stopOldHelper(0), { first: "launchctl bootout", asked: 1, waited: 0 });
});

test("goes on after a limit when the old helper never disappears", () => {
  assert.deepEqual(stopOldHelper(1000), { first: "launchctl bootout", asked: 50, waited: 50 });
});
