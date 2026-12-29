/**
 * Shaping what a candidate types into the sign-in fields, as they type it.
 *
 * Separate from the component because it is the part worth testing: someone is
 * transcribing or pasting under time pressure, about to sit an exam, and every
 * way the field can fight them is a support ticket during a live contest.
 *
 * Accept documented presentation differences without deleting meaningful
 * characters from an identity. Invalid input stays visible for correction.
 */

/** Optional suffix accepted when a candidate pastes their full login handle. */
export const HANDLE_SUFFIX = "@access";

/**
 * A handle, e.g. `ayush.s-kqmwd`.
 *
 * Lowercase, because handles are stored lowercase, the previous formatter
 * upper-cased for `AMS-7K3M-QR9T`, which for a handle matches nothing at all.
 *
 * Strip only the documented full-handle suffixes, and what cannot be seen at the
 * ends (`trimUnseen`): neither can name another person. Keep internal whitespace,
 * punctuation, unknown domains and overlong input visible: deleting them can
 * turn a typo into another participant's valid identity. The server remains
 * responsible for rejecting an unrecognised ID.
 */
export function formatHandle(raw: string): string {
  return trimUnseen(trimUnseen(raw).replace(/@access(?:\.amsaccess\.com)?$/i, "")).toLowerCase();
}

/** Without the spaces and the invisible characters at both ends, which mail and
 * chat programs copy along: zero width spaces, direction marks, soft hyphens. */
export function trimUnseen(text: string): string {
  return text.replace(/^[\s\p{Cf}]+/u, "").replace(/[\s\p{Cf}]+$/u, "");
}

/** Where the text cursor belongs in `formatHandle(raw)` when it stands at `caret` in `raw`. */
export function handleCaret(raw: string, caret: number): number {
  return formatHandle(`${raw.slice(0, caret)}.`).length - 1;
}

/** `XXXX-XXXX-XXXX`, hyphens included. */
export const PASSWORD_LENGTH = 14;

const ISSUED_PASSWORD = /(?:^|[^A-Z0-9-])([A-Z0-9]{4}(?:-[A-Z0-9]{4}){2})(?![A-Z0-9-])/;
const LABELLED_PASSWORD = /^\s*PASSWORD\s*:\s*([A-Z0-9]{12})(?![A-Z0-9-])/m;

/** The whole password in a text such as `Password: XXXX-XXXX-XXXX`, or null.
 * Mail and word processors swap the hyphens for other dashes. */
export function issuedPassword(text: string): string | null {
  const plain = text.toUpperCase().replace(/[\u2010-\u2015\u2212]/g, "-");
  const found = ISSUED_PASSWORD.exec(plain) ?? LABELLED_PASSWORD.exec(plain);
  return found && inGroups(found[1]);
}

/** `XXXX-XXXX-XXXX`. Unchanged: the server still issues this format, and a
 * field that reshaped it into something else would reject every real password.
 *
 * Anything past twelve characters is dropped rather than
 * sent for the server to reject with a message that would not say which
 * character was extra. */
export function formatPassword(raw: string): string {
  return issuedPassword(raw) ?? inGroups(raw);
}

/**
 * The same for `formatPassword(raw)`: behind as many letters as before. A hyphen that
 * the Delete key took away comes back, and the cursor passes it instead.
 */
export function passwordCaret(raw: string, caret: number, forwards = false): number {
  const letters = inGroups(raw.slice(0, caret)).replace(/-/g, "").length;
  const hyphens = forwards ? Math.floor(letters / 4) : Math.max(0, Math.ceil(letters / 4) - 1);
  return Math.min(letters + hyphens, PASSWORD_LENGTH);
}

function inGroups(raw: string): string {
  const body = raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const groups: string[] = [];
  for (let index = 0; index < body.length && groups.length < 3; index += 4) {
    groups.push(body.slice(index, index + 4));
  }
  return groups.join("-");
}
