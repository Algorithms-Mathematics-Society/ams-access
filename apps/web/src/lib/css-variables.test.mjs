import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// A CSS variable that nothing defines is not an error anywhere: the browser
// drops the declaration and the text is simply black, or in the wrong font.
// So every name used in the app must be defined, or have a fallback value.
//
// Two limits: a definition anywhere counts everywhere, also on a screen that
// never loads it, and a name that only one theme defines passes.
const root = fileURLToPath(new URL("../../", import.meta.url));
const src = path.join(root, "src");
const require = createRequire(import.meta.url);

/** Expressions whose names cannot be read from the code, each with its reason. */
const ACCEPTED = [
  {
    file: "src/app/session/contest/components/verdict-styles.ts",
    text: "var(${token})",
    reason: 'every caller passes a whole name such as "--verdict-ac", checked where it is written',
  },
];

const HOLE = "\u0000";
const NAME = `(?:[\\w-]|${HOLE}\\d+${HOLE})`;
const HOLES = new RegExp(`${HOLE}(\\d+)${HOLE}`, "g");
const WHOLE_NAME = new RegExp(`^--(?=[a-z${HOLE}])${NAME}+$`);
const USE = new RegExp(`var\\(\\s*(${NAME}+)\\s*([,)]?)`, "g");
const DEFINITION = /(?<![\w-])(--[\w-]+)\s*:/g;
const cssText = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

/** Names that a piece of CSS uses without a fallback value, and names it defines. */
function readCss(css) {
  const text = cssText(css);
  return {
    used: [...text.matchAll(USE)].filter((m) => m[2] !== ",").map((m) => m[1]),
    defined: [...text.matchAll(DEFINITION)].map((m) => m[1]),
  };
}

/** Whether `node` stands in the true branch of a test of the same expression,
 * as in `hue(x) ? hue(x) : "grey"`. */
function isTested(node) {
  for (let child = node; child.parent; child = child.parent) {
    const { parent } = child;
    if (
      ts.isConditionalExpression(parent) &&
      parent.whenTrue === child &&
      parent.condition.getText() === node.getText()
    )
      return true;
  }
  return false;
}

/** The strings an expression can be, or null when that is not a closed set. */
function closedValues(checker, node) {
  const type = checker.getTypeAtLocation(node);
  const parts = type.isUnion() ? type.types : [type];
  // TypeScript does not remember what a call returned a moment ago.
  const real = parts.filter(
    (t) => !(t.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined)) || !isTested(node)
  );
  if (!real.length || !real.every((t) => t.isStringLiteral() || t.isNumberLiteral())) return null;
  return real.map((t) => String(t.value));
}

/** The same for a script. `unread` holds the expressions without a closed set. */
function readScript(checker, file) {
  const found = { used: [], defined: [], unread: [] };
  const visit = (node) => {
    let text = null;
    let holes = [];
    if (ts.isStringLiteralLike(node)) text = node.text;
    if (ts.isTemplateExpression(node)) {
      holes = node.templateSpans.map((span) => span.expression);
      text =
        node.head.text +
        node.templateSpans.map((s, i) => `${HOLE}${i}${HOLE}${s.literal.text}`).join("");
    }
    // Each name with its holes filled in, or on the list of unread ones.
    const resolve = (name, shown = (whole) => whole) => {
      let names = [name];
      for (const [hole, index] of name.matchAll(HOLES)) {
        const values = closedValues(checker, holes[Number(index)]);
        if (!values) {
          const code = name.replace(HOLES, (_, i) => `\${${holes[i].getText(file)}}`);
          found.unread.push(shown(code));
          return [];
        }
        names = names.flatMap((n) => values.map((value) => n.replace(hole, value)));
      }
      return names;
    };
    if (text !== null && WHOLE_NAME.test(text)) {
      // A whole name: the key of a style object and setProperty define it, any
      // other place hands it on to be used.
      const { parent } = node;
      const defines =
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        ts.isComputedPropertyName(parent) ||
        (ts.isCallExpression(parent) &&
          parent.arguments[0] === node &&
          /\.setProperty$/.test(parent.expression.getText(file)));
      found[defines ? "defined" : "used"].push(...resolve(text));
    } else if (text !== null) {
      const { used, defined } = readCss(text);
      found.defined.push(...defined);
      for (const name of used) found.used.push(...resolve(name, (whole) => `var(${whole})`));
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function readScripts(files) {
  const program = ts.createProgram(files, {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    lib: ["lib.esnext.d.ts"],
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    // The app's own files are all here; types of packages are not needed.
    noResolve: true,
    paths: { "@/*": [path.join(src, "*")] },
    strict: true,
    types: [],
  });
  const checker = program.getTypeChecker();
  return files.map((file) => [file, readScript(checker, program.getSourceFile(file))]);
}

function appFiles(dir = src) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return appFiles(file);
    return /\.(tsx?|css)$/.test(entry.name) && !entry.name.endsWith(".d.ts") ? [file] : [];
  });
}

