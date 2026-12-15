/**
 * What a problem is called on screen.
 *
 * The organiser's label is the name: it is what the Attempts tab, the Judge
 * panel and every API call use, and what an announcement ("a correction to
 * problem B") refers to. ams-api takes it as free text of 1 to 8 characters
 * and orders problems by a separate `position`, so the place a problem sits
 * in the list says nothing about its label. Lettering by position put two
 * different names for one problem on the same screen.
 */

/** A to Z, then AA, AB and so on, for a zero-based position. Only for a
 *  question that came with no server label. */
export function positionLetters(position: number): string {
  let n = Number.isFinite(position) ? Math.max(0, Math.floor(position)) : 0;
  let letters = "";
  do {
    letters = String.fromCharCode(65 + (n % 26)) + letters;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return letters;
}

/** The server's label when there is one, the position's letters otherwise. */
export function problemLetter(
  question: { label?: unknown } | null | undefined,
  position: number
): string {
  const label = question?.label;
  return (typeof label === "string" && label.trim()) || positionLetters(position);
}

/** The title without a leading copy of the label ("P1. Paths" under label
 *  "P1" shows as "Paths"), so the rail does not name the problem twice. */
export function titleWithoutLabel(title: string, label: string): string {
  if (!label || !title.startsWith(label)) return title;
  const rest = title.slice(label.length);
  // "A. Sum" strips; "A.I. Ethics" is a title that starts with the letter.
  return /^[.):](?:\s|$)/.test(rest) ? rest.slice(1).trimStart() : title;
}
