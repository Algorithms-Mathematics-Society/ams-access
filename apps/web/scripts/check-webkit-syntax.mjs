#!/usr/bin/env node
/**
 * The app supports macOS 12, whose web view is WebKit 15. An engine that meets
 * one piece of syntax it does not know refuses the whole file, and the
 * candidate sees a loading screen that never ends. Next does not compile
 * packages down, so this reads the built files and stops the build.
 *
 * Syntax only. A missing function fails later and can be handled in code.
 */
import { createRequire } from "node:module";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const acorn = createRequire(import.meta.url)("next/dist/compiled/acorn");

function parse(source) {
  // WebKit 15 reads ES2022 apart from what `unsupportedSyntax` looks for.
  const options = { ecmaVersion: 2022, allowHashBang: true };
  try {
    return acorn.parse(source, { ...options, sourceType: "script" });
  } catch {
    return acorn.parse(source, { ...options, sourceType: "module" });
  }
}

/** Names of the syntax WebKit 15 cannot read, or an empty list. */
export function unsupportedSyntax(source) {
  const found = new Set();
  let tree;
  try {
    tree = parse(source);
  } catch (error) {
    return [`newer than ES2022 (${error.message})`];
  }
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const child of node) if (child && typeof child === "object") pending.push(child);
      continue;
    }
    if (node.type === "StaticBlock") found.add("class static block");
    if (node.regex) {
      if (/\(\?<[=!]/.test(node.regex.pattern)) found.add(`lookbehind ${node.raw}`);
      continue;
    }
    for (const child of Object.values(node))
      if (child && typeof child === "object") pending.push(child);
  }
  return [...found];
}

function scripts(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return scripts(path);
    return /\.m?js$/.test(entry.name) ? [path] : [];
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const out = join(root, "out");
  if (!existsSync(out)) {
    console.error("WebKit syntax check failed: static export out/ is missing.");
    process.exit(1);
  }
  let failed = false;
  const checked = scripts(out);
  for (const path of checked) {
    for (const problem of unsupportedSyntax(readFileSync(path, "utf8"))) {
      failed = true;
      console.error(`FAIL ${relative(root, path)}: ${problem}`);
    }
  }
  if (failed) {
    console.error("WebKit 15 (macOS 12) cannot load these files. See next.config.mjs.");
    process.exit(1);
  }
  console.log(`OK WebKit 15 can read all ${checked.length} built scripts`);
}
