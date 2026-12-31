/**
 * Writes light-dark(a, b) in a way that every web view of the app reads.
 *
 * Edge WebView2 118 to 122 and Safari 17.4 know @scope, so they use the theme
 * and not src/theme/fallback.css, but they do not know light-dark(): each such
 * colour is then missing. The pair becomes
 *   var(--mode-light, a) var(--mode-dark, b)
 * and each color-scheme sets one of the two names to nothing and the other to
 * its fallback. An engine that knows light-dark() shows the same colours.
 *
 * One difference: a custom property is settled where it is declared and not
 * where it is used. A part with its own color-scheme has to name its colours
 * itself, as [data-astryx-media] does.
 */
const LIGHT = "--mode-light";
const DARK = "--mode-dark";
const PAIR = /(?<![\w-])light-dark\(/i;

function end(value, start) {
  let depth = 1;
  let comma = -1;
  for (let i = start; i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")" && --depth === 0) return { close: i, comma };
    else if (value[i] === "," && depth === 1) {
      if (comma !== -1) return null;
      comma = i;
    }
  }
  return null;
}

function written(value, fail) {
  const found = PAIR.exec(value);
  if (!found) return value;
  const start = found.index + found[0].length;
  const { close, comma } = end(value, start) ?? {};
  if (!close || comma === -1) throw fail("light-dark() without two colours");
  const light = written(value.slice(start, comma).trim(), fail);
  const dark = written(value.slice(comma + 1, close).trim(), fail);
  const before = value.slice(0, found.index);
  return `${before}var(${LIGHT}, ${light}) var(${DARK}, ${dark})${written(value.slice(close + 1), fail)}`;
}

/** What the two names are set to: [light, dark]. */
const ON = "initial";
const OFF = " ";

function scheme(decl) {
  const words = decl.value.toLowerCase().split(/\s+/);
  if (words.length === 1 && (words[0] === "inherit" || words[0] === "unset"))
    return { now: ["inherit", "inherit"] };
  const light = words.includes("light") || words[0] === "normal" || words[0] === "initial";
  const dark = words.includes("dark");
  if (words.some((word) => !/^(light|dark|only|normal|initial)$/.test(word)) || !(light || dark))
    throw decl.error(`color-scheme: ${decl.value} is not known to scripts/postcss-light-dark.cjs`);
  if (light && dark) return { now: [ON, OFF], whenDark: [OFF, ON] };
  return { now: light ? [ON, OFF] : [OFF, ON] };
}

function names(decl, [light, dark]) {
  const name = (prop, value) =>
    decl.clone({
      prop,
      value,
      raws: { before: decl.raws.before, between: value === OFF ? ":" : ": " },
    });
  return [name(LIGHT, light), name(DARK, dark)];
}

module.exports = () => ({
  postcssPlugin: "ams-light-dark",
  Once(root, { AtRule }) {
    root.walkDecls((decl) => {
      if (PAIR.test(decl.value)) {
        decl.value = written(decl.value, (message) => decl.error(message));
        return;
      }
      if (decl.prop.toLowerCase() !== "color-scheme") return;
      const { now, whenDark } = scheme(decl);
      if (whenDark) {
        const rule = decl.parent.clone({ nodes: [] });
        rule.append(names(decl, whenDark));
        const media = new AtRule({ name: "media", params: "(prefers-color-scheme: dark)" });
        media.append(rule);
        decl.parent.after(media);
      }
      decl.after(names(decl, now));
    });
  },
});
module.exports.postcss = true;
