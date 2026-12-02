import { resolveAssistantImageURL } from "./assistant-image-policy.ts";

/*
 * Assistant answers use a deliberately tiny format, read the same way by the
 * API's 15-line code check (docs_assistant._split_code): a line of exactly
 * ``` plus an optional language opens a code block, a line of exactly ``` ends
 * it, and an unclosed block runs to the end. Everything else is text with
 * `inline code`, **bold**, "- " bullets and server-approved images. No other
 * Markdown is interpreted, so nothing can become a code block the API did not
 * count.
 */
const FENCE_OPEN = /^```([\w+.-]*)[ \t]*$/;
const FENCE_CLOSE = /^```[ \t]*$/;
const BULLET = /^[-*] +/;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const prose = (value: string) =>
  escapeHtml(value).replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");

const IMAGE = /!\[([^\]\n]*)\]\(([^()\s]+)\)/g;

function inline(text: string, referenceURL: string | null, approvedImages: readonly string[]) {
  return text
    .split(/(`[^`\n]+`)/)
    .map((part) => {
      if (/^`[^`\n]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      let out = "";
      let last = 0;
      for (const match of part.matchAll(IMAGE)) {
        const [whole, alt, source] = match;
        const href = resolveAssistantImageURL(source, referenceURL, approvedImages);
        out += prose(part.slice(last, match.index));
        // An image the API did not approve shows its description, never a request.
        out += href
          ? `<img src="${escapeHtml(href)}" alt="${escapeHtml(alt)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">`
          : escapeHtml(alt || "[image]");
        last = match.index + whole.length;
      }
      return out + prose(part.slice(last));
    })
    .join("");
}

export function assistantMarkdownToHtml(
  md: string,
  referenceURL: string | null = null,
  approvedImages: readonly string[] = []
): string {
  const html: string[] = [];
  let code: { lang: string; lines: string[] } | null = null;
  let paragraph: string[] = [];
  let bullets: string[] = [];
  const text = (line: string) => inline(line, referenceURL, approvedImages);
  const flush = () => {
    if (paragraph.length) html.push(`<p>${paragraph.map(text).join("<br>")}</p>`);
    if (bullets.length) html.push(`<ul>${bullets.map((b) => `<li>${text(b)}</li>`).join("")}</ul>`);
    paragraph = [];
    bullets = [];
  };
  const closeCode = () => {
    if (!code) return;
    const cls = code.lang ? ` class="language-${escapeHtml(code.lang)}"` : "";
    html.push(`<pre><code${cls}>${escapeHtml(code.lines.join("\n"))}</code></pre>`);
    code = null;
  };
  for (const line of md.replace(/\r\n?/g, "\n").split("\n")) {
    if (code) {
      if (FENCE_CLOSE.test(line)) closeCode();
      else code.lines.push(line);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      flush();
      code = { lang: open[1], lines: [] };
    } else if (!line.trim()) {
      flush();
    } else if (BULLET.test(line)) {
      if (paragraph.length) flush();
      bullets.push(line.replace(BULLET, ""));
    } else {
      if (bullets.length) flush();
      paragraph.push(line);
    }
  }
  closeCode();
  flush();
  return html.join("");
}
