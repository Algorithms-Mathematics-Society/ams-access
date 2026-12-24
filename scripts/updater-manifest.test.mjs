import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { base64, draftRelease, throwawayKey } from "./updater-fixtures.mjs";
import { parsePublicKey, signedVersion } from "./minisign.mjs";
import { buildManifest, checkVersion, storedName, UPDATES } from "./updater-manifest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const work = mkdtempSync(path.join(tmpdir(), "ams-updater-"));
after(() => rmSync(work, { recursive: true, force: true }));

// Keys live in this process only and are gone when the test ends.
const key = throwawayKey();
const otherKey = throwawayKey();
const digestOf = (data) => createHash("blake2b512").update(data).digest();

let count = 0;
const release = (version = "6.1.0") => draftRelease(path.join(work, String(count++)), version, key);

const requirements = readJson(path.join(here, "package-requirements.json"));
const configWith = (pubkey) => ({
  ...readJson(path.join(root, "apps/desktop/src-tauri/tauri.conf.json")),
  plugins: { updater: { pubkey } },
});
const build = (built, tauriConfig = configWith(key.pubkey)) =>
  buildManifest({ ...built, tauriConfig, requirements });
const nsis = UPDATES[0].name("6.1.0");
const appImage = UPDATES.at(-1).name("6.1.0");

test("the manifest has exactly the agreed shape", async () => {
  const built = release();
  const manifest = await build(built);
  const base =
    "https://github.com/Algorithms-Mathematics-Society/ams-access/releases/download/v6.1.0";
  const names = {
    "windows-x86_64-nsis": "AMS.Access_6.1.0_x64-setup.exe",
    "windows-x86_64-msi": "AMS.Access_6.1.0_x64_en-US.msi",
    "darwin-aarch64-app": "AMS.Access_6.1.0_aarch64.app.tar.gz",
    "darwin-x86_64-app": "AMS.Access_6.1.0_x86_64.app.tar.gz",
    "linux-x86_64-appimage": "AMS.Access_6.1.0_amd64.AppImage",
  };
  const minimum = {
    windows: { kind: "windows", version: "10.0.17763" },
    darwin: { kind: "macos", version: "12.0" },
    linux: { kind: "glibc", version: "2.35" },
  };
  assert.deepEqual(manifest, {
    version: "6.1.0",
    platforms: Object.fromEntries(
      Object.entries(names).map(([platform, name]) => [
        platform,
        {
          url: `${base}/${name}`,
          signature: built.read(`${name}.sig`).toString(),
          size: built.read(name).length,
          sha256: createHash("sha256").update(built.read(name)).digest("hex"),
          minimum_system: minimum[platform.split("-")[0]],
        },
      ])
    ),
  });
});

test("names with blanks are read as GitHub stores them", async () => {
  assert.equal(storedName("AMS Access_6.1.0_x64-setup.exe"), nsis);
  const built = release();
  for (const name of [nsis, `${nsis}.sig`]) {
    renameSync(path.join(built.dir, name), path.join(built.dir, name.replace("AMS.", "AMS ")));
  }
  const manifest = await build(built);
  assert.match(
    manifest.platforms["windows-x86_64-nsis"].url,
    /\/AMS\.Access_6\.1\.0_x64-setup\.exe$/
  );
});

test("the Windows minimum is the one the Store package declares", () => {
  const store = readFileSync(path.join(root, "apps/desktop/msix/AppxManifest.xml"), "utf8");
  assert.match(store, new RegExp(`MinVersion="${requirements.windows_minimum}\\.0"`));
});

