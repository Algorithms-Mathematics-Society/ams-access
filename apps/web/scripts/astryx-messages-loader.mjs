/**
 * Webpack loader for the message catalogue of @astryxdesign/core. It carries a
 * note for translators beside each text; only `defaultMessage` is ever read, so
 * the notes stay out of the build (29 KiB on every screen).
 */
export function withoutTranslatorNotes(source) {
  const entries = Object.entries(JSON.parse(source));
  if (!entries.length || entries.some(([, entry]) => typeof entry.defaultMessage !== "string")) {
    throw new Error("Astryx message catalogue changed: review scripts/astryx-messages-loader.mjs");
  }
  return JSON.stringify(
    Object.fromEntries(entries.map(([key, { defaultMessage }]) => [key, { defaultMessage }]))
  );
}

export default function loader(source) {
  return withoutTranslatorNotes(source);
}
