import { marked } from "marked";
import DOMPurify from "dompurify";
import { resolveCandidateAssetURL } from "../candidate-question-projection";

export type ProblemSectionKey = "statement" | "examples" | "constraints";
export type ProblemAssetContext = {
  statementPath: string;
  assets: ReadonlyArray<{ path: string; object_url: string }>;
};

// The formula library is a third of a megabyte that the page does not need for
// its first picture, so it is a file of its own. It comes from the app itself,
// never over the network.
type Katex = typeof import("katex").default;
let katex: Katex | null = null;
let loading: Promise<void> | null = null;

export const isMathLoaded = () => katex !== null;

/** Ends when formulas can be drawn, or could not be loaded. A call after a
 * failure tries again. */
export function loadMath(): Promise<void> {
  loading ??= import("katex")
    .then((module) => {
      katex = module.default;
    })
    .catch(() => {
      loading = null;
    });
  return loading;
}

/** The paper waits for its formulas, so that nobody sees it change, but not long:
 * without them a formula is shown as it was written. */
export async function mathBeforePaper(atMostMs = 2_000): Promise<void> {
  if (katex) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    loadMath(),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, atMostMs);
    }),
  ]);
  clearTimeout(timer);
}

// Configure marked once at module level, pays cost on first import, never again.
marked.use({ breaks: true, gfm: true });

// Opaque sentinels used to lift code and math out of the markdown before marked
// runs, then put them back before the one sanitizing at the end. They contain no
// markdown-active (_ * ` [ ] $) or HTML-active characters, so marked passes them
// through verbatim.
// Bracketed by private-use characters, which markdown reads as letters: with
// punctuation there, `**exactly $n$**shares` never closed its bold.
export const MATH_TOKEN = (n: number) => `\uE000M${n}\uE001`;
export const CODE_TOKEN = (n: number) => `\uE000C${n}\uE001`;
/** An escaped dollar: a price, never a math delimiter. */
const DOLLAR_TOKEN = "\uE000D\uE001";
const TOKEN = /\uE000[MCD]\d*\uE001/g;

// Read left to right, so what a dollar means is settled by what came before
// it: a backslash pair (`\$` is a price), then display math, then inline math.
const MATH_OR_ESCAPE =
  /\\([\s\S])|\$\$((?:[^\\$]|\\[\s\S]|\$(?!\$))+?)\$\$|\$((?:[^$\\]|\\.)+?)\$/g;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// A start tag as `innerHTML` writes it: every value in double quotes, and no
// double quote inside one.
const START_TAG = /<[a-z][^"<>]*(?:"[^"]*"[^"<>]*)*>/gi;

/**
 * The HTML with the values of its attributes changed by `change`, and `<` and
 * `>` in them escaped. Older WebKit writes both as they are, so a search of the
 * text for a tag also found the ones that are only words in a title.
 */
function withAttributes(html: string, change = (value: string) => value): string {
  return html.replace(START_TAG, (tag) =>
    tag.replace(
      /"([^"]*)"/g,
      (_m, value: string) => `"${change(value).replace(/</g, "&lt;").replace(/>/g, "&gt;")}"`
    )
  );
}

// Roots, long arrows, braces and tall brackets are small drawings of KaTeX. This is
// all they are made of: nothing in it can load, link, run or hold text.
const DRAWING_TAGS = ["svg", "path", "line"];
const DRAWING_ATTRIBUTES = [
  ...["width", "height", "style", "viewbox", "preserveaspectratio"],
  ...["d", "x1", "x2", "y1", "y2", "stroke-width"],
];
/** Every drawing that `renderMath` has made, as the page writes it. */
const drawings = new Set<string>();

/** Any other drawing is taken out, whole. */
function onlyOurDrawings(node: Node) {
  const element = node as Element;
  if (element.localName === "svg" && !drawings.has(element.outerHTML)) element.remove();
}

/** The last step before HTML goes to the page, whatever was put together before
 * it. `blob:` is the address of a picture that came with the paper. */
function clean(html: string): string {
  DOMPurify.addHook("uponSanitizeElement", onlyOurDrawings);
  try {
    return DOMPurify.sanitize(html, {
      USE_PROFILES: { html: true },
      ADD_TAGS: DRAWING_TAGS,
      ADD_ATTR: (attribute: string, tag: string) =>
        DRAWING_TAGS.includes(tag) && DRAWING_ATTRIBUTES.includes(attribute),
      ALLOWED_URI_REGEXP:
        /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|matrix|blob):|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i,
    });
  } finally {
    DOMPurify.removeHook("uponSanitizeElement", onlyOurDrawings);
  }
}

