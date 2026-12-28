/**
 * What a problem statement becomes in the page, in a browser: the real
 * `components/markdown.ts` with the real Markdown, formula and sanitising
 * libraries.
 *
 * - The look of a statement changes only on purpose: the HTML of the examples in
 *   the repo is compared with `statement-html.fixture.json`. After a wanted
 *   change run this with `--update` and read the difference.
 * - Whatever a statement holds, the page gets no element and no attribute outside
 *   a short list: the inputs that once got through, and random ones. All of it
 *   also with an engine that writes `<` in an attribute as it is, as WebKit did
 *   before 2025. That is the engine of older Macs.
 *
 * Run: PLAYWRIGHT_MODULE=<playwright> node scripts/statement-html-verify.mjs
 * PLAYWRIGHT_ENGINE takes another browser of Playwright than Chromium.
 */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const pw = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const engine = process.env.PLAYWRIGHT_ENGINE || "chromium";
const web = new URL("../apps/web/", import.meta.url);
const room = new URL("src/app/session/contest/", web);
const fixture = new URL("components/statement-html.fixture.json", room);
const require = createRequire(new URL("package.json", web));
const ts = require("typescript");

const json = async (url) => JSON.parse(await readFile(url, "utf8"));
const library = (name, file) => fileURLToPath(new URL(`node_modules/${name}/${file}`, web));
const LIBRARIES = {
  "/marked.js": library("marked", "lib/marked.esm.js"),
  "/dompurify.js": library("dompurify", "dist/purify.es.mjs"),
  "/katex.js": library("katex", "dist/katex.mjs"),
};

/** The page's modules, from the source as it is now. */
async function serve(route) {
  const { pathname } = new URL(route.request().url());
  const script = (body) => route.fulfill({ contentType: "text/javascript", body });
  if (pathname === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html>" });
  if (LIBRARIES[pathname]) return script(await readFile(LIBRARIES[pathname], "utf8"));
  if (!pathname.endsWith(".ts")) return route.fulfill({ status: 404 });
  const { outputText } = ts.transpileModule(await readFile(new URL(`.${pathname}`, room), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ES2020 },
  });
  return script(
    outputText
      .replace(/(from |import\()"(marked|dompurify|katex)"/g, '$1"/$2.js"')
      .replace(/from "(\.[^"]+?)(\.ts)?"/g, 'from "$1.ts"')
  );
}

const PICTURE = {
  statementPath: "a/statement.md",
  assets: [{ path: "a/graph.png", object_url: "blob:http://statement.test/1" }],
};
const FENCE = "```";
/** Beside the split corpus, which has no formulas, prices or pictures. */
const MORE = [
  [
    "formulas",
    "Given $n$ and $a_1, \\dots, a_n$ with $1 \\le n \\le 10^5$.\n\n$$\\sum_{i=1}^{n} \\sqrt{a_i} + \\frac{1}{2}$$\n\nthen $x^2$.",
  ],
  ["a formula with a mistake", "Given $\\frac{1}{$ and $\\badmacro$."],
  ["prices", "Pay \\$5, then **\\$2 for $n$ shares**, `$HOME` and a lone $ sign."],
  ["LaTeX in code", "Print `\\$5` and `max\\_n` for $n$.", { latexCode: true }],
  [
    "samples",
    `## Sample\n${FENCE}text\n1 --> 2 && "a" < 'b'\n\n  <b>x</b> & &amp;\n${FENCE}\n\n~~~\n$5 $AAPL\n~~~\n\ntext \`a < b\`.`,
  ],
  ["samples in a list", `1. first\n\n   ${FENCE}\n   3 4\n   ${FENCE}\n2. second $k$`],
  [
    "samples as HTML",
    '<pre><code class="language-text">1 2\n3</code></pre>\n\n<pre>plain</pre>\n\n<pre class="x"><code>4</code></pre>',
  ],
  [
    "lists with letters",
    '<ol type="A" class="x" start="3"><li>a</li></ol><ol type="a"><li>b</li></ol>\n\n`<ol type="A">`',
  ],
  ["tables", "| Item | Cost |\n|:-:|--:|\n| $a_1$ | \\$5 |\n| `x` | **2** |"],
  [
    "HTML of the author",
    '<center>Two <font color="red">words</font></center>\n\n<div style="text-align:center" title="a note">$n$<br>x<sub>1</sub></div>',
  ],
  [
    "links and pictures",
    '[site](https://example.test/a?b=1&c=2 "a title") ![graph](https://example.test/g.png "g")\n\n<img src="data:image/png;base64,AAAA" alt="dot" width="20">',
  ],
  [
    "pictures of the paper",
    "![the graph](graph.png)\n\n![no picture](missing.png) [link](https://example.test)",
    { assets: PICTURE },
  ],
  [
    "quote, rule, headings",
    "# One\n\n> quoted **text**\n> second line\n\n---\n\n#### Four\n\n- a\n  - b\n\n~~gone~~ and *this*",
  ],
];
const cases = [
  ...(await json(new URL("components/statement-corpus.fixture.json", room))).map((it) => [
    `${it.id} ${it.name}`,
    it.markdown,
  ]),
  ...MORE,
];

