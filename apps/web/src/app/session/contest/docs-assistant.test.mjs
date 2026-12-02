import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_QUESTION_CHARS,
  MAX_QUESTION_WORDS,
  askErrorMessage,
  countWords,
  mergeDocsMessages,
} from "./docs-assistant.ts";
import { resolveAssistantImageURL } from "./components/assistant-image-policy.ts";
import { assistantMarkdownToHtml } from "./components/assistant-markdown.ts";

test("words are counted the way the server counts them", () => {
  assert.equal(countWords(""), 0);
  assert.equal(countWords("   \n "), 0);
  assert.equal(countWords("  how does\tstd::lower_bound\nwork  "), 4);
  assert.equal(countWords("word ".repeat(MAX_QUESTION_WORDS)), 200);
});

test("errors explain the limit, outage and rejected questions", () => {
  assert.match(
    askErrorMessage({ status: 429, detail: { retry_after: 61 } }),
    /Try again in 2 minutes/
  );
  assert.match(askErrorMessage({ status: 429, detail: { retry_after: 30 } }), /1 minute\./);
  assert.match(askErrorMessage({ status: 429 }), /Try again later/);
  assert.match(askErrorMessage({ status: 503 }), /unavailable/);
  assert.equal(
    askErrorMessage({ status: 422, message: "Value error, questions are limited to 200 words" }),
    "Value error, questions are limited to 200 words"
  );
  assert.match(askErrorMessage({ status: 500 }), /had a problem/);
  assert.doesNotMatch(askErrorMessage({ status: 500 }), /connection/);
  assert.match(askErrorMessage({ status: 0 }), /connection/);
  assert.equal(MAX_QUESTION_CHARS, 2000);
});

test("assistant images resolve only on the cited documentation origin", () => {
  const reference = "https://json.nlohmann.me/api/basic_json/parse/";
  assert.equal(resolveAssistantImageURL("../../../images/diagram.png", reference), null);
  const image = "https://json.nlohmann.me/images/diagram.png";
  assert.equal(
    resolveAssistantImageURL("../../../images/diagram.png", reference, [
      "../../../images/diagram.png",
    ]),
    image
  );
  assert.equal(resolveAssistantImageURL("../../../images/diagram.png", reference, []), null);
  assert.equal(
    resolveAssistantImageURL("https://json.nlohmann.me:443/images/diagram.png", reference, [
      "https://json.nlohmann.me:443/images/diagram.png",
    ]),
    image
  );
  assert.equal(
    resolveAssistantImageURL("../../../images/diagram.png", reference, [image]),
    null,
    "proof must exactly match the Markdown src before URL resolution"
  );
  const oddSource = "https://json.nlohmann.me:443?caption='diagram'";
  assert.equal(
    resolveAssistantImageURL(oddSource, reference, [oddSource]),
    new URL(oddSource).href
  );
  assert.equal(
    resolveAssistantImageURL("https://evil.example/tracker.png", reference, [
      "https://evil.example/tracker.png",
    ]),
    null
  );
  assert.equal(
    resolveAssistantImageURL("https://www.boost.org/figure.png", reference, [
      "https://www.boost.org/figure.png",
    ]),
    null
  );
  assert.equal(
    resolveAssistantImageURL("http://json.nlohmann.me/x.png", reference, [
      "http://json.nlohmann.me/x.png",
    ]),
    null
  );
  assert.equal(
    resolveAssistantImageURL("//evil.example/x.png", reference, ["https://evil.example/x.png"]),
    null
  );
  assert.equal(
    resolveAssistantImageURL("https://json.nlohmann.me:8443/x.png", reference, [
      "https://json.nlohmann.me:8443/x.png",
    ]),
    null
  );
  assert.equal(resolveAssistantImageURL("", reference), null);
  assert.equal(resolveAssistantImageURL("   ", reference), null);
  assert.equal(resolveAssistantImageURL("", null), null);
});