// Render a single LaTeX fragment to HTML with KaTeX. With output:"html" KaTeX
// emits <span> elements carrying class/style, and its drawings; whatever else a
// tampered LaTeX payload may produce ends here.
export function renderMath(tex: string, displayMode: boolean): string {
  // Not an error of the statement, so without the mark of one.
  if (!katex) return `<code>${escapeHtml(tex)}</code>`;
  let html: string;
  try {
    html = katex.renderToString(tex, {
      displayMode,
      throwOnError: false,
      output: "html",
      strict: "ignore",
    });
  } catch {
    // throwOnError:false already renders parse errors inline; this guards only
    // against unexpected exceptions so a bad statement never blanks the view.
    return `<code class="pb-math-error">${escapeHtml(tex)}</code>`;
  }
  const safe = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ["span", ...DRAWING_TAGS],
    ALLOWED_ATTR: ["class", "style", "aria-hidden", ...DRAWING_ATTRIBUTES],
  });
  for (const [drawing] of safe.matchAll(/<svg[\s\S]*?<\/svg>/g)) drawings.add(drawing);
  return safe;
}

export function resolveProblemAssetURL(
  source: string,
  context: ProblemAssetContext
): string | null {
  return resolveCandidateAssetURL(source, context.statementPath, context.assets);
}

function bindProjectionAssets(html: string, context: ProblemAssetContext): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  template.content.querySelectorAll("img").forEach((image) => {
    const source = image.getAttribute("src") ?? "";
    const objectURL = resolveProblemAssetURL(source, context);
    image.removeAttribute("srcset");
    image.removeAttribute("sizes");
    if (objectURL) {
      image.setAttribute("src", objectURL);
    } else {
      image.replaceWith(
        document.createTextNode(image.getAttribute("alt") || "[image unavailable]")
      );
    }
  });
  template.content.querySelectorAll("a").forEach((anchor) => {
    anchor.removeAttribute("href");
    anchor.removeAttribute("target");
    anchor.removeAttribute("rel");
  });
  return template.innerHTML;
}

