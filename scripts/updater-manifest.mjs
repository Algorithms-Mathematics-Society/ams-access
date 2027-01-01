// Writes latest.json, the file an installed app reads to find its update.
//
//   node scripts/updater-manifest.mjs names --version 6.1.0
//   node scripts/updater-manifest.mjs check --version 6.1.0 --tag v6.1.0 --dir FILES \
//        --sums SUMS --config tauri.conf.json --requirements package-requirements.json
//   node scripts/updater-manifest.mjs write (the same) --out latest.json
//
// `names` prints the files that must be signed. `check` runs before signing:
// the release must be complete and unchanged since it was built. `write` checks
// all of that again, then every signature, and only then writes the file. Any
// doubt ends in an error and no file.

import { createHash } from "node:crypto";
import {
  createReadStream,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { parsePublicKey, signedVersion } from "./minisign.mjs";

const DOWNLOADS = "https://github.com/Algorithms-Mathematics-Society/ams-access/releases/download";

/**
 * The only files an app may install by itself. Each key names the package kind.
 * A key without a kind ("windows-x86_64") would also be offered to builds that
 * must never replace themselves, so none exists here. deb and rpm are left out
 * because the app does not install them.
 */
export const UPDATES = [
  {
    key: "windows-x86_64-nsis",
    name: (version) => `AMS.Access_${version}_x64-setup.exe`,
    // The offline installer is for people to download. An update does not need it.
    looksLike: /(?<!_x64-offline-setup)\.exe$/i,
    target: "x86_64-pc-windows-msvc",
    system: "windows",
  },
  {
    key: "windows-x86_64-msi",
    name: (version) => `AMS.Access_${version}_x64_en-US.msi`,
    looksLike: /\.msi$/i,
    target: "x86_64-pc-windows-msvc",
    system: "windows",
  },
  {
    key: "darwin-aarch64-app",
    name: (version) => `AMS.Access_${version}_aarch64.app.tar.gz`,
    looksLike: /(aarch64|arm64)\.app\.tar\.gz$/i,
    target: "aarch64-apple-darwin",
    system: "macos",
  },
  {
    key: "darwin-x86_64-app",
    name: (version) => `AMS.Access_${version}_x86_64.app.tar.gz`,
    looksLike: /(x86_64|x64)\.app\.tar\.gz$/i,
    target: "x86_64-apple-darwin",
    system: "macos",
  },
  {
    key: "linux-x86_64-appimage",
    name: (version) => `AMS.Access_${version}_amd64.AppImage`,
    looksLike: /\.AppImage$/i,
    target: "x86_64-unknown-linux-gnu",
    system: "glibc",
  },
];

/** GitHub turns blanks into dots when it stores a release file. */
export const storedName = (name) => name.replaceAll(" ", ".");

const sumsName = (target) => `SHA256SUMS-${target}.txt`;
const TARGETS = [...new Set(UPDATES.map(({ target }) => target))];
const SUMS_NAMES = TARGETS.map(sumsName);

export function checkVersion(version, tag) {
  if (!/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version ?? "")) {
    throw new Error(`${JSON.stringify(version)} is not a version of the form 1.2.3`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`the tag is ${JSON.stringify(tag)}, expected v${version}`);
  }
}

/** One pass over the file: the size and both hashes. */
async function digests(file) {
  const sha256 = createHash("sha256");
  const blake2b = createHash("blake2b512");
  let size = 0;
  for await (const chunk of createReadStream(file)) {
    sha256.update(chunk);
    blake2b.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: sha256.digest("hex"), blake2b: blake2b.digest() };
}

/** The four checksum lists as `asset name -> { digest, target }`. */
function readSums(dir) {
  const listed = new Map();
  for (const target of TARGETS) {
    const name = sumsName(target);
    let text;
    try {
      text = readFileSync(path.join(dir, name), "utf8");
    } catch {
      throw new Error(`${name} is missing`);
    }
    const lines = text.split(/\r?\n/).filter((line) => line !== "");
    if (lines.length === 0) throw new Error(`${name} is empty`);
    for (const line of lines) {
      const match = line.match(/^([0-9a-f]{64}) [ *](\S+)$/);
      if (!match) throw new Error(`${name} has a line that is not a checksum`);
      if (listed.has(match[2])) throw new Error(`${match[2]} is listed twice in the checksums`);
      listed.set(match[2], { digest: match[1], target });
    }
  }
  return listed;
}

/** The files of the release by the name GitHub stores, without two that collide. */
function readFolder(dir) {
  const files = new Map();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) throw new Error(`${entry.name} is not an ordinary file`);
    const stored = storedName(entry.name);
    if (files.has(stored)) throw new Error(`${stored} is there twice`);
    files.set(stored, path.join(dir, entry.name));
  }
  return files;
}

/**
 * The release is complete, every file is the one that was built, and each kind
 * exists once with the right version. Returns what latest.json needs, in order.
 *
 * `sumsDir` holds the lists as the build jobs handed them over. The copies on
 * the release must be the same, so a file and its list cannot be exchanged
 * together between the build and the signing.
 */
