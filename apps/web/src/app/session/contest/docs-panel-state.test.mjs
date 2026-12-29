import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");

// Closing the reference used to unmount it, which threw away the book, the
// page, the search, the result you were on and the scroll position. Every
// trip back to the editor cost a contestant their whole lookup and they
// began again from the home page. These pin the fix: the panels stay
// mounted and hidden, and while hidden they behave as if they were gone.

test("the reference panel is hidden rather than unmounted when it is closed", () => {
  const client = read("./client.tsx");
  // Mounted off a latch that only ever turns on, so state survives a close.
  assert.match(client, /const \[referenceMounted, setReferenceMounted\] = useState\(false\)/);
  assert.match(client, /if \(referenceOpen\) setReferenceMounted\(true\)/);
  assert.match(client, /\{referenceMounted && \(/);
  // And it is hidden, not removed, which is what preserves the scroll.
  assert.match(client, /display: referenceOpen \? undefined : "none"/);
  assert.match(client, /<ReferencePanel onClose=\{closeReference\} hidden=\{!referenceOpen\} \/>/);
  // The old shape must not come back.
  assert.doesNotMatch(client, /\{referenceOpen && \(\s*<VStack/);
});

test("the assistant panel is hidden rather than unmounted when it is closed", () => {
  const client = read("./client.tsx");
  assert.match(client, /const \[assistantMounted, setAssistantMounted\] = useState\(false\)/);
  assert.match(client, /if \(assistantOpen\) setAssistantMounted\(true\)/);
  assert.match(client, /\{assistantMounted && \(/);
  assert.match(client, /hidden=\{!assistantOpen\}/);
});

test("a hidden reference panel owns neither Escape nor the focus", () => {
  const panel = read("./components/ReferencePanel.tsx");
  assert.match(panel, /hidden\?: boolean;/);
  // Escape ownership is global: holding it offscreen would swallow the key
  // while somebody is typing code.
  const escape = panel.slice(panel.indexOf("acquireOrdinaryEscape") - 400);
  assert.match(
    escape,
    /if \(hidden\) return;\s*\n\s*const releaseEscape = acquireOrdinaryEscape\(\)/
  );
  assert.match(panel, /window\.addEventListener\("keydown", key, true\)/);
  // Both effects have to re-run when visibility flips, or the gate sticks.
  assert.match(panel, /\}, \[hidden\]\);/);
  // Focusing the search box must not pull focus out of the editor.
  assert.match(panel, /if \(hidden\) return;\s*\n\s*inputRef\.current\?\.focus\(\);/);
});

test("a hidden assistant panel owns neither Escape nor the focus", () => {
  const panel = read("./components/AssistantPanel.tsx");
  assert.match(panel, /hidden\?: boolean;/);
  assert.match(panel, /function ContestAssistantPanel\(\{[^}]*hidden = false[^}]*\}/);
  assert.match(
    panel,
    /if \(hidden\) return;\s*\n\s*const releaseEscape = acquireOrdinaryEscape\(\)/
  );
  assert.match(panel, /if \(hidden \|\| sending \|\| !refocus\.current\) return;/);
  assert.match(panel, /display: hidden \? "none" : undefined/);
});

test("the reference panel keeps one state for every book, so boost and json persist too", () => {
  const panel = read("./components/ReferencePanel.tsx");
  // One panel holds the book, the page and the search, so preserving the
  // panel preserves all three references and not only cppreference.
  assert.match(panel, /const \[book, setBook\] = useState<"cpp" \| LibraryReference>/);
  assert.match(panel, /const \[path, setPath\] = useState\(HOME_PAGE\)/);
  assert.match(panel, /const \[query, setQuery\] = useState\(""\)/);
  assert.match(panel, /const \[hits, setHits\] = useState<Hit\[\]>\(\[\]\)/);
});

test("closing the assistant gives Escape back to the lock, opening it takes it again", () => {
  const panel = read("./components/AssistantPanel.tsx");
  assert.match(panel, /releaseEscape\(\);\s*\};\s*\}, \[hidden\]\);/);
});

test("typing a question does not draw the earlier answers again", () => {
  const panel = read("./components/AssistantPanel.tsx");
  assert.match(panel, /const Exchange = memo\(function Exchange\(/);
  assert.match(panel, /<Exchange key=\{message\.exchange_uid\} message=\{message\} \/>/);
});