export function parseDescription(
  md: string,
  assetContext?: ProblemAssetContext,
  /** `latexCode`: a statement converted from Polygon LaTeX, whose inline code
   *  still carries LaTeX's `\$` and `\_`. Elsewhere code is shown as written. */
  { latexCode = false }: { latexCode?: boolean } = {}
): string {
  // SECURITY: problem statements are untrusted (backend / contest-authored, and
  // could be tampered with in transit) and are rendered into the privileged
  // Tauri webview via dangerouslySetInnerHTML. The result is sanitized as the
  // last step, stripping <script>, inline event handlers, and javascript:/data:
  // URLs, so injected markup cannot reach window.__TAURI__.
  // DOMPurify needs a DOM; during static prerender (Node) there is none, but
  // contest content is only ever fetched and rendered in the browser, so the
  // prerender path only ever sees empty placeholder strings.
  if (typeof window === "undefined") return "";

  const codeFragments: string[] = [];
  const mathFragments: string[] = [];
  // As the author wrote them, for an attribute: a description of a picture is
  // text, and has no place for a formula.
  const written = new Map<string, string>([[DOLLAR_TOKEN, "$"]]);
  const asWritten = (text: string) => text.replace(TOKEN, (token) => written.get(token) ?? "");

  // 1. Lift code out first so a `$` inside code/`...` is never treated as math.
  //    Fenced blocks before inline spans. The original raw text is preserved and
  //    re-emitted (escaped) as standard <pre><code>/<code> after sanitization.
  const liftBlock = (match: string, _lang: string, body: string) => {
    const i = codeFragments.length;
    written.set(CODE_TOKEN(i), asWritten(match));
    codeFragments.push(`<pre><code>${escapeHtml(String(body).replace(/\n$/, ""))}</code></pre>`);
    return `\n\n${CODE_TOKEN(i)}\n\n`;
  };
  let working = md
    .replace(/```[ \t]*([\w-]*)[ \t]*\r?\n([\s\S]*?)```/g, liftBlock)
    .replace(/^~~~[ \t]*([\w-]*)[ \t]*\r?\n([\s\S]*?)^~~~[ \t]*$/gm, liftBlock);
  working = working.replace(/`([^`\n]+?)`/g, (match, body: string) => {
    const i = codeFragments.length;
    written.set(CODE_TOKEN(i), asWritten(match));
    const code = latexCode ? body.replace(/\\([$_])/g, "$1") : body;
    codeFragments.push(`<code>${escapeHtml(code)}</code>`);
    return CODE_TOKEN(i);
  });

  // 2. Extract math. Each fragment is pre-rendered to sanitized KaTeX HTML and
  //    replaced with an inert token.
  working = working.replace(
    MATH_OR_ESCAPE,
    (match, escaped?: string, display?: string, inline?: string) => {
      if (escaped !== undefined) return escaped === "$" ? DOLLAR_TOKEN : match;
      const i = mathFragments.length;
      written.set(MATH_TOKEN(i), asWritten(match));
      mathFragments.push(renderMath((display ?? inline ?? "").trim(), display !== undefined));
      return MATH_TOKEN(i);
    }
  );

  // 3. Markdown -> HTML on the now code-free, math-free text.
  const rawHtml = marked.parse(working) as string;

  // 4. Sanitize the markdown-derived body with the standard untrusted-content
  //    profile. Tokens are inert plain text and survive intact.
  let html = DOMPurify.sanitize(rawHtml, { USE_PROFILES: { html: true } });
  if (assetContext) html = bindProjectionAssets(html, assetContext);

  // 5. Put code and math back, only into text.
  html = withAttributes(html, (value) =>
    value.replace(TOKEN, (token) => escapeHtml(asWritten(token)))
  );
  html = html
    .replace(/\uE000C(\d+)\uE001/g, (_m, n: string) => codeFragments[Number(n)] ?? "")
    .replace(/\uE000M(\d+)\uE001/g, (_m, n: string) => mathFragments[Number(n)] ?? "")
    .replaceAll(DOLLAR_TOKEN, () => "$")
    // A style sheet reads the type "A" and the type "a" as the same.
    .replace(/<ol(?=[^>]* type="[AI]")/g, '<ol class="pb-capitals"');

  return clean(html);
}
/** A Copy button for each sample. It has no text of its own to copy: the page
 * takes what the block beside it shows. */
export function enhanceSampleBlocks(html: string): string {
  let index = 0;
  const samples = withAttributes(html).replace(
    /<pre><code[^>]*>[\s\S]*?<\/code><\/pre>/g,
    (block) => {
      const key = `sample-${index++}`;
      return `<div class="pb-sample-block"><button type="button" class="pb-copy-button" data-copy-key="${key}">Copy</button>${block}</div>`;
    }
  );
  return clean(samples);
}

/** Finished statements, as they go to the page, so that a problem that was open before
 * comes back at once. It holds only what `enhanceSampleBlocks` returned, which is
 * sanitized as its last step, and the key is everything that text is made from: a
 * corrected statement or a late picture is built anew. Beyond `limit` characters what
 * was not open for longest goes. */
export function createStatementMemory(limit = 4_000_000) {
  const kept = new Map<string, string>();
  let size = 0;
  return (
    md: string,
    assetContext?: ProblemAssetContext,
    { latexCode = false }: { latexCode?: boolean } = {}
  ): string => {
    const pictures = assetContext && [
      assetContext.statementPath,
      assetContext.assets.map((asset) => [asset.path, asset.object_url]),
    ];
    const key = JSON.stringify([md, latexCode, isMathLoaded(), pictures ?? null]);
    const known = kept.get(key);
    if (known !== undefined) {
      kept.delete(key);
      kept.set(key, known);
      return known;
    }
    const html = enhanceSampleBlocks(parseDescription(md, assetContext, { latexCode }));
    if (key.length + html.length > limit) return html;
    kept.set(key, html);
    size += key.length + html.length;
    for (const [oldest, text] of kept) {
      if (size <= limit) break;
      kept.delete(oldest);
      size -= oldest.length + text.length;
    }
    return html;
  };
}

export function splitProblemDescription(md: string): Record<ProblemSectionKey, string> {
  const sections: Record<ProblemSectionKey, string[]> = {
    statement: [],
    examples: [],
    constraints: [],
  };
  let current: ProblemSectionKey = "statement";
  // The level of the heading that opened the Examples or Constraints section.
  // A deeper heading ("### Input" under "## Examples") is part of that
  // section unless it names the other kind; only one at the same or a
  // shallower level can end it.
  let openedAt = 0;
  // An open code fence: its marker character and length. Nothing inside it
  // is a heading ("# . #" in a grid sample, "# usage" in a Python snippet).
  let fence: { char: string; length: number } | null = null;
  let seenText = false;

  for (const line of md.split("\n")) {
    // Matched without a CRLF statement's trailing "\r"; the raw line is kept.
    const text = line.endsWith("\r") ? line.slice(0, -1) : line;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(text);
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      ) {
        fence = null;
      }
      sections[current].push(line);
      continue;
    }
    if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      fence = { char: marker[1][0], length: marker[1].length };
    }
    const heading = marker ? null : atxHeading(text);
    // The H1 on the first line is the problem's title, not a section.
    const isTitle = !seenText && heading?.level === 1;
    if (text.trim()) seenText = true;
    if (heading && !isTitle) {
      const { level } = heading;
      const words = headingWords(heading.text);
      const kind = headingKind(heading.text, words);
      // "## Explanation" after "## Sample Output" belongs with the samples.
      const explainsSamples =
        current === "examples" && level === openedAt && !kind && isExplanation(words);
      if (
        !explainsSamples &&
        (current === "statement" || level <= openedAt || (kind && kind !== current))
      ) {
        current = kind ?? "statement";
        openedAt = level;
      }
    }
    sections[current].push(line);
  }

  return {
    statement: sections.statement.join("\n").trim() || md,
    examples: sections.examples.join("\n").trim(),
    constraints: sections.constraints.join("\n").trim(),
  };
}

/** An ATX heading: up to 3 spaces of indent (4 is indented code), 1 to 4
 *  #s, then a space or tab. Parsed without a backtracking pattern so a long
 *  run of spaces stays linear. */
function atxHeading(line: string): { level: number; text: string } | null {
  const open = /^ {0,3}(#{1,4})[ \t]/.exec(line);
  if (!open) return null;
  const text = line.slice(open[0].length).trim();
  return text ? { level: open[1].length, text } : null;
}

const EXAMPLE_KEYS = ["sample", "samples", "example", "examples"];
const EXPLANATION_WORDS = ["explanation", "explanations", "explained", "walkthrough"];
const EXAMPLE_WORDS = new Set([
  ...EXAMPLE_KEYS,
  ...EXPLANATION_WORDS,
  ...["input", "inputs", "output", "outputs", "i", "o", "io", "test", "tests", "case", "cases"],
  ...["testcase", "testcases", "data", "and", "with", "worked", "of", "notes", "note"],
  // Interactive problems: "Sample interaction", "Example interaction".
  ...["interaction", "interactions"],
]);
const CONSTRAINT_KEYS = ["constraint", "constraints", "limit", "limits"];
const CONSTRAINT_WORDS = new Set([
  ...CONSTRAINT_KEYS,
  ...["time", "memory", "input", "output", "and", "subtask", "subtasks", "scoring", "general"],
  ...["problem", "the", "per", "test", "tests", "additional", "resource", "resources"],
  ...["execution", "format", "for", "on", "data", "notes", "note"],
]);

/** A heading's words, lower case, without emphasis, closing #s, anything in
 *  parentheses, trailing punctuation or numbering (1, 1a, 2.1, #2, i to xx).
 *  Split on spaces, slashes, ampersands, commas and dashes, so a dash tail
 *  ("Sample 1 - explanation") is judged word by word like the rest. */
function headingWords(text: string): string[] {
  return text
    .replace(/\s#+$/, "")
    .replace(/[*_`]/g, "")
    .replace(/\([^()]*\)/g, " ")
    .toLowerCase()
    .split(/[\s/&,\-\u2013\u2014]+/)
    .map((word) => word.replace(/[:.;]+$/, ""))
    .filter(
      (word) =>
        word &&
        !/^#?\d+[a-z]?$/.test(word) &&
        !/^\d+(?:\.\d+)+$/.test(word) &&
        !/^(?:x{1,2}|x?(?:ix|iv|v?i{1,3}|v))$/.test(word)
    );
}

