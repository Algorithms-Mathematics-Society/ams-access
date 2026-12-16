import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// House rule: the long dash (U+2014) never appears in what we write, in text
// shown to users or in comments. This walks every tracked source file and
// names the file and line of any literal occurrence. Escapes such as the
// ones in regexes that split headings are not literals, so they pass.
const LONG_DASH = String.fromCodePoint(0x2014);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ROOTS = ["apps/web/src", "packages", "apps/desktop/src-tauri/src"];
const TEXT = /\.(ts|tsx|js|jsx|mjs|cjs|rs|css|json|toml|md|yml|yaml|sh|ps1|py|html|plist|xml)$/;

// Each entry needs a reason. Keep this list short.
const ALLOWLIST = new Map([
  [
    "apps/web/src/lib/team-lobby.test.mjs",
    "backend error messages the API really sends, used as parser input",
  ],
]);

function trackedFiles() {
  const out = execFileSync("git", ["ls-files", "-z", "--", ...ROOTS], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split("\0")
    .filter((file) => file && TEXT.test(file) && !file.includes("/node_modules/"));
}

/** `file:line: text` for each literal long dash in the given files. */
export function findLongDashes(files, read = (f) => readFileSync(path.join(repoRoot, f), "utf8")) {
  const hits = [];
  for (const file of files) {
    if (ALLOWLIST.has(file)) continue;
    read(file)
      .split("\n")
      .forEach((line, i) => {
        if (line.includes(LONG_DASH)) hits.push(`${file}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
  }
  return hits;
}

test("no literal long dash in tracked source files", () => {
  const files = trackedFiles();
  assert.ok(files.length > 100, "expected to find the tracked source files");
  assert.deepEqual(findLongDashes(files), [], "replace the long dash (see the house copy rule)");
});

test("the scan names the file and line of a long dash", () => {
  const sample = { "a/b.ts": `ok\nbad ${LONG_DASH} line\n` };
  assert.deepEqual(
    findLongDashes(["a/b.ts"], (f) => sample[f]),
    ["a/b.ts:2: bad " + LONG_DASH + " line"]
  );
});

test("every allowlist entry exists and still needs its exception", () => {
  for (const [file, reason] of ALLOWLIST) {
    assert.ok(reason.length > 10, `${file} needs a reason`);
    const text = readFileSync(path.join(repoRoot, file), "utf8");
    assert.ok(
      text.includes(LONG_DASH),
      `${file} no longer has the character: remove it from the allowlist`
    );
  }
});