/** globals.css with what it imports from packages (Tailwind and Astryx). */
function importedCss(file) {
  const css = readFileSync(file, "utf8");
  const packages = [...cssText(css).matchAll(/@import\s+"([^".][^"]*)"/g)].map((m) => m[1]);
  return packages.map((name) =>
    readFileSync(require.resolve(name === "tailwindcss" ? "tailwindcss/index.css" : name), "utf8")
  );
}

/** Variables of the fonts that the layout loads from a package. */
function fontVariables(layout) {
  return [...layout.matchAll(/from "(geist\/font\/\w+)"/g)].flatMap(([, name]) =>
    [...readFileSync(require.resolve(name), "utf8").matchAll(/variable: "(--[\w-]+)"/g)].map(
      (m) => m[1]
    )
  );
}

test("the reader sees names in CSS, templates, helpers and fallbacks", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "css-variables-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = path.join(dir, "fixture.tsx");
  writeFileSync(
    file,
    `const css = "a { --made: 1px; color: var(--plain); width: var(--gone, 2px) } /* var(--old) */";
    // var(--comment)
    const tone = Math.random() > 0.5 ? "green" : "red";
    const closed = \`x var(--ink-\${tone}) y\`;
    const open = (word: string) => \`var(--ink-\${word})\`;
    const inner = "var(--lost, var(--inner))";
    const style = { "--key": 1, ["--computed"]: 2 };
    helper("--handed-on");
    helper(\`--mark-\${tone}\`, 10);
    const handOn = (word: string) => helper(\`--mark-\${word}\`);
    declare function shade(): "dark" | null;
    const maybe = \`var(--a-\${shade()})\`;
    const ruledOut = shade() ? \`var(--b-\${shade()})\` : "none";
    const wrongSide = shade() ? "none" : \`var(--c-\${shade()})\`;
    const other = \`var(--d-\${shade() ?? "light"})\`;
    element.style.setProperty("--set", "1px");`
  );
  const [[, found]] = readScripts([file]);
  assert.deepEqual(found.used, [
    "--plain",
    "--ink-green",
    "--ink-red",
    "--inner",
    "--handed-on",
    "--mark-green",
    "--mark-red",
    "--b-dark",
    "--d-dark",
    "--d-light",
  ]);
  assert.deepEqual(found.defined, ["--made", "--key", "--computed", "--set"]);
  assert.deepEqual(found.unread, [
    "var(--ink-${word})",
    "--mark-${word}",
    "var(--a-${shade()})",
    "var(--c-${shade()})",
  ]);
});

test("every CSS variable the app uses is defined or has a fallback value", () => {
  const files = appFiles();
  const layers = importedCss(path.join(src, "app/globals.css"));
  const defined = new Set([
    ...layers.flatMap((css) => readCss(css).defined),
    ...fontVariables(readFileSync(path.join(src, "app/layout.tsx"), "utf8")),
  ]);
  const read = [
    ...files
      .filter((file) => file.endsWith(".css"))
      .map((file) => [file, { ...readCss(readFileSync(file, "utf8")), unread: [] }]),
    ...readScripts(files.filter((file) => !file.endsWith(".css"))),
  ].map(([file, found]) => [path.relative(root, file).split(path.sep).join("/"), found]);
  for (const [file, found] of read) {
    // The theme source is only used once it is compiled into the CSS files.
    if (file === "src/theme/accessTheme.ts") continue;
    for (const name of found.defined) defined.add(name);
  }

  const missing = new Set();
  const accepted = new Set();
  for (const [file, { used, unread }] of read) {
    for (const name of used) if (!defined.has(name)) missing.add(`${file}: ${name}`);
    for (const text of unread) {
      const exception = ACCEPTED.find((entry) => entry.file === file && entry.text === text);
      if (exception) accepted.add(exception);
      else missing.add(`${file}: ${text} can be any name`);
    }
  }
  assert.deepEqual([...missing].sort(), [], "nothing defines these CSS variables");
  assert.deepEqual(
    ACCEPTED.filter((entry) => !accepted.has(entry)),
    [],
    "this exception is no longer needed"
  );
});

test("the crash screens have their own values for when the theme did not load", () => {
  const screens = ["app/error.tsx", "app/global-error.tsx"].map((file) => path.join(src, file));
  for (const [file, { used }] of readScripts(screens))
    assert.deepEqual(used, [], `${file}: these have no fallback value`);
  // Both take their page style from here.
  const source = readFileSync(path.join(src, "app/not-found.tsx"), "utf8");
  const [style] = source.match(/export const stuckScreenStyle[\s\S]*?\n};/);
  assert.match(style, /var\(--/);
  assert.deepEqual(readCss(style).used, [], "stuckScreenStyle: these have no fallback value");
});