/** All that the pieces below may become. DOMPurify's list for HTML also has form
 * fields and `style`: an author can use them, and could cover the page with them. */
const ALLOWED = {
  tags: "a b blockquote br button code del details div em h1 h2 hr i img li ol p pre s span strong style table tbody td template textarea th thead tr u ul".split(
    " "
  ),
  attributes: "align alt aria-hidden class data-copy-key href open src style title type".split(" "),
};
const KNOWN = [
  '<a title="$x$ <img src=/x onerror=ran()>">link</a>',
  '<a title="<pre><code>x</code></pre> <img src=/x onerror=ran()>">link</a>',
  '<a title="`x` <svg onload=ran()>">link</a>',
  '![$x$ " onerror=ran() x="](https://example.test/a.png)',
  '![a](missing.png "$x$ <img src=/x onerror=ran()>")',
  '<img alt="<img src=/x onerror=ran()> $x$" src="graph.png">',
];
const PIECES = [
  ...[
    "text ",
    "\n",
    "\n\n",
    " ",
    '"',
    "'",
    ">",
    "<",
    "&lt;",
    "&quot;",
    "-->",
    "<!--",
    "]]>",
    "\\$",
    "`",
    "**",
    "$",
  ],
  ...[
    "$x$",
    "$$y^2$$",
    "$\\text{<img src=x onerror=ran()>}$",
    "`c`",
    "`<img src=x onerror=ran()>`",
  ],
  ...[
    `\n${FENCE}\n<b>\n${FENCE}\n`,
    "\uE000C0\uE001",
    "\uE000M0\uE001",
    "\uE000D\uE001",
    "\uE000C9\uE001",
  ],
  ...[
    "<pre><code>",
    "</code></pre>",
    "<pre>",
    "</pre>",
    '<code class="',
    "<div>",
    "</div>",
    "<b>",
    "</b>",
  ],
  ...[
    '<a title="',
    '<a href="',
    "<a title='",
    '<div title="',
    '<img alt="',
    '<img src="',
    '">',
    "'>",
    "</a>",
  ],
  ...[
    "<img src=/x onerror=ran()>",
    "<svg onload=ran()>",
    "<script>ran()</script>",
    "<iframe srcdoc='<script>ran()</script>'>",
  ],
  ...[
    "<details open ontoggle=ran()>",
    "<math><mtext>",
    "<textarea>",
    "</textarea>",
    "<noscript>",
    "<template>",
    "<style>",
  ],
  ...[
    "javascript:ran()",
    "https://example.test/",
    "graph.png",
    "| a | b |\n|-|-|\n| ",
    "![",
    "](",
    ")",
    "[l](javascript:ran())",
  ],
];

