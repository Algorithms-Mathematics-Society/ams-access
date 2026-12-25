/**
 * The one form of an event for staff.
 *
 * Staff see `kind`, `detail` and whether there is a picture. So `detail` is one
 * plain sentence for people, then a tail with the fields the staff site reads:
 * `Sentence. [ams1 id=... episode=... state=start ...]`. The tail is built from
 * `evidence` and from nothing else, so the two cannot differ.
 *
 * The desktop side has the same function in Rust (`program_watch/event.rs`, with
 * the rules in words). Both are tested with its `testdata/event-contract.json`;
 * a change starts there.
 */
export type Severity = "info" | "warning" | "critical";
export type Evidence = Record<string, unknown>;

/** The kinds this contract brought. Older ones use some names differently, so
 * their tail has only the fields that every event has. */
const KINDS = new Set(
  (
    "program_open program_in_front unknown_window_over_exam window_hidden_from_capture " +
    "program_with_false_name other_account_signed_in check_unavailable check_coverage " +
    "exam_app_started connection_gap"
  ).split(" ")
);
const COMMON_FIELDS = "id episode state at clock run seconds".split(" ");
const ALL_FIELDS = COMMON_FIELDS.concat(
  (
    "program key publisher signature category made_to_hide place phase action tries ended_by " +
    "times shown_name over_exam hidden_from_capture click_through covers check reason checks final version os " +
    "os_version display previous away held"
  ).split(" ")
);
const DETAIL_CHARS = 1000;
const TAIL_CHARS = 900;

/** The database refuses some control characters, and with one the whole batch. */
const cleanText = (text: string): string =>
  text
    .replace(/[\t\n\r]/g, " ")
    // Also the marks that turn the reading direction around.
    .replace(/[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "")
    // Half of a pair: nothing after this can write it.
    .replace(/\p{Cs}/gu, "\uFFFD");

function clean(value: unknown): unknown {
  if (typeof value === "string") return cleanText(value);
  if (Array.isArray(value)) return value.map(clean);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, inner]) => inner !== undefined)
        .map(([name, inner]) => [name, clean(inner)])
    );
  return value;
}

const written = (text: string): string =>
  encodeURIComponent(text)
    .replace(/%(?:3A|2F|2C|2B)/g, decodeURIComponent)
    .replace(/[!'()*~]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);

function shorten(field: string, text: string): string {
  const [most, room] = field === "checks" ? [Infinity, 440] : [64, 150];
  let short = "";
  let used = 0;
  let count = 0;
  for (const sign of text) {
    used += written(sign).length;
    if (++count > most || used > room) {
      const comma = field === "checks" ? short.lastIndexOf(",") : -1;
      return comma < 0 ? short : short.slice(0, comma);
    }
    short += sign;
  }
  return short;
}

/** The text staff read, and the evidence it was made from, cleaned. */
export function finishEvent(
  kind: string,
  sentence: string,
  evidence: Evidence
): { detail: string; evidence: Evidence } {
  const facts = { ...(clean(evidence) as Evidence), v: 1 } as Evidence;
  let tail = "[ams1";
  for (const field of KINDS.has(kind) ? ALL_FIELDS : COMMON_FIELDS) {
    let value = facts[field];
    if (typeof value === "string") value = facts[field] = shorten(field, value);
    else if (typeof value === "number" && Number.isFinite(value)) value = Math.round(value);
    else if (typeof value === "boolean") value = value ? "yes" : "no";
    else continue;
    const text = String(value);
    if (!text.trim()) continue;
    const part = ` ${field}=${written(text)}`;
    if (tail.length + part.length + 1 <= TAIL_CHARS) tail += part;
  }
  tail += "]";
  const signs = [...cleanText(sentence).replace(/\[/g, "(").replace(/\]/g, ")")];
  const room = DETAIL_CHARS - 1 - tail.length;
  const words = signs.length <= room ? signs : [...signs.slice(0, room - 3), "..."];
  return { detail: `${words.join("")} ${tail}`, evidence: facts };
}

/** `length` random hex characters. */
export function hexId(length: number): string {
  const bytes = new Uint8Array(length / 2);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes);
  else bytes.forEach((_, i) => (bytes[i] = Math.random() * 256));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export const isoSeconds = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;
