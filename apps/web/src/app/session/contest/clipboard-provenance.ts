/**
 * What the candidate copied inside the exam, so that they can paste it again.
 *
 * It is theirs for the whole session, also after the page loaded again. Only a
 * fingerprint of each text is kept, never the text: its length and a hash that
 * starts from a number of this session. Line ends and outer spaces do not count,
 * because systems change them on the way through the clipboard.
 */
const KEY = "ams_own_copies";
/** Far more than anybody copies; the one used longest ago goes first. */
export const MAX_COPIES = 500;

type Store = Pick<Storage, "getItem" | "setItem">;
type Kept = { session: string; salt: [number, number]; copies: string[] };

let store: Store | null = null;
let kept: Kept = fresh("");
/** Pages of the reference that something was copied from, without spaces. */
let pages: string[] = [];
/** Copies from program output and input fields: fingerprints, as above. */
let outputs: string[] = [];

function fresh(session: string): Kept {
  const [a, b] = crypto.getRandomValues(new Uint32Array(2));
  return { session, salt: [a, b], copies: [] };
}

function isKept(value: unknown, session: string): value is Kept {
  const it = value as Kept | null;
  return (
    it?.session === session &&
    Array.isArray(it.salt) &&
    it.salt.length === 2 &&
    it.salt.every(Number.isInteger) &&
    Array.isArray(it.copies)
  );
}

/** cyrb53: 53 bits, and the paste handler cannot wait for `crypto.subtle`. */
function hash(text: string, seed: number): string {
  let a = 0xdeadbeef ^ seed;
  let b = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    a = Math.imul(a ^ unit, 2654435761);
    b = Math.imul(b ^ unit, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

function fingerprint(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n");
  // Nothing but spaces is compared as it is.
  const own = lines.trim() || lines;
  return [own.length.toString(36), ...kept.salt.map((seed) => hash(own, seed))].join(".");
}

/** The room knows its session. Copies of another one do not count here. */
export function openAllowedClipboard(session: string, storage: Store | null): void {
  store = storage;
  kept = fresh(session);
  pages = [];
  outputs = [];
  try {
    const before: unknown = JSON.parse(store?.getItem(KEY) ?? "null");
    if (isKept(before, session)) kept = before;
  } catch {
    // It starts empty.
  }
}

/** The room is left. The same session finds its copies again. */
export function resetAllowedClipboard(): void {
  store = null;
  kept = fresh("");
  pages = [];
  outputs = [];
}

export function registerAllowedClipboard(text: string): void {
  if (!text) return;
  const mark = fingerprint(text);
  if (kept.copies.at(-1) === mark) return;
  kept.copies = [...kept.copies.filter((other) => other !== mark), mark].slice(-MAX_COPIES);
  try {
    store?.setItem(KEY, JSON.stringify(kept));
  } catch {
    // A full disk: they count until the page loads again.
  }
}

export function isAllowedClipboard(text: string): boolean {
  if (!text) return false;
  if (kept.copies.includes(fingerprint(text))) return true;
  const part = squeeze(text);
  if (!part || !pages.some((page) => page.includes(part))) return false;
  registerAllowedClipboard(text);
  return true;
}

function squeeze(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

/**
 * Something was copied from a page of the reference that comes with the app. The
 * page lies in a shadow root, and older web views do not say which part of it is
 * selected. So the page is remembered, and a paste is allowed if it is in there.
 */
export function copyFromReference(page: string | null | undefined): void {
  const text = squeeze(page ?? "");
  if (text) pages = [...pages.filter((other) => other !== text), text].slice(-5);
}

/**
 * Something was copied or dragged from the output or an input field of the test panel. It may
 * have come from outside before, so it is still kept out of the editor. But staff
 * are told where it was copied.
 */
export function copyFromOutput(target: EventTarget | null, selection: Selection | null): void {
  const field = target as Partial<HTMLTextAreaElement> | null;
  const text =
    typeof field?.value === "string"
      ? field.value.slice(field.selectionStart ?? 0, field.selectionEnd ?? undefined)
      : selection?.toString();
  registerOutput(text ?? "");
}

export function registerOutput(text: string): void {
  if (text) outputs = [...outputs, fingerprint(text)].slice(-MAX_COPIES);
}

export function isFromOutput(text: string): boolean {
  return outputs.includes(fingerprint(text));
}

/** What is selected in `pane`. A selection that reaches out of it is not only its text. */
function selectedIn(pane: Node, selection: Selection | null): string {
  const text = selection?.toString();
  if (!selection || !text) return "";
  for (let i = 0; i < selection.rangeCount; i++)
    if (!pane.contains(selection.getRangeAt(i).commonAncestorContainer)) return "";
  return text;
}

/** Text selected in the problem, an announcement or the contest's sheet. The clipboard gets exactly what is remembered. */
export function copyFromProblem(
  event: { clipboardData: DataTransfer; preventDefault(): void; currentTarget: Node },
  selection: Selection | null
): void {
  const text = selectedIn(event.currentTarget, selection);
  if (!text) return;
  event.clipboardData.setData("text/plain", text);
  event.preventDefault();
  registerAllowedClipboard(text);
}

/** The same with the mouse. Without selected text it is a link or a picture, whose
 * address nobody wants in the code: it stays where it is. */
export function dragFromProblem(
  event: { dataTransfer: DataTransfer; preventDefault(): void; currentTarget: Node },
  selection: Selection | null
): void {
  const text = selectedIn(event.currentTarget, selection);
  if (text) {
    event.dataTransfer.setData("text/plain", text);
    registerAllowedClipboard(text);
  } else if (!selection?.toString()) event.preventDefault();
}
