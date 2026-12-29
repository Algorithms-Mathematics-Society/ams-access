// The entry steps as one text: the page's callback and the steps it calls, which
// live in files of their own. The tests run them with stand-ins for the rest.
import { readFileSync } from "node:fs";
import ts from "typescript";

const parse = (name) =>
  ts.createSourceFile(
    name,
    readFileSync(new URL(`./${name}`, import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );

/** Files that hold a step of `finalizeSecureStart`. Add a new one here. */
export const ENTRY_FILES = ["entry-network.ts", "practice-finish.ts"];

/** The exported functions of those files, without their imports. */
export function entrySteps() {
  return ENTRY_FILES.flatMap((name) => {
    const file = parse(name);
    return file.statements
      .filter(ts.isFunctionDeclaration)
      .map((node) => node.getText(file).replace(/^export /, ""));
  }).join("\n");
}
