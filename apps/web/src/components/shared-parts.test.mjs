import assert from "node:assert/strict";
import { test } from "node:test";
import { livePage } from "../lib/live-component.mjs";

// The parts that more than one screen uses. Each screen used to have its own copy, a
// little different from the next one.

const text = (node) =>
  [node]
    .flat(Infinity)
    .map((one) => (one?.props ? text(one.props.children) : typeof one === "string" ? one : ""))
    .join("");

const part = (name, component, props) => {
  const page = livePage({
    "lucide-react": new Proxy({}, { get: (_, key) => String(key) }),
    "@/lib/verdict": blank().load("lib/verdict.ts"),
  });
  page.draw(page.jsx(page.load(name)[component], props));
  return page.nodes();
};
const blank = () => livePage();

test("a verdict is as large as the text around it, in the same font", () => {
  for (const variant of ["full", "chip"])
    for (const code of ["AC", "WA", "RUNNING", "SOMETHING_NEW"]) {
      const [badge] = part("lib/VerdictBadge.tsx", "VerdictBadge", { code, variant, reveal: true });
      assert.equal(badge.props.style.fontSize, "var(--font-size-sm)", `${variant} ${code}`);
      assert.equal(badge.props.style.fontFamily, undefined);
      assert.equal(badge.props.role, "img");
      const [icon] = blank().nodes(badge.props.children);
      assert.equal(Boolean(icon.props.style), code === "RUNNING", "only a wait turns round");
      if (code === "RUNNING") assert.equal(badge.props.style.animation, undefined);
      if (code === "AC" || code === "WA")
        assert.match(badge.props.style.animation, /^verdict-reveal/);
    }
});
