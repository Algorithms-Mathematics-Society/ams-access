// Makes the second Windows installer: the same program, with Microsoft's whole
// WebView2 inside, for computers that have none and cannot download it.
//
//   node scripts/build-offline-installer.mjs target/release/bundle [options for `tauri bundle`]
//
// Runs on Windows after `tauri build`, and packs the program that is already
// there. The result has a folder of its own, nsis-offline, so that whoever
// looks for the one normal installer still finds one.

import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inPackage, markProblem, NSIS } from "./check-windows-packages.mjs";

const desktop = path.resolve(import.meta.dirname, "../apps/desktop");
const CONFIG = path.join(desktop, "src-tauri/tauri.offline.conf.json");

export const offlineName = (normal) => {
  if (!/_x64-setup\.exe$/.test(normal)) throw new Error(`${normal} is not the normal installer`);
  return normal.replace(/_x64-setup\.exe$/, "_x64-offline-setup.exe");
};

/** The full WebView2 has far more than this, the small program that only downloads it far less. */
const WHOLE_WEBVIEW = 100_000_000;

function bundleWithTauri(options) {
  const cli = path.join(desktop, "node_modules/@tauri-apps/cli/tauri.js");
  const args = [cli, "bundle", "--bundles", "nsis", "--config", CONFIG, ...options];
  const { status, error } = spawnSync(process.execPath, args, { cwd: desktop, stdio: "inherit" });
  if (error || status !== 0) throw new Error(`tauri bundle failed: ${error?.message ?? status}`);
}

/** Who signed a file, or null when Windows does not accept the signature. */
function signerOf(file) {
  const script =
    "$s = Get-AuthenticodeSignature -LiteralPath $env:SIGNED_FILE;" +
    " if ($s.Status -eq 'Valid') { $s.SignerCertificate.Subject }";
  const { stdout, error } = spawnSync(
    "pwsh",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      encoding: "utf8",
      env: { ...process.env, SIGNED_FILE: file },
      timeout: 120_000,
    }
  );
  if (error) throw error;
  return stdout.trim() || null;
}

/** Null when a folder with the unpacked installer is complete, otherwise what is wrong. */
export function contentProblem(program, dir, signer = signerOf) {
  const mark = markProblem(readFileSync(program), NSIS.kind);
  if (mark) return mark;
  const found = readdirSync(dir, { recursive: true }).filter((name) =>
    /webview2.*\.exe$/i.test(path.basename(name))
  );
  if (found.length !== 1) return `expected one WebView2 installer inside, found ${found.length}`;
  const webview = path.join(dir, found[0]);
  const { size } = statSync(webview);
  if (size < WHOLE_WEBVIEW) return `the WebView2 inside has only ${size} bytes, so it downloads`;
  // It is fetched while we build, and everybody who installs the app runs it.
  const subject = signer(webview);
  if (!/(^|, )O=Microsoft Corporation(,|$)/.test(subject ?? "")) {
    return `the WebView2 inside is not signed by Microsoft (${subject ?? "no valid signature"})`;
  }
  return null;
}

export function buildOffline(bundleDir, options = [], tools = {}) {
  const { bundle = bundleWithTauri, unpack, signer } = tools;
  const folder = (name) => path.resolve(bundleDir, name);
  const installers = (dir) => readdirSync(dir).filter((name) => name.endsWith(NSIS.ending));

  const normal = installers(folder("nsis"));
  if (normal.length !== 1) throw new Error(`expected one normal installer, found ${normal.length}`);
  const result = path.join(folder("nsis-offline"), offlineName(normal[0]));

  // Tauri gives both the same name and place.
  rmSync(folder("nsis-offline"), { recursive: true, force: true });
  renameSync(folder("nsis"), folder("nsis-normal"));
  try {
    bundle(options);
    const made = installers(folder("nsis"));
    if (made.join() !== normal[0]) throw new Error(`expected ${normal[0]}, made ${made}`);
    mkdirSync(folder("nsis-offline"));
    renameSync(path.join(folder("nsis"), made[0]), result);
  } finally {
    rmSync(folder("nsis"), { recursive: true, force: true });
    renameSync(folder("nsis-normal"), folder("nsis"));
  }

  const problem = inPackage(
    result,
    NSIS,
    (program, dir) => contentProblem(program, dir, signer),
    unpack
  );
  if (problem) throw new Error(`${path.basename(result)}: ${problem}`);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const [bundleDir, ...options] = process.argv.slice(2);
    if (!bundleDir) throw new Error("the bundle folder is required");
    const file = buildOffline(bundleDir, options);
    console.log(`OK ${path.basename(file)}, ${Math.round(statSync(file).size / 1e6)} MB`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
