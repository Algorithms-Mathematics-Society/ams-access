import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Space, text size, corners, layers and colours come from a token (theme/accessTheme.ts,
// and the layers in globals.css). A value beside them looks nearly right and makes the
// next screen a little different, so each one here has its reason. The numbers can only
// go down: a file that has fewer than its number fails too, until the number is lowered.
const src = fileURLToPath(new URL("../", import.meta.url));

const ACCEPTED = {
  // CodeMirror measures lines and columns with these.
  "app/session/contest/editor-pane.tsx": 7,
  // The size of the code is the student's own choice.
  "app/session/contest/editor-preferences.ts": 2,
  // Square confetti.
  "app/session/contest/components/ResultsPanel.tsx": 1,
  // Lies over the first screen for two seconds, before anything else is there.
  "components/StartupAnimation.module.css": 1,
};

const SPACE = /^(padding|margin|gap|rowGap|columnGap|row-gap|column-gap)/;
const SIZE = /^(fontSize|font-size|borderRadius|border-radius)$/;
const LAYER = /^(zIndex|z-index)$/;
const COLOUR =
  /^(color|background(Color|-color)?|border(-?(Top|Bottom|Left|Right|top|bottom|left|right))?(-?[cC]olor)?|outline|boxShadow|box-shadow|fill|stroke)$/;
const RAW_COLOUR =
  /#[0-9a-f]{3,8}\b|\b(rgb|hsl)a?\(\s*[\d.]|\b(white|black|red|green|yellow|orange|blue|purple|gr[ae]y)\b/i;
/** What a value says besides its tokens. */
const own = (value) =>
  value.replace(/var\((?:[^()]|\([^()]*\))*\)/g, " ").replace(/\$\{[^}]*\}/g, " ");
const isRaw = (prop, value) => {
  const rest = own(value);
  if (COLOUR.test(prop)) return RAW_COLOUR.test(rest);
  if (SPACE.test(prop) || SIZE.test(prop))
    return /\b(?!0(px)?\b)[\d.]+(px|rem)|^\s*[1-9]\d*\s*$/.test(rest);
  // 1 to 9 order the parts of one component. Above that a layer competes with other files.
  return LAYER.test(prop) && Number(rest) > 9;
};
/** Without its comments, on the same lines. */
const cssText = (css) =>
  css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
const files = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return file === path.join(src, "theme") ? [] : files(file);
    return /\.(tsx?|css)$/.test(entry.name) ? [file] : [];
  });
const strings = (node) => {
  if (ts.isNumericLiteral(node) || ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) return [node.getText().slice(1, -1)];
  if (ts.isConditionalExpression(node))
    return [...strings(node.whenTrue), ...strings(node.whenFalse)];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return strings(node.expression);
  return [];
};
function rawValues(file, text) {
  const found = [];
  const lineAt = (at) => text.slice(0, at).split("\n").length;
  const see = (at, prop, value) => {
    if (isRaw(prop, value)) found.push(`${lineAt(at)} ${prop}: ${value.trim()}`);
  };
  if (file.endsWith(".css")) {
    const css = cssText(text);
    for (const m of css.matchAll(/(?<![\w-])([a-z][a-z-]*)\s*:\s*([^;{}]+)(?=[;}])/g))
      see(m.index, m[1], m[2]);
    return found;
  }
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  (function visit(node) {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
    )
      for (const value of strings(node.initializer))
        see(node.getStart(source), node.name.text, value);
    ts.forEachChild(node, visit);
  })(source);
  return found;
}

test("a size, space, layer or colour comes from a token", () => {
  const wrong = [];
  for (const file of files(src)) {
    const name = path.relative(src, file).split(path.sep).join("/");
    const found = rawValues(file, readFileSync(file, "utf8"));
    const accepted = ACCEPTED[name] ?? 0;
    if (found.length > accepted)
      wrong.push(`${name}: ${found.length} raw values, ${accepted} accepted\n${found.join("\n")}`);
    if (found.length < accepted) wrong.push(`${name}: lower its number to ${found.length}`);
  }
  assert.deepEqual(wrong, []);
});

