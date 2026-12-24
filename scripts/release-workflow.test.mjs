// What release.yml promises about signed updates, and its scripts run as written.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { draftRelease, throwawayKey } from "./updater-fixtures.mjs";
import { UPDATES } from "./updater-manifest.mjs";
import { jobsOf, stepsOf } from "./workflow-files.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(path.join(root, file), "utf8");
const work = mkdtempSync(path.join(tmpdir(), "ams-release-workflow-"));
after(() => rmSync(work, { recursive: true, force: true }));

const LAST = "updater-manifest";
const SWITCH = "vars.UPDATER_SIGNING_ENABLED == 'true'";

/** The shell script of a step, with the given `${{ }}` values filled in. */
function scriptOf(step, values = {}) {
  const block = step.match(/^ {8}run: \|\n((?: {10}.*\n|\n)+)/m)?.[1].replace(/^ {10}/gm, "");
  const script = block ?? step.match(/^ {8}run: (.+)/m)?.[1];
  assert.ok(script, "the step has a script");
  const filled = script.replace(/\$\{\{ (.+?) \}\}/g, (whole, name) => values[name] ?? whole);
  assert.doesNotMatch(filled, /\$\{\{/);
  return filled;
}

const release = jobsOf(read(".github/workflows/release.yml"));
const last = release.get(LAST);
const lastSteps = stepsOf(last ?? "");
const workflows = readdirSync(path.join(root, ".github/workflows"));

test("the workflow is read correctly", () => {
  assert.deepEqual([...release.keys()], ["release-gate", "build", "upload", LAST]);
  assert.ok(stepsOf(release.get("upload")).has("Upload to release"));
  assert.equal(lastSteps.size, 10);
});

test("one step of one job reads the signing key, in the protected environment", () => {
  for (const file of workflows) {
    const mentions =
      read(`.github/workflows/${file}`).match(/secrets\.UPDATER_SIGNING_KEY\b/g) ?? [];
    assert.equal(mentions.length, file === "release.yml" ? 1 : 0, file);
    // The two repository secrets of an earlier key are never used again.
    assert.doesNotMatch(read(`.github/workflows/${file}`), /secrets\.TAURI_/, file);
  }
  assert.match(lastSteps.get("Sign the update files"), /secrets\.UPDATER_SIGNING_KEY\b/);
  assert.match(last, /^ {4}environment: updater-signing$/m);
  // The step with the key has no access to the release, and the other way round.
  assert.doesNotMatch(lastSteps.get("Sign the update files"), /github\.token/);
});

test("the last job waits for every build and the upload, and is skipped until the owner switches it on", () => {
  assert.match(last, /^ {4}needs: \[release-gate, build, upload\]$/m);
  const condition = last.match(/^ {4}if: (.+)$/m)[1];
  assert.equal(condition, `${SWITCH} && needs.release-gate.outputs.update_manifest == 'true'`);
  const decide = stepsOf(release.get("release-gate")).get(
    "Decide whether this release gets update files"
  );
  assert.match(decide, new RegExp(`^ {8}if: ${SWITCH}$`, "m"));
});

test("the draft gets what was built, also when one platform failed", () => {
  const upload = release.get("upload");
  assert.match(upload, /^ {4}needs: \[release-gate, build\]$/m);
  assert.match(
    upload,
    /^ {4}if: \$\{\{ !cancelled\(\) && needs\.release-gate\.result == 'success' \}\}$/m
  );
  const names = [...stepsOf(upload).keys()];
  assert.equal(names.at(-1), "Upload to release");
  // It holds the right to write, so nothing of the packages we use runs in it.
  assert.doesNotMatch(upload, /pnpm|npm |cargo|secrets\./);

  const check = scriptOf(stepsOf(upload).get("At least one platform was built"));
  const cwd = mkdtempSync(path.join(work, "upload-"));
  assert.equal(shell(check, cwd).status, 1, "no artifact at all");
  const files = path.join(cwd, "release-files/release-files-x86_64-unknown-linux-gnu");
  mkdirSync(files, { recursive: true });
  writeFileSync(path.join(files, "SHA256SUMS-x86_64-unknown-linux-gnu.txt"), "");
  assert.equal(shell(check, cwd).status, 1, "a list of nothing");
  writeFileSync(path.join(files, "AMS Access_6.1.0_amd64.deb"), "");
  assert.equal(shell(check, cwd).status, 0);
});

test("the last job uses pinned actions and uploads latest.json at the very end", () => {
  const actions = [...last.matchAll(/uses: (.+)/g)].map((match) => match[1]);
  assert.ok(actions.length >= 4);
  for (const action of actions) assert.match(action, /^actions\/[\w-]+@[0-9a-f]{40} # v/);
  const names = [...lastSteps.keys()];
  assert.equal(names.at(-1), "Upload latest.json to the draft");
  assert.ok(
    names.indexOf("Check that the draft holds what this run built") <
      names.indexOf("Sign the update files")
  );
  assert.doesNotMatch(last, /--clobber/);
});

test("no build needs the key", () => {
  const config = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json"));
  assert.equal(config.bundle.createUpdaterArtifacts, undefined);
  for (const file of workflows) {
    const text = read(`.github/workflows/${file}`).replace(/^\s*#.*\n/gm, "");
    assert.doesNotMatch(text, /createUpdaterArtifacts/, file);
  }
});

test("the signing tool is one exact version, locked with hashes", () => {
  const wanted = JSON.parse(read("scripts/updater-signer/package.json")).dependencies;
  assert.deepEqual(Object.keys(wanted), ["@tauri-apps/cli"]);
  const [, major, minor] = wanted["@tauri-apps/cli"].match(/^(\d+)\.(\d+)\.\d+$/).map(Number);
  assert.ok(major === 2 && minor >= 12, "2.12.0 is the first that signs the version");
  const { packages } = JSON.parse(read("scripts/updater-signer/package-lock.json"));
  for (const [name, entry] of Object.entries(packages)) {
    if (name === "") continue;
    assert.match(entry.integrity, /^sha512-/, name);
    assert.ok(entry.resolved.startsWith("https://registry.npmjs.org/@tauri-apps/"), name);
    assert.equal(entry.version, wanted["@tauri-apps/cli"], name);
  }
});

/** Runs a step the way GitHub does. */
const shell = (script, cwd, env) =>
  spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", script], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

// What Tauri leaves behind for each target, by its name on disk.
const BUILT = {
  "x86_64-pc-windows-msvc": [
    "nsis/AMS Access_6.1.0_x64-setup.exe",
    "msi/AMS Access_6.1.0_x64_en-US.msi",
  ],
  "aarch64-apple-darwin": [
    "dmg/AMS Access_6.1.0_aarch64.dmg",
    "macos/AMS.Access_6.1.0_aarch64.app.tar.gz",
  ],
  "x86_64-apple-darwin": [
    "dmg/AMS Access_6.1.0_x64.dmg",
    "macos/AMS.Access_6.1.0_x86_64.app.tar.gz",
  ],
  "x86_64-unknown-linux-gnu": [
    "appimage/AMS Access_6.1.0_amd64.AppImage",
    "deb/AMS Access_6.1.0_amd64.deb",
    "rpm/AMS Access-6.1.0-1.x86_64.rpm",
  ],
};

/** The build job from "Collect artifact paths" on. Returns the names it would upload and list. */
function collect(target, files) {
  const cwd = mkdtempSync(path.join(work, "build-"));
  for (const file of files) {
    const place = path.join(cwd, "target", target, "release/bundle", file);
    mkdirSync(path.dirname(place), { recursive: true });
    writeFileSync(place, file);
  }
  const steps = stepsOf(release.get("build"));
  const environment = path.join(cwd, "environment");
  const step = (name, env) => {
    writeFileSync(environment, "");
    const script = scriptOf(steps.get(name), { "matrix.target": target });
    const result = shell(script, cwd, { GITHUB_ENV: environment, ...env });
    assert.equal(result.status, 0, result.stderr);
    return readFileSync(environment, "utf8").match(/RELEASE_FILES<<EOF\n([\s\S]*)\nEOF/)[1];
  };
  const collected = step("Collect artifact paths");
  const uploaded = step("Checksums", { RELEASE_FILES: collected });
  const sums = readFileSync(path.join(cwd, `SHA256SUMS-${target}.txt`), "utf8");
  return {
    uploaded: uploaded
      .split("\n")
      .filter(Boolean)
      .map((file) => path.basename(file)),
    listed: sums
      .trim()
      .split("\n")
      .map((line) => line.slice(66)),
  };
}

test("the builds upload and list every file under the name that latest.json uses", () => {
  for (const [target, files] of Object.entries(BUILT)) {
    const { uploaded, listed } = collect(target, files);
    assert.deepEqual(
      uploaded.sort(),
      [...files.map((file) => path.basename(file)), `SHA256SUMS-${target}.txt`].sort()
    );
    for (const update of UPDATES.filter((entry) => entry.target === target)) {
      assert.ok(listed.includes(update.name("6.1.0")), update.name("6.1.0"));
    }
  }
});

test("without the Mac archive the build uploads what it always did", () => {
  const { uploaded, listed } = collect("aarch64-apple-darwin", [
    "dmg/AMS Access_6.1.0_aarch64.dmg",
  ]);
  assert.deepEqual(uploaded, [
    "AMS Access_6.1.0_aarch64.dmg",
    "SHA256SUMS-aarch64-apple-darwin.txt",
  ]);
  assert.deepEqual(listed, ["AMS.Access_6.1.0_aarch64.dmg"]);
});

const signer = path.join(root, "scripts/updater-signer/node_modules");
const skip =
  existsSync(signer) || process.env.REQUIRE_UPDATER_SIGNER
    ? false
    : "run `npm ci --ignore-scripts --prefix scripts/updater-signer` first";

/** The last job as written, against a pretend draft. `gh` is a stand-in; the signing is real. */
function lastJob(change = () => {}) {
  const cwd = mkdtempSync(path.join(work, "last-"));
  const environment = { ...process.env };
  for (const name of Object.keys(environment))
    if (name.startsWith("TAURI_")) delete environment[name];
  const keyFile = path.join(cwd, "throwaway.key");
  const made = spawnSync(
    path.join(signer, ".bin/tauri"),
    ["signer", "generate", "--ci", "-p", "test", "-w", keyFile],
    { env: environment }
  );
  assert.equal(made.status, 0);

  mkdirSync(path.join(cwd, "scripts/updater-signer"), { recursive: true });
  for (const name of readdirSync(path.join(root, "scripts"))) {
    if (/^(minisign|updater-.*)\.mjs$|^package-requirements\.json$/.test(name)) {
      cpSync(path.join(root, "scripts", name), path.join(cwd, "scripts", name));
    }
  }
  symlinkSync(signer, path.join(cwd, "scripts/updater-signer/node_modules"));
  const config = JSON.parse(read("apps/desktop/src-tauri/tauri.conf.json"));
  config.plugins = { updater: { pubkey: readFileSync(`${keyFile}.pub`, "utf8") } };
  mkdirSync(path.join(cwd, "apps/desktop/src-tauri"), { recursive: true });
  writeFileSync(path.join(cwd, "apps/desktop/src-tauri/tauri.conf.json"), JSON.stringify(config));

  const built = draftRelease(path.join(cwd, "draft"), "6.1.0", throwawayKey());
  for (const update of UPDATES) built.remove(`${update.name("6.1.0")}.sig`);
  cpSync(built.sumsDir, path.join(cwd, "release-sums"), { recursive: true });
  const state = { draft: true, key: readFileSync(keyFile, "utf8") };
  change(built, state);

  const bin = path.join(cwd, "bin");
  mkdirSync(bin);
  const releases = [[{ tag_name: "v6.1.0", draft: state.draft, assets: [] }]];
  writeFileSync(path.join(cwd, "releases.json"), JSON.stringify(releases));
  writeFileSync(
    path.join(bin, "gh"),
    `#!/bin/sh
case "$1 $2" in
  "api --paginate") cat '${cwd}/releases.json' ;;
  "release download") cp -r '${built.dir}' "$5" ;;
  "release upload") cp "$4" '${cwd}/uploaded.json' ;;
  *) exit 9 ;;
esac
`
  );
  chmodSync(path.join(bin, "gh"), 0o755);

  const env = {
    ...environment,
    PATH: `${bin}:${process.env.PATH}`,
    GITHUB_REPOSITORY: "owner/name",
    RELEASE_TAG: "v6.1.0",
    SCRIPTS: "scripts",
  };
  let failed = null;
  let output = "";
  for (const [name, step] of lastSteps) {
    if (!/^ {8}run:/m.test(step) || name === "Install the signing tool") continue;
    const secrets = step.includes("secrets.UPDATER_SIGNING_KEY")
      ? { TAURI_SIGNING_PRIVATE_KEY: state.key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "test" }
      : {};
    const result = shell(scriptOf(step), cwd, { ...env, ...secrets });
    output += result.stdout + result.stderr;
    if (result.status !== 0) {
      failed = name;
      break;
    }
  }
  const uploaded = path.join(cwd, "uploaded.json");
  return {
    failed,
    output,
    uploaded: existsSync(uploaded) ? JSON.parse(readFileSync(uploaded, "utf8")) : null,
    secret: readFileSync(keyFile, "utf8"),
  };
}

test("the last job signs a draft and uploads its latest.json", { skip }, () => {
  const { failed, uploaded, output, secret } = lastJob();
  assert.equal(failed, null, output);
  assert.equal(uploaded.version, "6.1.0");
  assert.deepEqual(
    Object.keys(uploaded.platforms),
    UPDATES.map((update) => update.key)
  );
  assert.ok(!output.includes(secret.trim()), "the key never appears in the log");
});

test("the last job uploads nothing when anything is wrong", { skip }, () => {
  const nsis = UPDATES[0].name("6.1.0");
  const cases = [
    ["Check that the draft holds what this run built", (built) => built.remove(nsis)],
    ["Check that the draft holds what this run built", (built) => built.put(nsis, "changed")],
    [
      "Check that the draft holds what this run built",
      (built) => {
        built.put(nsis, "changed");
        built.list();
      },
    ],
    ["Download the draft", (_, state) => (state.draft = false)],
    ["Sign the update files", (_, state) => (state.key = "")],
    ["Sign the update files", (_, state) => (state.key = "not a key")],
  ];
  for (const [step, change] of cases) {
    const { failed, uploaded } = lastJob(change);
    assert.equal(failed, step);
    assert.equal(uploaded, null);
  }
});

/** The Linux package check as written, with each `linuxdeploy` file a stand-in that unpacks its own name. */
function checkLinuxPackages(...linuxdeploy) {
  const cwd = mkdtempSync(path.join(work, "linux-"));
  const put = (file, text) => {
    mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    writeFileSync(path.join(cwd, file), text, { mode: 0o755 });
  };
  for (const file of BUILT["x86_64-unknown-linux-gnu"]) put(`${BUNDLE}/${file}`, "");
  for (const file of linuxdeploy) {
    const unpack = `mkdir -p squashfs-root/usr/bin && echo '${file}' > squashfs-root/usr/bin/patchelf`;
    put(file, `#!/bin/sh\n[ "$1" = --appimage-extract ] && ${unpack}\n`);
  }
  put(
    "scripts/validate-linux-artifact.py",
    "import sys\nif '--appimage-patchelf' in sys.argv: print(open(sys.argv[-1]).read().strip())\n"
  );
  const step = stepsOf(release.get("build")).get("Validate Linux package payloads");
  const script = scriptOf(step, { "matrix.target": "x86_64-unknown-linux-gnu" });
  const result = shell(script, cwd, { HOME: cwd, XDG_CACHE_HOME: "" });
  const evidence = path.join(cwd, "artifact-validation/appimage.json");
  return {
    ...result,
    used: result.status === 0 ? readFileSync(evidence, "utf8").trim() : null,
  };
}
const BUNDLE = "target/x86_64-unknown-linux-gnu/release/bundle";

// A rebuild runs this file on an older tag, and that tag brings its own Tauri.
test("the AppImage check finds the linuxdeploy of this Tauri and of the tags before 6.1", () => {
  const now = `${BUNDLE}/appimage/tools/linuxdeploy-07333c6-x86_64.AppImage`;
  const before = ".cache/tauri/linuxdeploy-x86_64.AppImage";
  assert.equal(checkLinuxPackages(now).used, now);
  assert.equal(checkLinuxPackages(before).used, before);
  assert.equal(checkLinuxPackages(before, now).used, now, "the one that built this AppImage");
  const other = now.replace("07333c6", "1111111");
  for (const wrong of [[], [now, other]]) {
    const { status, stdout } = checkLinuxPackages(...wrong);
    assert.equal(status, 1);
    assert.match(stdout, /Expected the linuxdeploy that built the AppImage/);
  }
});
