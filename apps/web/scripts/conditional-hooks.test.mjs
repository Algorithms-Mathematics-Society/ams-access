import test from "node:test";
import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { conditionalHooks, scanFile } from "./conditional-hooks.mjs";

const find = (source) => conditionalHooks("x.tsx", source);

test("no component calls a hook on only some renders", () => {
  const files = globSync("src/**/*.{ts,tsx}", { cwd: process.cwd() }).filter(
    (file) => !/\.test\./.test(file)
  );
  assert.ok(files.length > 100, "the glob must actually reach the app");
  const findings = files.flatMap((file) =>
    scanFile(file).map((f) => `${file}:${f.line} ${f.scope} calls ${f.hook} ${f.why}`)
  );
  assert.deepEqual(
    findings,
    [],
    "React counts hooks by call order; a hook that runs on some renders only throws " +
      "'rendered more hooks than during the previous render', which reaches a candidate " +
      "as a blank 'Something went wrong'. Move the hook above every early return."
  );
});

test("the shapes that actually shipped are caught", () => {
  // Exactly the 5.2.0 team-lobby crash: the board arrives after mount, so the
  // first render returned early and the next one called one hook more.
  const afterReturn = find(`
    function Widget({ team }) {
      const [n, setN] = useState(null);
      if (!team) return <p>none</p>;
      useEffect(() => setN(1), [team]);
      return <p>{n}</p>;
    }
  `);
  assert.equal(afterReturn.length, 1);
  assert.match(afterReturn[0].why, /after an early return/);
  assert.equal(afterReturn[0].hook, "useEffect");

  assert.equal(
    find(`function W({ a }) { if (a) { useEffect(() => {}); } return null; }`).length,
    1
  );
  assert.equal(
    find(`function W({ a }) { const v = a && useMemo(() => 1, []); return v; }`).length,
    1
  );
  assert.equal(
    find(`function W({ a }) { const v = a ? useMemo(() => 1, []) : 0; return v; }`).length,
    1
  );
  assert.equal(
    find(`function W({ xs }) { for (const x of xs) useEffect(() => {}); return null; }`).length,
    1
  );
  // The right of && only runs when the left is truthy, so it is conditional;
  // the left is not. Both halves of that distinction matter.
  assert.equal(find(`function W() { return useA() && useB(); }`).length, 1);
  // A custom hook is held to the same order, and is found inside a component.
  assert.equal(
    find(`function useThing(a) { if (a) return 1; useEffect(() => {}); return 2; }`).length,
    1
  );
});

test("code that is actually unconditional is left alone", () => {
  // The left of ?? / && / || always runs; so does an `if`'s own test.
  assert.deepEqual(find(`function W() { return useRoute() ?? "/"; }`), []);
  assert.deepEqual(find(`function W() { if (useFlag()) return null; return <p />; }`), []);
  assert.deepEqual(find(`function W() { const v = useFlag() ? 1 : 2; return v; }`), []);
  // Hooks above every early return are the shape we want people to write.
  assert.deepEqual(
    find(`
      function W({ team }) {
        const [n] = useState(0);
        useEffect(() => {}, [team]);
        if (!team) return null;
        return <p>{n}</p>;
      }
    `),
    []
  );
  // A hook name inside an ordinary callback is that callback's problem, and
  // React never runs it in the component's order.
  assert.deepEqual(find(`function W() { const f = (a) => { if (a) useThing(); }; return f; }`), []);
  // Not a component and not a hook: no hook order to break.
  assert.deepEqual(find(`function helper(a) { if (a) useThing(); return 1; }`), []);
});