/** Classes that a style sheet has rules for and that no other text mentions. */
function unusedClasses(css, code) {
  const names = [...cssText(css).matchAll(/\.([a-zA-Z][\w-]+)/g)].map((m) => m[1]);
  // Drawn by the design system and by the editor.
  const ours = [...new Set(names)].filter((name) => !/^(astryx|cm)-/.test(name));
  // One may be put together: `route-loading-shell--${variant}`.
  const whole = (name) => new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(code);
  return ours.filter((name) => !whole(name) && !code.includes(`${name.replace(/--.*$/, "--")}\${`));
}

test("every class in globals.css is used by the app", () => {
  const scripts = files(src).filter((file) => !file.endsWith(".css"));
  const code = scripts.map((file) => readFileSync(file, "utf8")).join("\n");
  const css = readFileSync(path.join(src, "app/globals.css"), "utf8");
  assert.deepEqual(unusedClasses(css, code), []);
});

test("a class is unused only when nothing can make its name", () => {
  const css = ".kept{} .shell--home{} .gone{} .astryx-button{} /* .noted{} */ .kept-not{}";
  assert.deepEqual(unusedClasses(css, '"kept" `shell--${variant}`'), ["gone", "kept-not"]);
});

/** Where a window that covers the screen may be built. Every other one uses these. */
const WINDOWS = [
  // The exam room's own, over everything else there.
  "app/session/contest/components/ContestOverlay.tsx",
  // The same dialog as below, held by the room's focus trap while the connection is gone.
  "app/session/contest/room/NetworkDialog.tsx",
  "components/AccessDialog.tsx",
];
const buildsWindow = (code) =>
  /<dialog\b|<Dialog\b|\baria-modal=|\brole=("(alert)?dialog"(?!\])|\{[^}]*dialog")/.test(code);

test("a window that covers the screen uses the shared dialog", () => {
  const own = files(src)
    .filter((file) => file.endsWith(".tsx") && buildsWindow(readFileSync(file, "utf8")))
    .map((file) => path.relative(src, file).split(path.sep).join("/"));
  assert.deepEqual(own.sort(), WINDOWS);
  for (const code of ['<div role="dialog">', '<div role={a ? "dialog" : "x"}>', "<dialog open>"])
    assert(buildsWindow(code), code);
  assert(!buildsWindow(`document.querySelectorAll('[role="dialog"], [role="alertdialog"]')`));
});

test("the check itself sees what it must", () => {
  for (const [prop, value] of [
    ["padding", "13px"],
    ["gap", "8"],
    ["fontSize", "11px"],
    ["color", "#fff"],
    ["background", "rgba(0,0,0,.4)"],
    ["zIndex", "1000"],
    ["border", "1px solid red"],
  ])
    assert(isRaw(prop, value), `${prop}: ${value}`);
  for (const [prop, value] of [
    ["padding", "0"],
    ["gap", "var(--spacing-2)"],
    ["color", "var(--color-text-green)"],
    ["border", "1px solid var(--color-border-red)"],
    ["zIndex", "3"],
    ["background", "color-mix(in srgb, var(--color-text-yellow) 28%, transparent)"],
    ["padding", "calc(var(--spacing-10) * 2)"],
    ["fontSize", "inherit"],
  ])
    assert(!isRaw(prop, value), `${prop}: ${value}`);
});

test("raw values are found in both kinds of file, on their lines", () => {
  const css = ".a { gap: 7px; }\n/* .b { color: #fff } */\n.c { padding: 0 var(--spacing-1); }";
  assert.deepEqual(rawValues("a.css", css), ["1 gap: 7px"]);
  const code = `const one = {
    padding: wide ? "7px" : "var(--spacing-1)",
    gap: \`calc(\${n} * var(--spacing-1))\`,
    zIndex: (inLobby ? undefined : 50) as number,
    "font-size": 11,
    color: other,
  };`;
  assert.deepEqual(rawValues("a.tsx", code), ["2 padding: 7px", "4 zIndex: 50", "5 font-size: 11"]);
});
