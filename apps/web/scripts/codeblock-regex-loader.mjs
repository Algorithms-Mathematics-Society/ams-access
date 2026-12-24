/**
 * Webpack loader for one file: the CodeBlock tokenizer of @astryxdesign/core.
 *
 * It holds a regular expression literal with a lookbehind. WebKit before 16.4
 * (macOS 12, and macOS 13 before 13.3) cannot read that literal, so it refuses
 * the whole file: Home and the contest never started there. Built at run time
 * instead, the same expression works everywhere else, and an old engine only
 * loses the colour of `->name` and `::name` in highlighted C++.
 */
const LITERAL = String.raw`/(?<=->|::)\b[a-zA-Z_][\w]*\b/`;
const NEVER = "/(?!)/";

export function withoutLookbehindLiteral(source) {
  const parts = source.split(LITERAL);
  if (parts.length < 2) {
    throw new Error("CodeBlock tokenizer changed: review scripts/codeblock-regex-loader.mjs");
  }
  const pattern = JSON.stringify(LITERAL.slice(1, -1));
  return parts.join(
    `(() => { try { return new RegExp(${pattern}); } catch { return ${NEVER}; } })()`
  );
}

export default function loader(source) {
  return withoutLookbehindLiteral(source);
}
