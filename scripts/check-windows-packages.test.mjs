import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { checkPackages, markProblem } from "./check-windows-packages.mjs";

const program = (...marks) =>
  Buffer.concat([
    Buffer.from([0x4d, 0x5a, 0x00, 0xff]),
    ...marks.map((mark) => Buffer.from(`__TAURI_BUNDLE_TYPE_VAR_${mark}`)),
  ]);

test("only the mark of the right package passes", () => {
  assert.equal(markProblem(program("NSS"), "NSS"), null);
  assert.match(markProblem(program("MSI"), "NSS"), /NSS is missing/);
  assert.match(markProblem(program("UNK"), "NSS"), /never marked/);
  assert.match(markProblem(program(), "NSS"), /NSS is missing/);
});

test("names kept for comparison do not count as the mark", () => {
  const names = ["DEB", "RPM", "APP", "MSI", "NSS"];
  assert.equal(markProblem(program("NSS", ...names), "NSS"), null);
  assert.match(markProblem(program("UNK", ...names), "NSS"), /never marked/);
  assert.match(markProblem(program("MSI", ...names), "NSS"), /marked MSI, expected NSS/);
});

/** A bundle folder, and an unpacker that "unpacks" the programs it is given. */
function bundle(t, programs, installers = { nsis: ["A B_1-setup.exe"], msi: ["A B_1.msi"] }) {
  const dir = mkdtempSync(path.join(tmpdir(), "ams-windows-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [folder, names] of Object.entries(installers)) {
    mkdirSync(path.join(dir, folder));
    for (const name of names) writeFileSync(path.join(dir, folder, name), "");
  }
  const calls = [];
  const targets = [];
  const execute = (command, args) => {
    calls.push([command, ...args]);
    const target = args.find((a) => /^(-o|TARGETDIR=)/.test(a)).replace(/^(-o|TARGETDIR=)/, "");
    targets.push(target);
    for (const [name, content] of Object.entries(programs[command])) {
      mkdirSync(path.dirname(path.join(target, name)), { recursive: true });
      writeFileSync(path.join(target, name), content);
    }
  };
  return { dir, calls, targets, execute };
}

test("both installers are opened and the copies are removed", (t) => {
  const { dir, calls, targets, execute } = bundle(t, {
    "7z": { "ams-access.exe": program("NSS") },
    msiexec: { "PFiles/AMS Access/ams-access.exe": program("MSI") },
  });
  checkPackages(dir, execute);
  assert.deepEqual(calls, [
    ["7z", "x", "-y", `-o${targets[0]}`, path.join(dir, "nsis", "A B_1-setup.exe")],
    ["msiexec", "/a", path.join(dir, "msi", "A B_1.msi"), "/qn", `TARGETDIR=${targets[1]}`],
  ]);
  for (const target of targets) assert.equal(existsSync(target), false);
});

test("exchanged marks, a missing program and a missing installer are refused", (t) => {
  const good = { "ams-access.exe": program("MSI") };
  const exchanged = bundle(t, { "7z": good, msiexec: good });
  assert.throws(() => checkPackages(exchanged.dir, exchanged.execute), /setup\.exe: the mark NSS/);
  const empty = bundle(t, { "7z": {}, msiexec: {} });
  assert.throws(() => checkPackages(empty.dir, empty.execute), /expected one ams-access\.exe/);
  const none = bundle(t, {}, { nsis: [], msi: [] });
  assert.throws(() => checkPackages(none.dir, none.execute), /expected one -setup\.exe/);
});

// The rest of the proof needs Windows: scripts/system-tests/windows/installers.mjs
// installs both packages, also over older versions.
test("both installers refuse the same older Windows with the same sentence", () => {
  const folder = path.join(import.meta.dirname, "../apps/desktop/src-tauri");
  const read = (file) => readFileSync(path.join(folder, file), "utf8");
  const { nsis, wix } = JSON.parse(read("tauri.conf.json")).bundle.windows;
  const setup = read(nsis.installerHooks);
  const [fragment] = wix.fragmentPaths.map(read);
  const sentence = "AMS Access needs Windows 10 or Windows 11, 64 bit.";
  assert.ok(setup.includes(`"${sentence}" /SD IDOK`), "no question in a silent installation");
  assert.ok(fragment.includes(`<Condition Message="${sentence}">`));
  // With and without windows, and before the first file.
  assert.match(setup, /!define MUI_CUSTOMFUNCTION_GUIINIT RefuseOlderWindows/);
  assert.match(setup, /!macro NSIS_HOOK_PREINSTALL\s+Call RefuseOlderWindows/);
  // An installed version can always be repaired and removed.
  assert.match(fragment, /CDATA\[Installed OR WINDOWSTENORNEWER\]/);
  assert.match(fragment, /Property Id="WINDOWSTENORNEWER" Secure="yes"/);
});
