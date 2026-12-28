// Components that live, for tests: Node has no page, and a component called once does
// not show what its effects do, or who has the focus afterwards. Here a component keeps
// its state, its effects run when React runs them, and one that is drawn no more is
// cleaned up. The files of this app are the real ones; the design system gives names.
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";

const SRC = new URL("../", import.meta.url);
const changed = (now, before) =>
  !now || !before || now.some((value, i) => !Object.is(value, before[i]));
const list = (node) => [node].flat(Infinity).filter((one) => one && typeof one === "object");

globalThis.HTMLElement ??= class {};
/** Something that can have the focus as long as it is on the page. */
class Place extends HTMLElement {
  constructor(page, name) {
    super();
    Object.assign(this, { page, name, isConnected: true, open: false });
  }
  focus() {
    if (this.isConnected && !this.isDisabled) this.page.activeElement = this;
  }
}

/**
 * A page with one tree on it. `stubs`: modules to use instead of the real ones.
 * `draw(element)` draws, runs the effects, and draws again while they change something.
 */
export function livePage(stubs = {}) {
  const page = { activeElement: null, body: new Place(null, "the page") };
  page.body.page = page;
  page.activeElement = page.body;
  const instances = new Map();
  const places = new Map();
  const frames = [];
  let current, wanted, tree, dirty;

  const slot = (make) => {
    const at = current.at++;
    return (current.slots[at] ??= make());
  };
  const effect = (when) => (run, deps) => {
    const kept = slot(() => ({}));
    if (changed(deps, kept.deps)) Object.assign(kept, { deps, run, when });
  };
  const react = {
    memo: (component) => component,
    useState(first) {
      const kept = slot(() => ({ value: typeof first === "function" ? first() : first }));
      kept.set ??= (next) => {
        const value = typeof next === "function" ? next(kept.value) : next;
        if (Object.is(value, kept.value)) return;
        kept.value = value;
        dirty = true;
      };
      return [kept.value, kept.set];
    },
    useRef: (first) => slot(() => ({ current: first })),
    useMemo(make, deps) {
      const kept = slot(() => ({}));
      if (changed(deps, kept.deps)) Object.assign(kept, { deps, value: make() });
      return kept.value;
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect: effect("later"),
    useLayoutEffect: effect("at once"),
  };
  const jsx = (type, props, key) => ({ type, props: props ?? {}, key });

  /** As the design system's: it takes the focus when it opens, and gives it back when it
   * is told to close. One that is taken off the page while open gives nothing back. */
  function Dialog({ isOpen, children, ...props }) {
    const trigger = react.useRef(null);
    const id = props["data-dialog-id"];
    react.useEffect(() => {
      const dialog = places.get(id);
      if (isOpen) {
        trigger.current = page.activeElement;
        dialog.open = true;
        dialog.focus();
      } else {
        dialog.open = false;
        trigger.current?.focus();
        trigger.current = null;
      }
    }, [isOpen]);
    return jsx("dialog", { ...props, place: id, isOpen, children });
  }

  const modules = new Map();
  const load = (url) => {
    if (modules.has(url.href)) return modules.get(url.href);
    const exports = {};
    modules.set(url.href, exports);
    const { outputText } = ts.transpileModule(readFileSync(url, "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    const require = (name) => {
      if (name in stubs) return stubs[name];
      if (name === "react") return react;
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
      if (name === "next/dynamic") return { default: () => "Later" };
      if (name === "@astryxdesign/core/Dialog") return { Dialog, DialogHeader: "DialogHeader" };
      const from = name.startsWith("@/") ? new URL(name.slice(2), SRC) : new URL(name, url);
      const file = /^[@.]\.?\//.test(name)
        ? [".tsx", ".ts", ""].map((end) => new URL(from.href + end)).find((one) => existsSync(one))
        : null;
      return file ? load(file) : new Proxy({}, { get: (_, key) => String(key) });
    };
    new Function("require", "exports", "document", "requestAnimationFrame", outputText)(
      require,
      exports,
      page,
      (run) => frames.push(run)
    );
    return exports;
  };
  page.querySelector = (selector) =>
    places.get(/data-dialog-id="([^"]+)"/.exec(selector)?.[1] ?? selector) ?? null;

  const expand = (node, path, seen) => {
    if (Array.isArray(node)) return node.map((one, i) => expand(one, `${path}/${i}`, seen));
    if (!node || typeof node !== "object" || !("type" in node)) return node;
    const { type, props, key } = node;
    const here = `${path}/${key ?? ""}`;
    if (typeof type !== "function") {
      // A header or an icon is given beside the children.
      const inside = Object.entries(props).filter(([, one]) => list(one).some((it) => it.type));
      const drawn = inside.map(([name, one]) => [name, expand(one, `${here}.${name}`, seen)]);
      const { children = props.children, ...beside } = Object.fromEntries(drawn);
      return { type, key, props: { ...props, children: [Object.values(beside), children] } };
    }
    const id = `${here}<${type.name}>`;
    const instance = instances.get(id) ?? { type, slots: [] };
    instances.set(id, instance);
    const outer = current;
    current = Object.assign(instance, { at: 0 });
    const drawn = type(props);
    current = outer;
    const inside = expand(drawn, id, seen);
    // In React's order: a part's effects run after those of what is in it.
    seen.add(id);
    return inside;
  };
  const nodes = (from = tree) =>
    list(from).flatMap((node) => [node, ...nodes(node.props?.children ?? null)]);
  const name = ({ props }) => props.place ?? props.label;

  const opened = () => nodes().find(({ type, props }) => type === "dialog" && props.isOpen);

  function draw(element = wanted) {
    wanted = element;
    for (let turn = 0; ; turn++) {
      if (turn > 20) throw new Error("it never stops drawing");
      dirty = false;
      const seen = new Set();
      tree = expand(wanted, "", seen);
      const effects = [];
      const left = [...instances.keys()].filter((id) => !seen.has(id));
      for (const id of [...left, ...seen]) {
        const gone = !seen.has(id);
        for (const kept of instances.get(id).slots)
          if (kept.when && (gone || kept.run)) effects.push([kept, gone]);
        if (gone) instances.delete(id);
      }
      const here = new Set(nodes().map(name).filter(Boolean));
      for (const one of here) if (!places.has(one)) places.set(one, new Place(page, one));
      for (const node of nodes().filter(name))
        places.get(name(node)).isDisabled = Boolean(node.props.isDisabled);
      for (const [one, place] of places) {
        if (here.has(one)) continue;
        place.isConnected = false;
        places.delete(one);
        // The browser moves the focus to the page when its element goes.
        if (page.activeElement === place) page.activeElement = page.body;
      }
      for (const when of ["at once", "later"]) {
        const due = effects.filter(([kept]) => kept.when === when);
        for (const [kept] of due) {
          kept.cleanup?.();
          kept.cleanup = undefined;
        }
        for (const [kept, gone] of due) {
          if (gone) continue;
          const { run } = kept;
          kept.run = undefined;
          kept.cleanup = run();
        }
      }
      if (!dirty) return;
    }
  }
  return {
    /** The page itself, as the components see it. */
    document: page,
    load: (file) => load(new URL(file, SRC)),
    react,
    jsx,
    draw,
    nodes,
    /** The one control with this label. In an open dialog, only what is in it. */
    control(label) {
      const open = opened();
      return nodes(open ? open.props.children : tree).find(({ props }) => props.label === label);
    },
    /** What the open dialog asks, if there is one: nothing else can be reached. */
    get asks() {
      return opened()?.props["aria-label"];
    },
    /** A press as a person makes it: the control takes the focus first. */
    async press(label) {
      const control = this.control(label);
      if (!control || control.props.isDisabled) throw new Error(`cannot be pressed: ${label}`);
      places.get(label).focus();
      control.props.onClick();
      draw();
      await this.settle();
    },
    /** What is still to come at once: the focus is given back a moment later. */
    async settle() {
      await new Promise((resolve) => setImmediate(resolve));
      for (const run of frames.splice(0)) run();
    },
    get focus() {
      return page.activeElement.name;
    },
    place: (label) => places.get(label),
  };
}
