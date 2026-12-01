/** Split an assistant answer into prose and code.
 *
 * The answer arrives as one string. Rendering it as a single pre-wrapped
 * paragraph put C++ in the same face and colour as the sentence explaining it,
 * which is the hardest form to read under exam pressure and the one most
 * likely to be copied wrong.
 *
 * This is deliberately not a Markdown parser. The answer is shown to a
 * candidate inside a lockdown, so the only constructs recognised are the two
 * that carry code: a fenced block and an inline span. Everything else stays
 * literal text — a stray asterisk is an asterisk, not emphasis.
 */
export type AnswerSegment =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string; language: string };
/** Long enough for any answer worth reading; past it the tail is kept as text. */
const MAX_SEGMENTS = 64;
const DEFAULT_LANGUAGE = "cpp";
/** Only languages the answer can plausibly be about; anything else highlights
 *  as C++ rather than letting an arbitrary string reach the highlighter. */
const LANGUAGES = new Set(["cpp", "c", "cmake", "bash", "sh", "text", "json", "yaml", "python"]);
const FENCE = /^[ \t]*(?:```|~~~)[ \t]*([A-Za-z0-9+#-]*)[ \t]*$/;

function language(tag: string): string {
  const name = tag.toLowerCase();
  if (name === "c++" || name === "cxx" || name === "cc") return "cpp";
  if (name === "shell" || name === "console") return "bash";
  return LANGUAGES.has(name) ? name : DEFAULT_LANGUAGE;
}
/** Trailing blank lines inside a fence are the model's formatting, not code. */
const trim = (lines: string[]) => {
  while (lines.length && !lines[0].trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  return lines.join("\n");
};

export function splitAnswer(answer: string): AnswerSegment[] {
  const segments: AnswerSegment[] = [];
  const push = (segment: AnswerSegment) => {
    if (segment.kind === "text") {
      // Blank lines around a fence are its spacing, not part of the sentence.
      const value = trim(segment.value.split("\n"));
      if (!value) return;
      segment = { kind: "text", value };
    }
    const last = segments[segments.length - 1];
    // Consecutive prose merges rather than producing empty paragraphs.
    if (segment.kind === "text" && last?.kind === "text") last.value += `\n${segment.value}`;
    else segments.push(segment);
  };
  const lines = answer.split("\n");
  let prose: string[] = [];
  let code: string[] | null = null;
  let fence = DEFAULT_LANGUAGE;
  for (const line of lines) {
    const match = FENCE.exec(line);
    if (match && segments.length < MAX_SEGMENTS) {
      if (code === null) {
        push({ kind: "text", value: prose.join("\n") });
        prose = [];
        code = [];
        fence = language(match[1]);
      } else {
        const value = trim(code);
        if (value) push({ kind: "code", value, language: fence });
        code = null;
      }
      continue;
    }
    (code ?? prose).push(line);
  }
  // An answer cut off mid-fence still shows the code it did send.
  if (code !== null) {
    const value = trim(code);
    if (value) push({ kind: "code", value, language: fence });
  }
  push({ kind: "text", value: prose.join("\n") });
  return segments;
}
/** Split one prose segment on inline `code` spans.
 *
 * Odd runs are code. An unclosed backtick leaves the rest as text, so a lone
 * tick in a sentence never swallows the paragraph.
 */
export function splitInline(text: string): { code: boolean; value: string }[] {
  const parts = text.split("`");
  if (parts.length < 3) return [{ code: false, value: text }];
  const out: { code: boolean; value: string }[] = [];
  const closed = parts.length % 2 === 1;
  parts.forEach((value, index) => {
    const code = index % 2 === 1 && (closed || index < parts.length - 1);
    if (!value) return;
    const last = out[out.length - 1];
    if (last && last.code === code) last.value += code ? value : `\`${value}`;
    else out.push({ code, value });
  });
  return out.length ? out : [{ code: false, value: text }];
}