// Each case changes one thing in a good release. All of them must be refused.
const REFUSED = {
  "an update file is missing": [(r) => r.remove(appImage), /linux-x86_64-appimage.*is missing/],
  "a file outside the update list is missing": [
    (r) => r.remove("AMS.Access_6.1.0_amd64.deb"),
    /amd64\.deb is missing from the release/,
  ],
  "one Mac processor is missing": [
    (r) => {
      r.remove("AMS.Access_6.1.0_x86_64.app.tar.gz");
      r.list();
    },
    /darwin-x86_64-app.*is missing/,
  ],
  "the same name twice, with a blank and with a dot": [
    (r) => r.put(nsis.replace("AMS.", "AMS "), "other"),
    /is there twice/,
  ],
  "a second installer of the same kind": [
    (r) => r.put("AMS.Access_6.0.1_x64-setup.exe", "older"),
    /windows-x86_64-nsis: more than one file/,
  ],
  "a file with another version in its name": [
    (r) => {
      renameSync(path.join(r.dir, nsis), path.join(r.dir, "AMS.Access_6.0.1_x64-setup.exe"));
    },
    /found AMS\.Access_6\.0\.1_x64-setup\.exe, expected AMS\.Access_6\.1\.0/,
  ],
  "a file that changed after the build": [
    (r) => r.put(nsis, "changed"),
    /does not match its checksum/,
  ],
  "a changed file with a matching list on the release": [
    (r) => {
      const sums = readFileSync(path.join(r.sumsDir, "SHA256SUMS-x86_64-pc-windows-msvc.txt"));
      r.put(nsis, "changed");
      r.sign(nsis);
      r.list();
      writeFileSync(path.join(r.sumsDir, "SHA256SUMS-x86_64-pc-windows-msvc.txt"), sums);
    },
    /differs from the one the build made/,
  ],
  "a checksum list is missing": [
    (r) => rmSync(path.join(r.sumsDir, "SHA256SUMS-aarch64-apple-darwin.txt")),
    /SHA256SUMS-aarch64-apple-darwin\.txt is missing/,
  ],
  "a file that no list names": [
    (r) => r.put("notes.pdf", "x"),
    /notes\.pdf was not made by this build/,
  ],
  "a list without one of the update files": [
    (r) => {
      for (const place of [r.dir, r.sumsDir]) {
        const file = path.join(place, "SHA256SUMS-x86_64-unknown-linux-gnu.txt");
        const lines = readFileSync(file, "utf8").split("\n");
        writeFileSync(file, lines.filter((line) => !line.endsWith("AppImage")).join("\n"));
      }
    },
    /AppImage is not listed/,
  ],
  "a list that is not a list": [
    (r) => {
      for (const place of [r.dir, r.sumsDir]) {
        writeFileSync(path.join(place, "SHA256SUMS-x86_64-pc-windows-msvc.txt"), "not a sum\n");
      }
    },
    /has a line that is not a checksum/,
  ],
  "a latest.json that is already there": [
    (r) => r.put("latest.json", "{}"),
    /already has a latest/,
  ],
  "no signature": [(r) => r.remove(`${nsis}.sig`), /has no signature/],
  "a signature without a version": [
    (r) => r.sign(nsis, { version: undefined }),
    /does not carry one version/,
  ],
  "a signature with two versions": [
    (r) => r.sign(nsis, { comment: "timestamp:1\tversion:6.1.0\tversion:6.0.1" }),
    /does not carry one version/,
  ],
  "a signature for another version": [
    (r) => r.sign(nsis, { version: "6.0.1" }),
    /signed for version "6\.0\.1", expected 6\.1\.0/,
  ],
  "a signature by another key": [
    (r) => r.put(`${nsis}.sig`, otherKey.sign(r.read(nsis), { version: "6.1.0" })),
    /made with a different key/,
  ],
  "the signature of another file": [
    (r) => r.put(`${nsis}.sig`, r.read(`${appImage}.sig`)),
    /does not fit the file/,
  ],
  "a version edited into a signature": [
    (r) => {
      const old = key.sign(r.read(nsis), { version: "6.0.1" });
      r.put(`${nsis}.sig`, base64(Buffer.from(old, "base64").toString().replace("6.0.1", "6.1.0")));
    },
    /signed comment was changed/,
  ],
  "the older signature form": [
    (r) => r.sign(nsis, { algorithm: "Ed" }),
    /not a minisign signature/,
  ],
  "a signature that is not one": [(r) => r.put(`${nsis}.sig`, "hello"), /not base64/],
};

for (const [name, [change, message]] of Object.entries(REFUSED)) {
  test(`refused: ${name}`, async () => {
    const built = release();
    change(built);
    await assert.rejects(build(built), message);
  });
}

test("refused: an old signed file offered under a new version number", async () => {
  const old = release("6.0.1");
  const built = release("6.1.0");
  const oldFile = UPDATES[0].name("6.0.1");
  // A complete swap: old program, its genuine signature, and fitting lists.
  built.put(nsis, old.read(oldFile));
  built.put(`${nsis}.sig`, old.read(`${oldFile}.sig`));
  built.list();
  await assert.rejects(build(built), /was signed for version "6\.0\.1", expected 6\.1\.0/);
});

test("a version must be plain and must fit the tag", () => {
  checkVersion("6.1.0", "v6.1.0");
  for (const version of [
    "6.1",
    "v6.1.0",
    "6.1.0-rc.1",
    "06.1.0",
    "6.1.0/..",
    "6.1.0\n",
    "",
    undefined,
  ]) {
    assert.throws(() => checkVersion(version, `v${version}`), /is not a version/);
  }
  assert.throws(() => checkVersion("6.1.0", "v6.1.1"), /expected v6\.1\.0/);
});

test("an app without a public key gets no manifest", async () => {
  const built = release();
  await assert.rejects(build(built, configWith(undefined)), /cannot update itself/);
  await assert.rejects(build(built, configWith("hello")), /public key/);
});

