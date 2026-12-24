import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("./camera-video.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

/** An element that belongs to one parent at a time, as in a page. */
class Element {
  children = [];
  style = {};
  attributes = {};
  replaceChildren(child) {
    for (const old of this.children) old.parent = null;
    if (child.parent) child.parent.children = child.parent.children.filter((c) => c !== child);
    child.parent = this;
    this.children = [child];
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
}

/** One mounted CameraVideo; `takeVideo` stands for `takeCameraVideo`. */
function place(takeVideo, props = {}) {
  const effects = [];
  const refs = [];
  const returned = [];
  const exports = {};
  const modules = {
    react: {
      useRef: (value) => refs[refs.push({ current: value }) - 1],
      useLayoutEffect: (effect) => effects.push(effect),
      useImperativeHandle: (ref, make) =>
        effects.push(() => {
          ref.current = make();
          return () => (ref.current = null);
        }),
    },
    "react/jsx-runtime": { jsx: (type, elementProps) => ({ type, props: elementProps }) },
    "@/lib/camera-preview": {
      takeCameraVideo: takeVideo,
      returnCameraVideo: (video) => returned.push(video),
    },
  };
  new Function("require", "exports", compiled)((name) => modules[name], exports);
  const ref = { current: null };
  const root = exports.CameraVideo({ ref, ...props });
  const host = new Element();
  root.props.ref.current = host;
  let cleanups = [];
  const mount = () => (cleanups = effects.map((effect) => effect()));
  const unmount = () => cleanups.forEach((cleanup) => cleanup?.());
  mount();
  return { ref, host, root, returned, mount, unmount };
}

test("it shows a mirrored video, hands it out and gives it back", () => {
  const video = new Element();
  const here = place(() => video, { label: "Live camera preview" });
  assert.deepEqual(here.host.children, [video]);
  assert.equal(here.ref.current, video);
  assert.equal(video.style.transform, "scaleX(-1)");
  assert.equal(video.style.objectFit, "cover");
  assert.equal(video.attributes["aria-label"], "Live camera preview");
  here.unmount();
  assert.equal(here.ref.current, null);
  assert.deepEqual(here.returned, [video]);
});

test("a second run of the effects, as in development, leaves one video", () => {
  const here = place(() => new Element());
  here.unmount();
  here.mount();
  assert.equal(here.host.children.length, 1);
  assert.equal(here.host.children[0], here.ref.current);
});

test("a shared video moves to the next place and takes no old label along", () => {
  const video = new Element();
  const before = place(() => video, { label: "Live camera preview" });
  const after = place(() => video);
  before.unmount();
  assert.deepEqual(before.host.children, []);
  assert.deepEqual(after.host.children, [video]);
  assert.equal(after.ref.current, video);
  assert.deepEqual(video.attributes, {});
});

test("the size and look of the place are the caller's", () => {
  const here = place(() => new Element(), { style: { pointerEvents: "none" } });
  assert.deepEqual(here.root.props.style, {
    width: "100%",
    height: "100%",
    pointerEvents: "none",
  });
});
