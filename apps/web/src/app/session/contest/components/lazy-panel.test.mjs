import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// The real panel with one component's worth of React.
const source = readFileSync(new URL("./lazy-panel.tsx", import.meta.url), "utf8");
function mount(load, props) {
  const states = [];
  const deps = [];
  const cleanups = [];
  let cursor;
  let queue;
  const jsx = (type, given) => ({ type, props: given });
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in states)) states[i] = typeof initial === "function" ? initial() : initial;
      return [
        states[i],
        (next) => (states[i] = typeof next === "function" ? next(states[i]) : next),
      ];
    },
    useEffect(effect, list) {
      const i = cursor++;
      if (deps[i]?.every((value, at) => Object.is(value, list[at]))) return;
      deps[i] = list;
      queue.push(() => {
        cleanups[i]?.();
        cleanups[i] = effect();
      });
    },
  };
  const exports = {};
  new Function(
    "require",
    "exports",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )(
    (name) =>
      name === "react"
        ? react
        : name === "react/jsx-runtime"
          ? { jsx, jsxs: jsx }
          : { VStack: "VStack", HStack: "HStack", Button: "Button", Text: "Text" },
    exports
  );
  const Panel = exports.lazyPanel("documentation", load);
  return {
    Panel,
    async render(change) {
      Object.assign(props, change);
      for (let i = 0; i < 3; i++) {
        cursor = 0;
        queue = [];
        this.tree = Panel(props);
        for (const run of queue) run();
        await new Promise(setImmediate);
      }
      return this.tree;
    },
  };
}

test("a panel that cannot be loaded says so, can be closed, and is tried again when opened", async () => {
  let works = false;
  let loads = 0;
  let closed = 0;
  const Reference = () => {};
  const h = mount(
    async () => {
      loads++;
      if (!works) throw new Error("ChunkLoadError");
      return Reference;
    },
    { onClose: () => closed++, hidden: false }
  );
  const tree = await h.render();
  assert.equal(tree.props.role, "alert");
  assert.match(JSON.stringify(tree), /could not be opened.*Your code is not affected/);
  tree.props.children[1].props.children.props.onClick();
  assert.equal(closed, 1);
  assert.equal(await h.render({ hidden: true }), null);
  assert.equal(loads, 1, "not tried while closed");
  works = true;
  assert.equal((await h.render({ hidden: false })).type, Reference);
  assert.equal(loads, 2);
  // Kept while hidden, so what it shows survives.
  assert.equal((await h.render({ hidden: true })).type, Reference);
  assert.equal(loads, 2);
});

test("fetched ahead, the first opening shows the panel at once; a failed fetch costs nothing", async () => {
  const Reference = () => {};
  let works = false;
  const h = mount(
    async () => {
      if (!works) throw new Error("ChunkLoadError");
      return Reference;
    },
    { onClose() {}, hidden: false }
  );
  h.Panel.preload();
  await new Promise(setImmediate);
  works = true;
  h.Panel.preload();
  await new Promise(setImmediate);
  assert.equal((await h.render()).type, Reference);
});

test("the contest screen loads both documentation panels this way", () => {
  const client = readFileSync(new URL("../client.tsx", import.meta.url), "utf8");
  for (const name of ["AssistantPanel", "ReferencePanel"])
    assert.match(client, new RegExp(`const ${name} = lazyPanel\\(`));
});
