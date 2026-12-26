/**
 * The files of a release run are the files of its draft.
 *
 *   DRAFT_DIGESTS='[{"name": "...", "digest": "sha256:..."}]' \
 *     node scripts/system-tests/draft/files.mjs <artifacts of the run> <out> <target>...
 *
 * Reads what the release run handed over, compares each file with the run's
 * SHA256SUMS and with the digest that GitHub shows for the draft, and copies it to
 * <out> under its name in the draft. A file that does not match is copied too: the
 * tests after this one say what it does, and this one says that it is the wrong one.
 */
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { workspaceVersion } from "../lib/version.mjs";

const FILES = {
  "x86_64-pc-windows-msvc": ["x64-setup.exe", "x64_en-US.msi"],
  "aarch64-apple-darwin": ["aarch64.dmg"],
  "x86_64-apple-darwin": ["x64.dmg"],
};

/** `name in the draft -> file`. GitHub replaces the spaces of a name. */
export function filesIn(folder) {
  const found = new Map();
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name.replaceAll(" ", ".");
    expect(!found.has(name), `${name} is there twice`);
    found.set(name, path.join(entry.parentPath, entry.name));
  }
  return found;
}

/** `name -> sha256` of the lines of a SHA256SUMS file. */
export const readSums = (text) =>
  new Map(
    [...text.matchAll(/^([0-9a-f]{64}) [ *](.+?)\r?$/gm)].map(([, sum, name]) => [name, sum])
  );

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

async function main([folder, out, ...targets]) {
  const version = workspaceVersion();
  const wanted = targets.map((target) => ({
    sums: `SHA256SUMS-${target}.txt`,
    names: FILES[target].map((ending) => `AMS.Access_${version}_${ending}`),
  }));
  const plan = {};
  for (const { sums, names } of wanted) {
    plan[`draft.${sums}`] = "the list of checksums is the one in the draft";
    for (const name of names) {
      plan[`listed.${name}`] = "the file has the checksum in that list";
      plan[`draft.${name}`] = "the file is the one in the draft, by GitHub's own digest";
    }
  }
  await runSuite({
    suite: "draft-files",
    plan,
    timeoutMs: 5 * 60_000,
    async body({ checks }) {
      const files = filesIn(folder);
      const draft = new Map(
        JSON.parse(process.env.DRAFT_DIGESTS || "[]").map(({ name, digest }) => [name, digest])
      );
      const fileOf = (name) => {
        expect(files.has(name), `the release run handed over no ${name}`);
        return files.get(name);
      };
      const isInDraft = (name) =>
        checks.run(`draft.${name}`, () => {
          const sum = sha256(fileOf(name));
          expect(draft.get(name) === `sha256:${sum}`, `${sum}, the draft has ${draft.get(name)}`);
          return sum;
        });
      mkdirSync(out, { recursive: true });
      for (const { sums, names } of wanted) {
        await isInDraft(sums);
        for (const name of names) {
          await checks.run(`listed.${name}`, () => {
            const listed = readSums(readFileSync(fileOf(sums), "utf8")).get(name);
            const sum = sha256(fileOf(name));
            expect(listed === sum, `${sum}, the list says ${listed}`);
            return sum;
          });
          await isInDraft(name);
          if (files.has(name)) copyFileSync(files.get(name), path.join(out, name));
        }
      }
    },
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  await main(process.argv.slice(2));