/** Which tab a heading opens. It must name the kind ("Sample", "Limits") and
 *  every other word must belong to that kind's vocabulary ("Sample Test
 *  Cases", "Time limit per test"), so a title such as "Speed Limits",
 *  "Sample Sort" or "Example of a Bad Idea" opens none. A heading naming
 *  both kinds ("Examples and Constraints") goes by its first keyword. */
function sectionKind(words: string[]): "examples" | "constraints" | null {
  const has = (keys: string[]) => words.some((word) => keys.includes(word));
  const only = (vocabulary: Set<string>) => words.every((word) => vocabulary.has(word));
  const examples = has(EXAMPLE_KEYS);
  const constraints = has(CONSTRAINT_KEYS);
  if (examples && !constraints) return only(EXAMPLE_WORDS) ? "examples" : null;
  if (constraints && !examples) return only(CONSTRAINT_WORDS) ? "constraints" : null;
  if (!examples || !words.every((w) => EXAMPLE_WORDS.has(w) || CONSTRAINT_WORDS.has(w))) {
    return null;
  }
  const first = words.find((word) => EXAMPLE_KEYS.includes(word) || CONSTRAINT_KEYS.includes(word));
  return first && EXAMPLE_KEYS.includes(first) ? "examples" : "constraints";
}

