import { readFileSync } from "node:fs";
import path from "node:path";
import { repository } from "../lib/version.mjs";

const SOURCE = "packages/platform-rs/src/macos/mod.rs";
const PASSWORD_PROMPT = / with administrator privileges(?: with prompt "[^"]*")?/g;

/**
 * The AppleScript the app itself runs to install or remove its network helper,
 * read from the app's source so the test cannot drift from it. Only the
 * password prompt is taken out: the test runs the script as root instead.
 */
export function helperScript(functionName, values = {}, source = readSource()) {
  const body = source.split(`pub fn ${functionName}(`)[1]?.split("\n}\n")[0];
  const template = body?.match(/r#"([\s\S]*?)"#/)?.[1];
  if (!template) throw new Error(`no script found in ${functionName} of ${SOURCE}`);
  if ([...template.matchAll(PASSWORD_PROMPT)].length !== 1) {
    throw new Error(`${functionName}: expected exactly one request for administrator privileges`);
  }
  return template
    .replace(PASSWORD_PROMPT, "")
    .replace(/\{(\w+)\}/g, (_, name) => appleScriptText(values[name] ?? constant(name, source)));
}

function readSource() {
  return readFileSync(path.join(repository, SOURCE), "utf8");
}

function constant(name, source) {
  const value = source.match(new RegExp(`const ${name}: &str =\\s*"([^"]*)";`))?.[1];
  if (value === undefined) throw new Error(`no text constant ${name} in ${SOURCE}`);
  return value;
}

function appleScriptText(value) {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}