test("the one release that changes the key is signed with the old one", async () => {
  const built = release();
  const tauriConfig = configWith(otherKey.pubkey);
  await assert.rejects(build(built, tauriConfig), /different key/);
  const changing = { ...requirements, previous_updater_pubkey: key.pubkey };
  const manifest = await buildManifest({ ...built, tauriConfig, requirements: changing });
  assert.equal(manifest.version, "6.1.0");
  for (const broken of ["", "hello", null]) {
    const wrong = { ...requirements, previous_updater_pubkey: broken };
    await assert.rejects(buildManifest({ ...built, tauriConfig, requirements: wrong }));
  }
  assert.equal(requirements.previous_updater_pubkey, undefined, "only during a change of key");
});

// The command line, as release.yml calls it.

const script = path.join(here, "updater-manifest.mjs");
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

function argumentsFor(built, pubkey = key.pubkey) {
  const config = path.join(built.dir, "..", "tauri.conf.json");
  writeFileSync(config, JSON.stringify(configWith(pubkey)));
  return [
    ...[
      "--version",
      built.version,
      "--tag",
      built.tag,
      "--dir",
      built.dir,
      "--sums",
      built.sumsDir,
    ],
    ...["--config", config, "--requirements", path.join(here, "package-requirements.json")],
  ];
}

test("the command writes one file, and nothing at all when it refuses", () => {
  const built = release();
  const out = path.join(built.dir, "..", "out");
  mkdirSync(out);
  const args = [...argumentsFor(built), "--out", path.join(out, "latest.json")];

  built.put(`${appImage}.sig`, otherKey.sign(built.read(appImage), { version: "6.1.0" }));
  const refused = run("write", ...args);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /different key/);
  assert.deepEqual(readdirSync(out), []);

  built.sign(appImage);
  assert.equal(run("write", ...args).status, 0);
  assert.deepEqual(readdirSync(out), ["latest.json"]);
  assert.deepEqual(
    Object.keys(readJson(path.join(out, "latest.json")).platforms),
    UPDATES.map((update) => update.key)
  );
});

test("the check before signing needs no signatures and no key", () => {
  const built = release();
  for (const update of UPDATES) built.remove(`${update.name("6.1.0")}.sig`);
  const good = run("check", ...argumentsFor(built));
  assert.equal(good.status, 0, good.stderr);
  built.put(nsis, "changed");
  assert.equal(run("check", ...argumentsFor(built)).status, 1);
  assert.deepEqual(
    run("names", "--version", "6.1.0").stdout.trim().split("\n"),
    UPDATES.map((update) => update.name("6.1.0"))
  );
});

// The real signing tool, the one that release.yml installs. CI installs it and
// sets REQUIRE_UPDATER_SIGNER, so there these tests cannot skip themselves.

const tauri = path.join(here, "updater-signer/node_modules/.bin/tauri");
const skip =
  existsSync(tauri) || process.env.REQUIRE_UPDATER_SIGNER
    ? false
    : "run `npm ci --ignore-scripts --prefix scripts/updater-signer` first";

test("files signed by the real tool, and an old one offered as new", { skip }, async () => {
  const environment = { ...process.env };
  for (const name of Object.keys(environment))
    if (name.startsWith("TAURI_")) delete environment[name];
  const keyFile = path.join(work, "throwaway.key");
  execFileSync(tauri, ["signer", "generate", "--ci", "-p", "test", "-w", keyFile], {
    env: environment,
    stdio: "ignore",
  });
  const pubkey = readFileSync(`${keyFile}.pub`, "utf8");
  const signWith = (built, ...extra) => {
    for (const update of UPDATES) {
      built.remove(`${update.name(built.version)}.sig`);
      execFileSync(
        tauri,
        ["signer", "sign", ...extra, path.join(built.dir, update.name(built.version))],
        {
          env: {
            ...environment,
            TAURI_SIGNING_PRIVATE_KEY: readFileSync(keyFile, "utf8"),
            TAURI_SIGNING_PRIVATE_KEY_PASSWORD: "test",
          },
          stdio: "ignore",
        }
      );
    }
  };

  const built = release("6.1.0");
  signWith(built, "--app-version", "6.1.0");
  const manifest = await build(built, configWith(pubkey));
  assert.equal(manifest.version, "6.1.0");
  assert.equal(
    signedVersion(
      digestOf(built.read(nsis)),
      manifest.platforms["windows-x86_64-nsis"].signature,
      parsePublicKey(pubkey)
    ),
    "6.1.0"
  );

  // The same genuine files, renamed to look like the next version.
  const next = release("6.2.0");
  for (const update of UPDATES) {
    for (const ending of ["", ".sig"]) {
      cpSync(
        path.join(built.dir, update.name("6.1.0") + ending),
        path.join(next.dir, update.name("6.2.0") + ending)
      );
    }
  }
  next.list();
  await assert.rejects(
    build(next, configWith(pubkey)),
    /signed for version "6\.1\.0", expected 6\.2\.0/
  );

  // What an older tool writes, or this one without --app-version.
  signWith(built);
  await assert.rejects(build(built, configWith(pubkey)), /does not carry one version/);
});