// "for the first test", "for the 2nd case": a tail a qualifying heading may carry.
const ORDINAL_TAIL =
  /\s+for\s+the\s+(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|last|\d+(?:st|nd|rd|th)?)\s+(?:test|case|example|sample)s?\s*$/i;

/** sectionKind, plus headings with a descriptive tail (V17): "Time Limit: 2
 *  seconds", "Sample 1 - small case", "Constraints - Easy Version", "Sample
 *  Input for the first test". The head before the first colon, comma or spaced dash
 *  (hyphen, en or em dash) decides whatever the tail says, so a head that
 *  does not qualify ("Speed Limits: Part 2", "Sorting - Sample Sort") still
 *  opens nothing. */
function headingKind(text: string, words: string[]): "examples" | "constraints" | null {
  const kind = sectionKind(words);
  if (kind) return kind;
  // Whitespace runs collapsed first, so the separator and tail patterns below
  // never rescan a long run of spaces (review round 4: 50,000 spaces took 10 s).
  const flat = text.replace(/\s+/g, " ");
  const head = flat.split(/[:,]|\s[-\u2013\u2014]\s/)[0].replace(ORDINAL_TAIL, "");
  return head === flat ? null : sectionKind(headingWords(head));
}

/** "Explanation", "Walkthrough": no keyword, but part of the samples. */
function isExplanation(words: string[]): boolean {
  return (
    words.some((word) => EXPLANATION_WORDS.includes(word)) &&
    words.every((word) => EXAMPLE_WORDS.has(word))
  );
}

export function getAvailableProblemTabs(
  sections: Record<ProblemSectionKey, string>
): ProblemSectionKey[] {
  return (["statement", "examples", "constraints"] as const).filter(
    (key) => key === "statement" || sections[key].trim().length > 0
  );
}
