import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PHASE_PRODUCTION_BUILD } from "next/constants.js";
import config from "../next.config.mjs";
import { unsupportedSyntax } from "./check-webkit-syntax.mjs";
import { withoutLookbehindLiteral } from "./codeblock-regex-loader.mjs";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const core = realpathSync(join(web, "node_modules/@astryxdesign/core"));
const tokenizer = join(core, "dist/CodeBlock/tokenizer.js");

test("syntax that WebKit 15 refuses is reported, what it reads is not", () => {
  assert.deepEqual(unsupportedSyntax("class A { static { this.x = 1; } }"), ["class static block"]);
  assert.deepEqual(unsupportedSyntax("const a = /(?<=x)y/;"), ["lookbehind /(?<=x)y/"]);
  assert.deepEqual(unsupportedSyntax("const a = /(?<!x)y/;"), ["lookbehind /(?<!x)y/"]);
  assert.match(unsupportedSyntax("using a = b();")[0] ?? "", /newer than ES2022/);
  assert.deepEqual(
    unsupportedSyntax(
      "class A { #x = 1; static y = 2; has(o) { return #x in o; } } a?.b ?? c; /(?<n>x)/;"
    ),
    []
  );
});

test("the production build compiles the packages WebKit 15 cannot read", () => {
  const next = config(PHASE_PRODUCTION_BUILD);
  // Its classes start with static blocks, and every screen loads it.
  const formatter = createRequire(join(core, "package.json")).resolve("intl-messageformat");
  assert.deepEqual(unsupportedSyntax(readFileSync(formatter, "utf8")), ["class static block"]);
  assert(next.transpilePackages?.includes("intl-messageformat"));

  const webpack = { optimization: { splitChunks: { cacheGroups: {} } }, module: { rules: [] } };
  next.webpack(webpack, { dev: false, isServer: false });
  const rule = webpack.module.rules.find((entry) => entry.test?.test(tokenizer));
  assert(rule, "the tokenizer is not rewritten");
  assert.match(rule.loader, /codeblock-regex-loader\.mjs$/);
});

test("the CodeBlock tokenizer keeps its member colouring without a lookbehind literal", () => {
  const source = readFileSync(tokenizer, "utf8");
  assert.equal(unsupportedSyntax(source).length, 1);
  const rewritten = withoutLookbehindLiteral(source);
  assert.deepEqual(unsupportedSyntax(rewritten), []);
  const expression = rewritten.match(/\(\(\) => \{ try \{ return new RegExp\(.*?\}\)\(\)/)[0];
  const pattern = new Function(`return ${expression}`)();
  assert.equal("node->next".match(pattern)?.[0], "next");
  assert.equal("node.next".match(pattern), null);
  // WebKit 15 throws while building the expression; nothing may match then.
  const old = new Function("RegExp", `return ${expression}`)(function () {
    throw new SyntaxError("invalid group specifier name");
  });
  assert.equal("node->next".match(old), null);
});

test("a changed tokenizer stops the build instead of passing unseen", () => {
  assert.throws(() => withoutLookbehindLiteral("const x = 1;"), /tokenizer changed/);
});