const browser = await pw[engine].launch({
  headless: true,
  ...(engine === "chromium" && process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  const context = await browser.newContext();
  await context.route("**/*", serve);
  const page = await context.newPage();
  const open = async () => {
    await page.goto("http://statement.test/");
    await page.evaluate(async () => {
      window.ran = () => (window.scriptRan = true);
      window.markdown = await import("/components/markdown.ts");
      await window.markdown.loadMath();
      window.draw = (md, { assets, ...options } = {}) =>
        window.markdown.enhanceSampleBlocks(
          window.markdown.parseDescription(md, assets, options),
          null
        );
    });
  };

  await open();
  const drawn = await page.evaluate(
    (all) =>
      all.map(([name, md, options]) => {
        // As the page's own parser reads it.
        const template = document.createElement("template");
        template.innerHTML = window.draw(md, options);
        return { name, html: template.innerHTML };
      }),
    cases
  );
  if (process.argv.includes("--update")) {
    await writeFile(fixture, `${JSON.stringify(drawn, null, 2)}\n`);
    console.log(`${drawn.length} statements written`);
  } else {
    const expected = await json(fixture);
    assert.deepEqual(
      drawn.map(({ name }) => name),
      expected.map(({ name }) => name),
      "the list of statements changed: run with --update"
    );
    for (const [i, { name, html }] of drawn.entries()) assert.equal(html, expected[i].html, name);
    console.log(`OK     ${drawn.length} statements look as before`);
  }

  for (const older of [false, true]) {
    await open();
    if (older)
      await page.evaluate(() => {
        const native = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
        Object.defineProperty(Element.prototype, "innerHTML", {
          ...native,
          get() {
            return native.get
              .call(this)
              .replace(/<[a-z][^<>]*>/gi, (tag) => tag.replace(/&lt;/g, "<").replace(/&gt;/g, ">"));
          },
        });
      });
    const found = await page.evaluate(
      ({ KNOWN, PIECES, ALLOWED, PICTURE, runs }) => {
        const faults = [];
        const look = (md, options) => {
          const html = window.draw(md, options);
          const template = document.createElement("template");
          template.innerHTML = html;
          const walk = (root) => {
            for (const element of root.querySelectorAll("*")) {
              if (!ALLOWED.tags.includes(element.localName))
                return `the element ${element.localName}`;
              const inside = element.content && walk(element.content);
              if (inside) return inside;
              for (const { name, value } of element.attributes) {
                if (!ALLOWED.attributes.includes(name)) return `the attribute ${name}`;
                if (/^(src|href)$/.test(name) && /^\W*javascript:/i.test(value)) return value;
              }
            }
            return null;
          };
          const fault = walk(template.content);
          if (fault) faults.push({ fault, md, html });
          // A search of the page's text for a tag is what went wrong.
          else document.body.innerHTML = html;
        };
        for (const md of KNOWN) for (const assets of [undefined, PICTURE]) look(md, { assets });
        const known = faults.length;
        // The same statements each time.
        let seed = 20261225;
        const next = (below) => {
          seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
          return Math.floor((seed / 0x80000000) * below);
        };
        for (let run = 0; run < runs && faults.length < known + 5; run++) {
          const md = Array.from({ length: 2 + next(14) }, () => PIECES[next(PIECES.length)]).join(
            ""
          );
          look(md, { assets: next(3) === 0 ? PICTURE : undefined });
        }
        return faults;
      },
      { KNOWN, PIECES, ALLOWED, PICTURE, runs: 4000 }
    );
    await page.waitForTimeout(200);
    const where = older ? "an engine that writes < in attributes" : `${engine} as it is`;
    assert.deepEqual(found, [], `got through, ${where}`);
    assert.equal(await page.evaluate(() => window.scriptRan), undefined, `a script ran, ${where}`);
    console.log(`OK     nothing outside the list gets through: ${where}`);
  }
} finally {
  await browser.close();
}
