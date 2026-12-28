// Contrast uses emitted palette values and actual legacy aliases, not an old
// cream-palette ledger. Disabled text is excluded from ordinary text AA.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { value, rgba, composite, contrast, themeCss, css } from "./theme-test-tokens.mjs";

const surfaces = [
  "--color-background-body",
  "--color-background-card",
  "--color-background-surface",
  "--color-background-popover",
  "--color-background-muted",
];
const readable = [
  "--theme-text",
  "--text-dim",
  "--color-text-green",
  "--theme-error-text",
  "--color-text-yellow",
  "--theme-accent-text",
];
for (const mode of ["light", "dark"]) {
  for (const token of readable) {
    test(`${token} ${mode} text meets AA on every shared surface`, () => {
      for (const surface of surfaces) {
        const ratio = contrast(rgba(value(token, mode)), rgba(value(surface, mode)));
        assert(ratio >= 4.5, `${token} on ${surface} (${mode}) = ${ratio.toFixed(2)}:1 < 4.5`);
      }
    });
  }
  test(`${mode} primary and Submit text meet AA`, () => {
    for (const [fg, bg] of [
      ["--color-background-body", "--color-background-inverted"],
      ["--color-on-accent", "--color-accent"],
    ]) {
      const ratio = contrast(rgba(value(fg, mode)), rgba(value(bg, mode)));
      assert(ratio >= 4.5, `${fg} on ${bg} = ${ratio.toFixed(2)}:1`);
    }
  });
  test(`${mode} focus ring and success dot retain 3:1 graphical contrast`, () => {
    for (const token of ["--color-success", "--color-accent"]) {
      for (const surface of surfaces) {
        const ratio = contrast(rgba(value(token, mode)), rgba(value(surface, mode)));
        assert(ratio >= 3, `${token} on ${surface} (${mode}) = ${ratio.toFixed(2)}:1 < 3`);
      }
    }
  });
  test(`${mode} neutral surfaces and borders are achromatic; hover moves in readable direction`, () => {
    for (const token of [...surfaces, "--color-border-emphasized"]) {
      const channels = rgba(value(token, mode)).slice(0, 3);
      assert.equal(Math.max(...channels), Math.min(...channels), `${token} acquired a color cast`);
    }
    const bg = rgba(value("--color-background-body", mode));
    const hover = composite(rgba(value("--color-overlay-hover", mode)), bg);
    assert(
      mode === "light" ? hover[0] < bg[0] : hover[0] > bg[0],
      `${mode} hover has wrong polarity`
    );
  });
}

test("contrast guard rejects former unreadable status green and detects alpha compositing", () => {
  const bg = rgba("#eeeeee");
  assert(contrast(rgba("#4ade80"), bg) < 4.5);
  assert(contrast(rgba("#10b981"), bg) < 4.5);
  assert(contrast(rgba("#00000010"), rgba("#ffffff")) < 4.5);
  assert.equal(contrast(rgba("#000000"), rgba("#ffffff")), 21);
  assert(
    Math.abs(contrast(rgba("#777777"), rgba("#ffffff")) - 4.478089453577214) < 1e-10,
    "sRGB gamma must be 2.4"
  );
});

for (const mode of ["light", "dark"]) {
  test(`${mode} primary and Submit hover/active text meet AA`, () => {
    for (const variant of ["primary", "submit"]) {
      const foreground = rgba(
        value(variant === "primary" ? "--color-background-body" : "--color-on-accent", mode)
      );
      for (const state of ["hover", "active"]) {
        const rule = themeCss.match(
          new RegExp("\\.astryx-button\\." + variant + ":" + state + "\\s*\\{([^}]+)\\}")
        );
        assert.ok(rule, `Missing ${variant}:${state} theme rule`);
        const mix = rule[1].match(
          /background-color:\s*color-mix\(in srgb, var\((--[\w-]+)\), var\((--[\w-]+)\) ([\d.]+)%\)/
        );
        assert.ok(
          mix,
          `Update state contrast evaluation for ${variant}:${state} if its CSS color function changes`
        );
        const a = rgba(value(mix[1], mode)),
          b = rgba(value(mix[2], mode)),
          t = Number(mix[3]) / 100;
        const background = a
          .slice(0, 3)
          .map((c, i) => c * (1 - t) + b[i] * t)
          .concat(1);
        const ratio = contrast(foreground, background);
        assert(ratio >= 4.5, `${variant}:${state} (${mode}) = ${ratio.toFixed(2)}:1 < 4.5`);
      }
    }
  });
}

test("legacy inline solid action styles preserve on-accent pairing", () => {
  for (const [file, minimum] of [
    ["../app/home/page.tsx", 0],
    ["../app/home/components/ResolveModal.tsx", 0],
    ["../app/session/contest/client.tsx", 0],
    ["../app/session/contest/components/EditorPanel.tsx", 0],
  ]) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    const styles = [...source.matchAll(/style=\{\{([\s\S]*?)\}\}/g)].map((m) => m[1]);
    const solid = styles.filter(
      (style) =>
        /\bcolor:/.test(style) &&
        /background:\s*[^,]*(?:var\(--color-accent-(?:base|deep)\)|c\.accent)/.test(style)
    );
    assert(
      solid.length >= minimum,
      `Expected ${minimum} solid action foregrounds in ${file}, found ${solid.length}`
    );
    for (const style of solid)
      assert.match(
        style,
        /color:\s*[^\n]*var\(--color-on-accent\)/,
        `${file}: solid action has an unpaired foreground`
      );
  }
});

// Status Tokens (Home's StatusBadge: live is green, too early yellow, blocked red)
// put --color-text-<c> on --color-background-<c>, which is translucent in dark
// mode, so the pair is checked composited over every shared surface (V-11).
for (const mode of ["light", "dark"]) {
  test(`${mode} status Token text meets AA on its own tinted background`, () => {
    for (const color of ["green", "yellow", "red"]) {
      for (const surface of surfaces) {
        const bg = composite(
          rgba(value(`--color-background-${color}`, mode)),
          rgba(value(surface, mode))
        );
        const ratio = contrast(rgba(value(`--color-text-${color}`, mode)), bg);
        assert(
          ratio >= 4.5,
          `${color} Token on ${surface} (${mode}) = ${ratio.toFixed(2)}:1 < 4.5`
        );
      }
    }
  });
}
