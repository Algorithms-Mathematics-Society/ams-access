// What keeps the contest room quick and the editor true, read from its source and run in pieces.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const read = (name) => {
  const text = readFileSync(new URL(name, import.meta.url), "utf8").replaceAll("\r\n", "\n");
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
};
const all = (root, match, found = []) => {
  if (match(root)) found.push(root);
  ts.forEachChild(root, (node) => void all(node, match, found));
  return found;
};
const js = (text) =>
  ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const named = (file, name) => {
  const [found] = all(
    file,
    (n) =>
      (ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n)) && n.name?.getText(file) === name
  );
  assert.ok(found, `${name} must exist`);
  return found;
};
/** Runs `code` with `scope`; any other name it uses is a harmless stand-in. */
const run = (code, scope) => {
  const nothing = new Proxy(function () {}, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : nothing),
    apply: () => nothing,
  });
  const names = new Proxy(scope, {
    has: (t, k) => k !== "__scope" && (k in t || !(k in globalThis)),
    get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : nothing),
  });
  return new Function("__scope", `with (__scope) { ${code} }`)(names);
};
const client = read("./client.tsx");
const problem = read("./components/ProblemPane.tsx");

test("the statement's html object is the same until the statement changes", () => {
  const [html] = all(
    problem,
    (n) => ts.isJsxAttribute(n) && n.name.getText(problem) === "dangerouslySetInnerHTML"
  );
  const value = html.initializer.expression;
  assert.ok(ts.isIdentifier(value), "not an object literal: React sets innerHTML again for one");
  assert.match(
    named(problem, value.text).getText(problem),
    /useMemo\(\(\) => \(\{ __html: problemBodyHtml \}\), \[problemBodyHtml\]\)/
  );
});

test("Copy says so on the button itself, and the sample may be pasted", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class HTMLElement {}
  const button = Object.assign(new HTMLElement(), {
    textContent: "Copy",
    nextElementSibling: { textContent: "3\n1 2 3\n" },
    closest: () => button,
  });
  const allowed = [];
  const written = [];
  const click = run(
    `${js(`const click = ${named(client, "handleProblemBodyClick").initializer.arguments[0].getText(client)}`)}; return click;`,
    {
      HTMLElement,
      navigator: { clipboard: { writeText: async (text) => void written.push(text) } },
      registerAllowedClipboard: (text) => allowed.push(text),
      window: { setTimeout: (...args) => setTimeout(...args) },
    }
  );
  click({ target: button });
  assert.equal(button.textContent, "Copied");
  assert.deepEqual([allowed, written], [["3\n1 2 3"], ["3\n1 2 3"]]);
  t.mock.timers.tick(1400);
  assert.equal(button.textContent, "Copy");
});

/** Names of the properties that are a new function or object at each render. */
const madeDuringRender = (name) => {
  const [tag] = all(
    client,
    (n) => ts.isJsxSelfClosingElement(n) && n.tagName.getText(client) === name
  );
  assert.ok(tag, `${name} must be on screen`);
  return tag.attributes.properties
    .filter(ts.isJsxAttribute)
    .filter((prop) => {
      const value = prop.initializer?.expression;
      return (
        value &&
        (ts.isArrowFunction(value) ||
          ts.isObjectLiteralExpression(value) ||
          ts.isArrayLiteralExpression(value) ||
          ts.isJsxFragment(value) ||
          ts.isJsxElement(value) ||
          (ts.isCallExpression(value) && /\.map$/.test(value.expression.getText(client))))
      );
    })
    .map((prop) => prop.name.getText(client));
};

test("a key does not draw the problem list: it is handed nothing new", () => {
  assert.deepEqual(madeDuringRender("QuestionRail"), []);
  // In a team round this is an object too, so it must be kept between renders.
  assert.match(named(client, "teamPartLabels").getText(client), /= useMemo\(/);
});
