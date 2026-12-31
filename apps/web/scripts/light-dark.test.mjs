import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../postcss.config.mjs";
import { lightDarkLeft } from "./check-webkit-syntax.mjs";

const web = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const postcss = createRequire(require.resolve("next/package.json"))("postcss");
const step = Object.keys(config.plugins).find((name) => name.includes("light-dark"));

function run(css) {
  assert(step, "the build has no step for light-dark()");
  const out = postcss([require(join(web, step))()]).process(css, { from: undefined }).css;
  assert.doesNotMatch(out, /light-dark\(/);
  return out.replace(/\s+/g, " ").trim();
}

const LIGHT = "--mode-light: initial; --mode-dark: ;";
const DARK = "--mode-light: ; --mode-dark: initial;";

test("the step runs after Tailwind, on every style sheet of the build", () => {
  assert.equal(Object.keys(config.plugins).at(-1), step);
  assert(existsSync(join(web, step ?? "missing")));
});

test("a pair becomes two values of which the colour scheme leaves one", () => {
  assert.equal(
    run("a { color: light-dark(#fff, rgba(0, 0, 0, 0.5)) }"),
    "a { color: var(--mode-light, #fff) var(--mode-dark, rgba(0, 0, 0, 0.5)) }"
  );
  assert.equal(
    run("a { --shadow: 0 1px light-dark(red, blue), 0 2px LIGHT-DARK(var(--a, red), var(--b)) }"),
    "a { --shadow: 0 1px var(--mode-light, red) var(--mode-dark, blue), " +
      "0 2px var(--mode-light, var(--a, red)) var(--mode-dark, var(--b)) }"
  );
  assert.equal(
    run("a { color: light-dark(light-dark(red, tan), blue) }"),
    "a { color: var(--mode-light, var(--mode-light, red) var(--mode-dark, tan)) var(--mode-dark, blue) }"
  );
});

test("each colour scheme sets the switch beside it", () => {
  assert.equal(run("a { color-scheme: dark }"), `a { color-scheme: dark; ${DARK.slice(0, -1)} }`);
  assert.equal(
    run("a { color-scheme: only light; top: 0 }"),
    `a { color-scheme: only light; ${LIGHT} top: 0 }`
  );
  assert.equal(
    run("a { color-scheme: normal; top: 0 }"),
    `a { color-scheme: normal; ${LIGHT} top: 0 }`
  );
  assert.match(run("a { color-scheme: dark !important }"), /--mode-dark: initial !important/);
});

test("the system's own preference counts where both schemes are allowed", () => {
  assert.equal(
    run("@layer x { a, b { color-scheme: light dark; top: 0 } a { left: 0 } }"),
    `@layer x { a, b { color-scheme: light dark; ${LIGHT} top: 0 } ` +
      `@media (prefers-color-scheme: dark) { a, b { ${DARK.replace(/;$/, "")} } } a { left: 0 } }`
  );
});

// The page is painted once before React has said which theme it is in. The
// wrapper then takes the scheme of the document, and has to take its colours too.
test("a colour scheme that is inherited brings its colours along", () => {
  assert.equal(
    run("a { color-scheme: inherit; top: 0 }"),
    "a { color-scheme: inherit; --mode-light: inherit; --mode-dark: inherit; top: 0 }"
  );
});

test("what the step cannot put right stops the build", () => {
  assert.throws(() => run("a { color-scheme: revert }"), /color-scheme/);
  assert.throws(() => run("a { color-scheme: var(--x) }"), /color-scheme/);
  assert.throws(() => run("a { color: light-dark(red) }"), /light-dark/);
  assert.throws(() => run("a { color: light-dark(red, blue }"), /light-dark|Unclosed/);
});

test("the check of the built pages finds what is left", () => {
  assert.equal(lightDarkLeft("a{color:var(--mode-light,red)}"), 0);
  assert.equal(lightDarkLeft("a{color:light-dark(red,tan)}b{color:Light-Dark(red,tan)}"), 2);
});

test("no colour that is read while the page runs asks for the function", () => {
  // The theme object keeps its pairs: only the written style sheet is used.
  const theme = readFileSync(join(web, "src/theme/access.js"), "utf8");
  assert.match(theme, /__built: true/);
});