export async function checkRelease({ dir, sumsDir, version, tag }) {
  checkVersion(version, tag);
  const files = readFolder(dir);
  if (files.has("latest.json")) throw new Error("the release already has a latest.json");

  const listed = readSums(sumsDir);
  for (const name of SUMS_NAMES) {
    if (!files.has(name)) throw new Error(`${name} is missing from the release`);
    if (!readFileSync(files.get(name)).equals(readFileSync(path.join(sumsDir, name)))) {
      throw new Error(`${name} on the release differs from the one the build made`);
    }
  }

  for (const update of UPDATES) {
    const expected = update.name(version);
    const found = [...files.keys()].filter((name) => update.looksLike.test(name));
    if (found.length === 0) throw new Error(`${update.key}: ${expected} is missing`);
    if (found.length > 1)
      throw new Error(`${update.key}: more than one file (${found.join(", ")})`);
    if (found[0] !== expected) {
      throw new Error(`${update.key}: found ${found[0]}, expected ${expected}`);
    }
    if (listed.get(expected)?.target !== update.target) {
      throw new Error(`${expected} is not listed in ${sumsName(update.target)}`);
    }
  }

  const measured = new Map();
  for (const [name, { digest }] of listed) {
    if (!files.has(name)) throw new Error(`${name} is missing from the release`);
    const actual = await digests(files.get(name));
    if (actual.sha256 !== digest) throw new Error(`${name} does not match its checksum`);
    measured.set(name, actual);
  }
  for (const name of files.keys()) {
    if (listed.has(name) || SUMS_NAMES.includes(name)) continue;
    if (name.endsWith(".sig") && listed.has(name.slice(0, -".sig".length))) continue;
    throw new Error(`${name} was not made by this build`);
  }

  return UPDATES.map((update) => {
    const name = update.name(version);
    return { ...update, file: files.get(name), name, ...measured.get(name) };
  });
}

/** The oldest system each package still runs on. */
export function minimumSystems(tauriConfig, requirements) {
  const minimum = {
    windows: requirements.windows_minimum,
    macos: tauriConfig.bundle?.macOS?.minimumSystemVersion,
    glibc: requirements.appimage_glibc,
  };
  for (const [kind, version] of Object.entries(minimum)) {
    if (typeof version !== "string" || !/^\d+(\.\d+){1,2}$/.test(version)) {
      throw new Error(`no usable minimum version for ${kind}`);
    }
  }
  return minimum;
}

/**
 * The key that the signatures must fit: the one inside this version, because
 * the installed version has the same. Only the one release that brings a new
 * key differs. Installed copies still know the old key, so that release is
 * signed with the old one, named in package-requirements.json for this once.
 */
export function publicKeyFrom(tauriConfig, requirements = {}) {
  const text = tauriConfig.plugins?.updater?.pubkey;
  if (typeof text !== "string" || text.trim() === "") {
    throw new Error("tauri.conf.json has no plugins.updater.pubkey: this app cannot update itself");
  }
  const own = parsePublicKey(text);
  const previous = requirements.previous_updater_pubkey;
  return previous === undefined ? own : parsePublicKey(previous);
}

/** Everything checked, as the object that becomes latest.json. */
export async function buildManifest({ tauriConfig, requirements, ...release }) {
  const publicKey = publicKeyFrom(tauriConfig, requirements);
  const minimum = minimumSystems(tauriConfig, requirements);
  const platforms = {};
  for (const update of await checkRelease(release)) {
    let signature;
    try {
      signature = readFileSync(`${update.file}.sig`, "utf8").trim();
    } catch {
      throw new Error(`${update.name} has no signature`);
    }
    let signedFor;
    try {
      signedFor = signedVersion(update.blake2b, signature, publicKey);
    } catch (error) {
      throw new Error(`${update.name}: ${error.message}`, { cause: error });
    }
    if (signedFor !== release.version) {
      throw new Error(
        `${update.name} was signed for version ${JSON.stringify(signedFor)}, expected ${release.version}`
      );
    }
    platforms[update.key] = {
      url: `${DOWNLOADS}/${release.tag}/${update.name}`,
      signature,
      size: update.size,
      sha256: update.sha256,
      minimum_system: { kind: update.system, version: minimum[update.system] },
    };
  }
  return { version: release.version, platforms };
}

/** Beside the target first, then renamed: a half written latest.json cannot exist. */
export function writeManifest(manifest, out) {
  const partial = `${out}.partial`;
  try {
    writeFileSync(partial, `${JSON.stringify(manifest, null, 2)}\n`);
    renameSync(partial, out);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
}

async function main() {
  const text = { type: "string" };
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      version: text,
      tag: text,
      dir: text,
      sums: text,
      config: text,
      requirements: text,
      out: text,
    },
  });
  const need = (...names) => {
    for (const name of names) if (!values[name]) throw new Error(`--${name} is required`);
  };
  const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
  const command = positionals[0];

  if (command === "names") {
    checkVersion(values.version, `v${values.version}`);
    for (const update of UPDATES) console.log(update.name(values.version));
    return;
  }
  if (command === "public-key") {
    need("config");
    publicKeyFrom(readJson(values.config));
    console.log("OK the app carries a public key");
    return;
  }
  if (command !== "check" && command !== "write") {
    throw new Error("expected one of: names, public-key, check, write");
  }

  need("version", "tag", "dir", "sums", "config", "requirements");
  const release = {
    dir: values.dir,
    sumsDir: values.sums,
    version: values.version,
    tag: values.tag,
  };
  const tauriConfig = readJson(values.config);
  const requirements = readJson(values.requirements);
  if (command === "check") {
    publicKeyFrom(tauriConfig, requirements);
    minimumSystems(tauriConfig, requirements);
    await checkRelease(release);
    console.log(`OK every file of ${values.tag} is there and is the one that was built`);
    return;
  }
  need("out");
  writeManifest(await buildManifest({ ...release, tauriConfig, requirements }), values.out);
  console.log(`OK wrote ${values.out}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(`Update files refused, nothing written: ${error.message}`);
    process.exit(1);
  });
}
