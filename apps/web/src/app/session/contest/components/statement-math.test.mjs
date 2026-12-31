// Prices and formulas in one statement. The real parseDescription runs here
// with the real marked and KaTeX; only the sanitiser, which needs a DOM, is a
// pass-through (its own behaviour is not under test).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";

const require = createRequire(import.meta.url);
const js = ts.transpileModule(readFileSync(new URL("./markdown.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
let mod;
globalThis.window ??= globalThis;
let sanitized = [];
/** What the sanitiser is asked to do with each element, now and at the last cleaning. */
let hooks = [];
let lastHooks = [];
/** What the sanitiser gives back; a test can make it take something out. */
let cleans = (html) => html;
const sanitiser = {
  sanitize: (html) => ((lastHooks = [...hooks]), sanitized.push(html), cleans(html)),
  addHook: (at, hook) => hooks.push([at, hook]),
  removeHook: (at, hook) => (hooks = hooks.filter((it) => it[0] !== at || it[1] !== hook)),
};
let katexLoads = 0;
/** What `import("katex")` does; a test can make it fail or wait. */
let katexFile = () => ({ __esModule: true, default: require("katex") });
/** A page that has just been opened. */
function open() {
  mod = { exports: {} };
  new Function("require", "exports", js)((name) => {
    if (name === "dompurify") return { __esModule: true, default: sanitiser };
    if (name === "katex") {
      katexLoads++;
      return katexFile();
    }
    if (name.startsWith("../")) return { resolveCandidateAssetURL: () => null };
    return require(name);
  }, mod.exports);
  return mod.exports;
}
const { createStatementMemory, enhanceSampleBlocks, parseDescription, loadMath } = open();
await loadMath();

/** The HTML with every formula written as [its letters and digits]. */
function shown(md, options) {
  const html = parseDescription(md, undefined, options);
  const marker = '<span class="katex';
  let out = "";
  for (let at = 0; at < html.length; ) {
    if (!html.startsWith(marker, at)) {
      out += html[at++];
      continue;
    }
    let depth = 0;
    let end = at;
    do {
      const close = html.startsWith("</span>", end);
      if (close) depth--;
      else if (html.startsWith("<span", end)) depth++;
      end = html.indexOf(">", end) + 1;
      if (depth > 0) end = html.indexOf("<", end);
    } while (depth > 0);
    out += `[${html.slice(at, end).replace(/<[^>]*>|\u200b/g, "")}]`;
    at = end;
  }
  return out.trim();
}

test("escaped prices are text and the formula after them is a formula", () => {
  assert.equal(
    shown("Each share costs \\$5 and the fee is \\$2. **Buy** exactly $n$ shares."),
    "<p>Each share costs $5 and the fee is $2. <strong>Buy</strong> exactly [n] shares.</p>"
  );
  assert.equal(shown("Pay \\$5."), "<p>Pay $5.</p>");
  assert.equal(shown("$n$ units at \\$1.50, $m$ at \\$2"), "<p>[n] units at $1.50, [m] at $2</p>");
  assert.equal(shown("From \\$0 to \\$10^6"), "<p>From $0 to $10^6</p>");
});

test("a price inside a formula stays in the formula", () => {
  assert.equal(shown("Profit $\\$5 + x$ and \\$3"), "<p>Profit [$5+x] and $3</p>");
  assert.match(shown("$$\\$5 \\cdot n$$ costs \\$7"), /\[\$5⋅n\].* costs \$7/);
});

test("prices and formulas in tables, lists, bold, links and headings", () => {
  const table = shown("| Item | Cost |\n|:-:|:-:|\n| $a_1$ | \\$5 |\n| **\\$2** | $|x|$ |");
  assert.match(table, /<td align="center">\[a1\]<\/td>\n<td align="center">\$5<\/td>/);
  assert.match(table, /<strong>\$2<\/strong><\/td>\n<td align="center">\[∣x∣\]/);
  assert.equal(
    shown("- buy at \\$5\n- sell $k$ at \\$6").replace(/\n/g, ""),
    "<ul><li>buy at $5</li><li>sell [k] at $6</li></ul>"
  );
  assert.equal(shown("**\\$5 for $n$ shares**"), "<p><strong>$5 for [n] shares</strong></p>");
  assert.equal(shown("## Fee \\$2 and $k$"), "<h2>Fee $2 and [k]</h2>");
});

// ams-api drops the space after a formatted word ("\textbf{exactly $n$} shares"),
// so the closing ** can sit between a formula and a letter.
test("bold text closes after a formula or a price that touches the next word", () => {
  assert.equal(shown("**exactly $n$**shares"), "<p><strong>exactly [n]</strong>shares</p>");
  assert.equal(shown("pay**\\$5**now"), "<p>pay<strong>$5</strong>now</p>");
  assert.equal(shown("**use `x`**here"), "<p><strong>use <code>x</code></strong>here</p>");
});

test("code keeps its dollars, and a Polygon statement's LaTeX escapes are undone there", () => {
  assert.equal(
    shown("Print `$n$` and `a\\$b`"),
    "<p>Print <code>$n$</code> and <code>a\\$b</code></p>"
  );
  assert.equal(
    shown("Print `\\$5` for `max\\_n`, then $n$", { latexCode: true }),
    "<p>Print <code>$5</code> for <code>max_n</code>, then [n]</p>"
  );
  assert.match(shown("```\necho \\$5 $n$\n```"), /<code>echo \\\$5 \$n\$<\/code>/);
  // The other way to fence code, used by hand-written statements.
  const tilde = shown("~~~\nbuy 5 $AAPL\nsell 2 $MSFT\n~~~\n\nthen $n$");
  assert.match(tilde, /buy 5 \$AAPL\nsell 2 \$MSFT/);
  assert.match(tilde, /then \[n\]/);
});

test("what worked before still does", () => {
  assert.match(shown("$$x^2$$ then $y_1$"), /\[x2\].* then \[y1\]/);
  assert.equal(shown("$ n $ with $1 \\le n$"), "<p>[n] with [1≤n]</p>");
  assert.equal(shown("a lone $ sign"), "<p>a lone $ sign</p>");
  assert.equal(shown("an escaped \\* star and \\_ line"), "<p>an escaped * star and _ line</p>");
  assert.equal(shown("$a$$b$"), "<p>[a][b]</p>");
});

test("the sanitiser is the last step, after formulas, code and Copy buttons", () => {
  sanitized = [];
  const html = parseDescription("<img src=x onerror=alert(1)> \\$5 $n$ `x`");
  assert.equal(sanitized.at(-1), html);
  assert.match(html, /onerror.*\$5 <span class="katex.*<code>x<\/code>/);
  const samples = enhanceSampleBlocks("<pre><code>1</code></pre>");
  assert.equal(sanitized.at(-1), samples);
  assert.match(samples, /<button[^>]*>Copy<\/button><pre><code>1<\/code><\/pre>/);
});

// With the real sanitiser: scripts/statement-html-verify.mjs.
test("the last cleaning keeps the drawing of a root, and no other drawing", () => {
  const html = enhanceSampleBlocks(parseDescription("$x \\le \\sqrt{n}$"));
  const [root] = /<svg[\s\S]*?<\/svg>/.exec(html);
  assert.match(root, /<path d="M/);
  const [[at, look]] = lastHooks;
  assert.equal(at, "uponSanitizeElement");
  const stays = (outerHTML, localName = "svg") => {
    let there = true;
    look({ localName, outerHTML, remove: () => (there = false) });
    return there;
  };
  assert.ok(stays(root));
  assert.ok(stays("<p></p>", "p"));
  assert.ok(!stays('<svg><path d="M0 0h9"></path></svg>'));
  assert.ok(!stays(root.replace("<svg", '<svg onload="ran()"')));
  // Other pages use the same sanitiser.
  assert.deepEqual(hooks, []);
});

test("an attribute has what the author wrote, and no element", () => {
  assert.equal(
    parseDescription("![at \\$5 for `x` or $a < b$](a.png)"),
    '<p><img src="a.png" alt="at $5 for `x` or $a &lt; b$"></p>\n'
  );
  // As older WebKit writes it back.
  const title = '<a title="<pre><code>1</code></pre>">x</a>';
  assert.equal(
    enhanceSampleBlocks(title),
    '<a title="&lt;pre&gt;&lt;code&gt;1&lt;/code&gt;&lt;/pre&gt;">x</a>'
  );
});

test("a statement of unclosed dollars is read quickly", () => {
  const started = performance.now();
  parseDescription("\\$5 $$ a \\$ ".repeat(4000));
  assert.ok(performance.now() - started < 3000);
});

test("the page's own script does not contain the formula library", () => {
  const source = readFileSync(new URL("./markdown.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /^import .*"katex"/m);
  katexLoads = 0;
  const page = open();
  assert.equal(katexLoads, 0);
  assert.equal(page.isMathLoaded(), false);
});

test("the paper waits for its formulas, and they are loaded once", async () => {
  katexLoads = 0;
  const page = open();
  await Promise.all([page.loadMath(), page.mathBeforePaper()]);
  await page.mathBeforePaper();
  assert.equal(page.isMathLoaded(), true);
  assert.match(page.parseDescription("$n$"), /class="katex/);
  assert.equal(katexLoads, 1);
});

test("without the library a formula is readable, the paper comes, and it is tried again", async () => {
  const good = katexFile;
  katexFile = () => {
    throw Error("Loading chunk failed");
  };
  const page = open();
  await page.mathBeforePaper();
  assert.equal(page.isMathLoaded(), false);
  assert.match(
    page.parseDescription("Given $a < b$ and `x`."),
    /<code>a &lt; b<\/code> and <code>x<\/code>/
  );
  katexFile = good;
  await page.loadMath();
  assert.match(page.parseDescription("$n$"), /class="katex/);
});

test("a library that never answers holds the paper for a moment only", async () => {
  const good = katexFile;
  katexFile = () => Object.assign(new Promise(() => {}), { __esModule: true });
  const page = open();
  const started = performance.now();
  await page.mathBeforePaper(50);
  assert.ok(performance.now() - started < 5_000);
  assert.equal(page.isMathLoaded(), false);
  katexFile = good;
});

/** How often the sanitiser runs meanwhile, and what comes out. */
const counted = (work) => {
  sanitized = [];
  const html = work();
  return [sanitized.length, html];
};
const A = "Given $n$ and `x`.\n\n```\n1 2\n```";
const pictures = (url) => ({
  statementPath: "a/statement.md",
  assets: [{ path: "a/one.png", object_url: url }],
});

test("a problem that was open before comes back without being built again", () => {
  const html = createStatementMemory();
  const [built, first] = counted(() => html(A));
  assert.ok(built > 0);
  assert.equal(first, enhanceSampleBlocks(parseDescription(A)), "what the page got before");
  html("Another problem");
  assert.deepEqual(
    counted(() => html(A)),
    [0, first]
  );
});

test("what is remembered went through the sanitiser, all of it", () => {
  cleans = (html) => html.replace(/ onerror="[^"]*"/g, "");
  try {
    const html = createStatementMemory();
    const first = html('<b onerror="x()">n</b>');
    assert.match(first, /<b>n<\/b>/);
    assert.equal(html('<b onerror="x()">n</b>'), first);
    assert.equal(sanitized.map(cleans).at(-1), first, "the last cleaning made it");
  } finally {
    cleans = (html) => html;
  }
});

test("whatever changes the page builds the statement anew", (t) => {
  // No picture in this statement, so an empty search is all it needs.
  const content = { querySelectorAll: () => [] };
  globalThis.document = { createElement: () => ({ innerHTML: "", content }) };
  t.after(() => delete globalThis.document);
  const html = createStatementMemory();
  const again = (...input) => counted(() => html(...input))[0] > 0;
  html(A);
  assert.ok(again(`${A} Corrected.`), "a corrected statement");
  assert.ok(again(A, undefined, { latexCode: true }), "code from LaTeX");
  assert.ok(again(A, { statementPath: "a/statement.md", assets: [] }), "a problem with pictures");
  assert.ok(again(A, pictures("blob:1")), "a picture that came late");
  assert.ok(again(A, pictures("blob:2")), "the same picture at another address");
  assert.ok(again(A, { ...pictures("blob:2"), statementPath: "b/statement.md" }), "its folder");
  for (const input of [[A], [A, pictures("blob:1")], [A, undefined, { latexCode: true }]])
    assert.ok(!again(...input));
});

test("a statement from before the formulas came is drawn again with them", async () => {
  const page = open();
  const html = page.createStatementMemory();
  assert.match(html("$n$"), /<code>n<\/code>/);
  await page.loadMath();
  assert.match(html("$n$"), /class="katex/);
});

test("the memory has a limit: what was not open for longest goes first", () => {
  const long = (letter) => letter.repeat(1_000);
  const html = createStatementMemory(5_000);
  for (const letter of ["a", "b"]) html(long(letter));
  const built = (letter) => counted(() => html(long(letter)))[0] > 0;
  assert.ok(!built("a"));
  assert.ok(built("c"));
  assert.ok(!built("a"), "it was open just now");
  assert.ok(built("b"));
  const huge = "h".repeat(9_000);
  html(huge);
  assert.ok(counted(() => html(huge))[0] > 0, "too long to keep");
  assert.ok(!built("b"), "and it pushes nothing out");
});
