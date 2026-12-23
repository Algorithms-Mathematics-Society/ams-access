import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { appProcesses, crashReports, largestWindow, parseProcesses } from "./mac-app.mjs";

const PROGRAM = "/Applications/AMS Access.app/Contents/MacOS/ams-access";

test("tells the app from its watchdog and from everything else", () => {
  const processes = parseProcesses(
    [
      "    1     0 /sbin/launchd",
      `  501     1 ${PROGRAM}`,
      `  502   501 ${PROGRAM} --lockdown-watchdog 501 1793933311000`,
      `  503     1 grep ${PROGRAM}`,
    ].join("\n")
  );
  const { main, helpers } = appProcesses(processes);
  assert.deepEqual(main, [{ pid: 501, parent: 1, command: PROGRAM }]);
  assert.deepEqual(
    helpers.map(({ pid }) => pid),
    [502]
  );
});

test("picks the largest window of the right process", () => {
  const window = (pid, width, height) => ({ pid, width, height });
  const state = { windows: [window(1, 9, 9), window(2, 1, 1), window(2, 5, 5)] };
  assert.deepEqual(largestWindow(state, 2), window(2, 5, 5));
  assert.equal(largestWindow(state, 3), undefined);
});

test("finds only new crash reports of our programs", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "ams-reports-"));
  const file = (name) => path.join(folder, name);
  for (const name of ["ams-access-new.ips", "ams-access-old.ips", "Safari-new.ips"]) {
    writeFileSync(file(name), "");
  }
  writeFileSync(file("com.ams.access.networkhelper-new.ips"), "");
  const hourAgo = Date.now() / 1000 - 3600;
  utimesSync(file("ams-access-old.ips"), hourAgo, hourAgo);
  const found = crashReports(Date.now() - 60_000, [folder, "/no/such/folder"]);
  assert.deepEqual(found.sort(), [
    file("ams-access-new.ips"),
    file("com.ams.access.networkhelper-new.ips"),
  ]);
});
