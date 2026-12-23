/**
 * Most of these scripts run only on a Windows or Mac machine, and a name that
 * was never imported stops a check there before it has looked at the app. This
 * finds such a name on any system.
 */
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import * as helpers from "./lib/process.mjs";

const here = import.meta.dirname;

/** Helpers of process.mjs that the source calls and neither imports nor defines. */
export function missingImports(source) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, "");
  const imported = [...code.matchAll(/import\s*\{([^}]*)\}\s*from/g)].flatMap(([, names]) =>
    names.split(",").map((name) =>
      name
        .trim()
        .split(/\s+as\s+/)
        .pop()
    )
  );
  return Object.keys(helpers).filter((name) => {
    const called = new RegExp(`(?<![.\\w$])${name}\\(`).test(code);
    // `const run =`, a parameter with a default, or a method called `run(...) {`.
    const defined = new RegExp(
      `(function|const|let)\\s+${name}\\b|\\b${name}\\s*=[^=]|\\b${name}\\([^()]*\\)\\s*\\{`
    ).test(code);
    return called && !defined && !imported.includes(name);
  });
}

test("a helper that is called but not imported is found", () => {
  assert.deepEqual(missingImports('import { run } from "./x.mjs";\nrun(); expect(true);'), [
    "expect",
  ]);
  assert.deepEqual(missingImports('import {\n  expect,\n} from "./x.mjs";\nexpect(true);'), []);
  assert.deepEqual(missingImports("checks.run(); // expect(it)\n/** until(then) */"), []);
});

test("every system test script imports the helpers it calls", () => {
  const files = globSync("**/*.mjs", { cwd: here });
  assert.ok(files.length > 10, `only ${files.length} scripts found`);
  const missing = files
    .filter((file) => file !== path.basename(import.meta.filename))
    .map((file) => [file, missingImports(readFileSync(path.join(here, file), "utf8"))])
    .filter(([, names]) => names.length > 0);
  assert.deepEqual(missing, []);
});
