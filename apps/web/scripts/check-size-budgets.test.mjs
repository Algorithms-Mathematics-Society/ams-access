import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/** Runs the check on a small export: one page, one style sheet, one script it names and one it loads later. */
function check(limits) {
  const root = mkdtempSync(join(tmpdir(), "ams-size-"));
  try {
    const files = join(root, "out/_next/static");
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, "a.css"), "x".repeat(3 * 1024));
    writeFileSync(join(files, "named.js"), "x".repeat(2 * 1024));
    writeFileSync(join(files, "later.js"), "x".repeat(4 * 1024));
    writeFileSync(
      join(root, "out/index.html"),
      '<link rel="stylesheet" href="/_next/static/a.css"/><script src="/_next/static/named.js"></script>'
    );
    const script = fileURLToPath(new URL("check-size-budgets.mjs", import.meta.url));
    const env = { ...process.env, AMS_WEB_ROOT: root, ...limits };
    return spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a small export passes, and says what each screen loads", () => {
  const { status, stdout } = check({});
  assert.equal(status, 0, stdout);
  assert.match(stdout, /^OK screen CSS \/: /m);
  assert.match(stdout, /^OK all JS in _next\/static: 0\.01 MB/m);
});

test("too much CSS on a screen fails", () => {
  const { status, stdout } = check({ AMS_BUDGET_ROUTE_CSS_KB: "2" });
  assert.equal(status, 1);
  assert.match(stdout, /^FAIL screen CSS \/: /m);
  assert.match(stdout, /^OK screen JS \/: /m);
});

test("a script that no page names counts too", () => {
  const { status, stdout } = check({ AMS_BUDGET_ALL_JS_KB: "5" });
  assert.equal(status, 1);
  assert.match(stdout, /^FAIL all JS in _next\/static: /m);
});
