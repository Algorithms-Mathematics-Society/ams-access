// Opens the two Windows installers and checks that the program inside knows
// which of them it came from.
//
//   node scripts/check-windows-packages.mjs target/release/bundle
//
// The bundler writes that mark into the program and only prints a warning when
// it fails. A program without it could not tell which update is meant for it.
// Runs on Windows: the MSI is unpacked by Windows itself, the setup.exe by 7-Zip.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const PROGRAM = "ams-access.exe";
const MARK = /__TAURI_BUNDLE_TYPE_VAR_([A-Z]{3})/g;

/**
 * Null when the program carries the mark of `kind`, otherwise what is wrong.
 *
 * Counted, not only searched: some compiler settings keep the names of all
 * kinds in the program for comparison, once each. The real mark comes on top.
 */
export function markProblem(program, kind) {
  const counts = new Map();
  for (const [, found] of program.toString("latin1").matchAll(MARK)) {
    counts.set(found, (counts.get(found) ?? 0) + 1);
  }
  if (counts.has("UNK")) return "the program was never marked";
  const own = counts.get(kind) ?? 0;
  if (own === 0) return `the mark ${kind} is missing`;
  for (const [other, count] of counts) {
    if (other !== kind && count >= own) return `the program is marked ${other}, expected ${kind}`;
  }
  return null;
}

export const NSIS = {
  folder: "nsis",
  ending: "-setup.exe",
  kind: "NSS",
  unpack: (file, dir) => ["7z", ["x", "-y", `-o${dir}`, file]],
};
const PACKAGES = [
  NSIS,
  {
    folder: "msi",
    ending: ".msi",
    kind: "MSI",
    // An administrative install only copies the files out; nothing is installed.
    unpack: (file, dir) => ["msiexec", ["/a", file, "/qn", `TARGETDIR=${dir}`]],
  },
];

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 180_000 });
  if (result.error) throw new Error(`${command} could not run: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${command} failed with ${result.status}`);
}

/** Unpacks an installer, calls `look(program, folder)` and removes the copy again. */
export function inPackage(file, { unpack }, look, execute = run) {
  const dir = mkdtempSync(path.join(process.env.RUNNER_TEMP ?? tmpdir(), "ams-package-"));
  try {
    execute(...unpack(file, dir));
    const programs = readdirSync(dir, { recursive: true }).filter(
      (name) => path.basename(name) === PROGRAM
    );
    if (programs.length !== 1) {
      throw new Error(
        `expected one ${PROGRAM} in ${path.basename(file)}, found ${programs.length}`
      );
    }
    return look(path.join(dir, programs[0]), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function checkPackages(bundleDir, execute = run) {
  for (const kindOfPackage of PACKAGES) {
    const { folder, ending, kind } = kindOfPackage;
    const source = path.resolve(bundleDir, folder);
    const found = readdirSync(source).filter((name) => name.endsWith(ending));
    if (found.length !== 1)
      throw new Error(`expected one ${ending} in ${folder}, found ${found.length}`);
    const look = (program) => markProblem(readFileSync(program), kind);
    const problem = inPackage(path.join(source, found[0]), kindOfPackage, look, execute);
    if (problem) throw new Error(`${found[0]}: ${problem}`);
    console.log(`OK ${found[0]} is marked ${kind}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    if (!process.argv[2]) throw new Error("the bundle folder is required");
    checkPackages(process.argv[2]);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