test("assistant renders only server-approved images on the cited origin", () => {
  const reference = "https://json.nlohmann.me/api/basic_json/parse/";
  const html = assistantMarkdownToHtml("![tree](/images/tree.png)", reference, [
    "/images/tree.png",
  ]);
  assert.match(html, /<img src="https:\/\/json\.nlohmann\.me\/images\/tree\.png" alt="tree"/);
  const unproved = assistantMarkdownToHtml("![tree](/images/tree.png)", reference, []);
  assert.doesNotMatch(unproved, /<img\b/);
  assert.match(unproved, /tree/);
  assert.doesNotMatch(assistantMarkdownToHtml("<img src=x onerror=alert(1)>"), /<img\b/);
});

test("assistant code blocks are exactly the API's fences; everything else stays text", () => {
  const sixteenLines = Array.from({ length: 16 }, (_, index) => `line${index}`).join("\n");
  const blocks = (markdown) =>
    [
      ...assistantMarkdownToHtml(markdown).matchAll(/<pre><code[^>]*>([\s\S]*?)<\/code><\/pre>/g),
    ].map((match) => match[1].split("\n").length);
  const fixtures = [
    ["backtick fence", "```cpp\nline\n```", [1]],
    ["CRLF fence", "```cpp\r\nline\r\n```", [1]],
    ["unclosed fence runs to the end", `\`\`\`cpp\n${sixteenLines}`, [16]],
    ["tilde fence is text", "~~~cpp\nline\n~~~", []],
    ["indented fence is text", " ```cpp\nline\n ```", []],
    ["list fence is text", "- ```cpp\n  line\n  ```", []],
    ["blockquote fence is text", "> ```cpp\n> line\n> ```", []],
    ["indented code is text", `    ${sixteenLines.replace(/\n/g, "\n    ")}`, []],
    ["tab code is text", "\tcode", []],
    ["comment cannot hide a fence", `<!--\n\`\`\`cpp\n-->\n\`\`\`\n${sixteenLines}`, [1]],
    ["link reference cannot absorb a fence", `[d]:\n\`\`\`cpp\nx\n\`\`\`\n${sixteenLines}`, [1]],
  ];
  for (const [label, markdown, lengths] of fixtures)
    assert.deepEqual(blocks(markdown), lengths, label);
  const html = assistantMarkdownToHtml("Use **find**: `std::find`\n- one\n- two");
  assert.match(html, /<strong>find<\/strong>/);
  assert.match(html, /<code>std::find<\/code>/);
  assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(
    assistantMarkdownToHtml("<script>alert(1)</script> **<b>x</b>**"),
    /^<p>&lt;script&gt;alert\(1\)&lt;\/script&gt; <strong>&lt;b&gt;x&lt;\/b&gt;<\/strong><\/p>$/
  );
});

const older = { exchange_uid: "older", asked_at: "server-older" };
const fresh = { exchange_uid: "fresh", asked_at: "client-fresh" };
const savedFresh = { ...fresh, asked_at: "server-fresh" };

test("late history cannot remove an answer already shown by Send", () => {
  const shown = mergeDocsMessages([], [fresh]);
  assert.deepEqual(mergeDocsMessages([older], shown), [older, fresh]);
});

test("a response to Send appends after earlier history", () => {
  const shown = mergeDocsMessages([older], []);
  assert.deepEqual(mergeDocsMessages(shown, [fresh]), [older, fresh]);
});

test("overlapping history and Send responses keep one canonical row in either order", () => {
  const history = [older, savedFresh];
  const afterSendFirst = mergeDocsMessages(history, mergeDocsMessages([], [fresh]));
  const afterHistoryFirst = mergeDocsMessages(mergeDocsMessages(history, []), [fresh]);
  assert.deepEqual(afterSendFirst, history);
  assert.deepEqual(afterHistoryFirst, history);
});
