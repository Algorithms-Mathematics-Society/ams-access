// Pretend releases and throwaway signing keys for the tests of the update files.

import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { UPDATES } from "./updater-manifest.mjs";

export const base64 = (text) => Buffer.from(text).toString("base64");

/** A key pair in minisign's format, and what `tauri signer sign` does with it. */
export function throwawayKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const id = randomBytes(8);
  const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  const line = Buffer.concat([Buffer.from("Ed"), id, raw]).toString("base64");
  return {
    pubkey: base64(`untrusted comment: minisign public key: TEST\n${line}\n`),
    sign(data, { version, comment, algorithm = "ED" } = {}) {
      const digest = createHash("blake2b512").update(data).digest();
      const signature = sign(null, algorithm === "ED" ? digest : data, privateKey);
      const text =
        comment ?? `timestamp:1\tfile:test${version === undefined ? "" : `\tversion:${version}`}`;
      const over = sign(null, Buffer.concat([signature, Buffer.from(text)]), privateKey);
      const first = Buffer.concat([Buffer.from(algorithm), id, signature]).toString("base64");
      return base64(
        `untrusted comment: test\n${first}\ntrusted comment: ${text}\n${over.toString("base64")}\n`
      );
    },
  };
}

const OTHER_FILES = {
  "x86_64-pc-windows-msvc": (version) => [`AMS.Access_${version}_x64-offline-setup.exe`],
  "aarch64-apple-darwin": (version) => [`AMS.Access_${version}_aarch64.dmg`],
  "x86_64-apple-darwin": (version) => [`AMS.Access_${version}_x64.dmg`],
  "x86_64-unknown-linux-gnu": (version) => [
    `AMS.Access_${version}_amd64.deb`,
    `AMS.Access-${version}-1.x86_64.rpm`,
  ],
};

/** A folder in `base` that looks like a finished draft, and the checksum lists of its build. */
export function draftRelease(base, version, signer) {
  const dir = path.join(base, "files");
  const sumsDir = path.join(base, "sums");
  mkdirSync(dir, { recursive: true });
  mkdirSync(sumsDir);
  const built = {
    dir,
    sumsDir,
    version,
    tag: `v${version}`,
    put: (name, data) => writeFileSync(path.join(dir, name), data),
    read: (name) => readFileSync(path.join(dir, name)),
    remove: (name) => rmSync(path.join(dir, name)),
    /** Writes the lists again, as the build of the present files would have. */
    list() {
      for (const [target, others] of Object.entries(OTHER_FILES)) {
        const names = [
          ...UPDATES.filter((update) => update.target === target).map((u) => u.name(version)),
          ...others(version),
        ];
        const text = names
          .filter((name) => existsSync(path.join(dir, name)))
          .map(
            (name) => `${createHash("sha256").update(built.read(name)).digest("hex")}  ${name}\n`
          )
          .join("");
        for (const place of [dir, sumsDir]) {
          writeFileSync(path.join(place, `SHA256SUMS-${target}.txt`), text);
        }
      }
    },
    sign: (name, options) =>
      built.put(`${name}.sig`, signer.sign(built.read(name), { version, ...options })),
  };
  for (const others of Object.values(OTHER_FILES)) {
    for (const name of others(version)) built.put(name, `${name} content`);
  }
  for (const update of UPDATES) {
    built.put(update.name(version), `${update.key} ${version} content`);
    built.sign(update.name(version));
  }
  built.list();
  return built;
}
