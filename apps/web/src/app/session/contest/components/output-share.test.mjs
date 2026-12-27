import test from "node:test";
import assert from "node:assert/strict";
import { livePage } from "../../../../lib/live-component.mjs";

// How high the output panel is, is the student's choice. When the window has no room for
// it the panel is shown smaller. That was saved in place of the choice, so the panel
// stayed small for good, also after one narrow moment while the window grew.
const PANEL = "app/session/contest/components/WorkspaceResizeHandle.tsx";
const HOOK = "../node_modules/@astryxdesign/core/dist/Resizable/useResizable.js";
const TOOLBAR = 60;
const LOWEST_OUTPUT = 120;

globalThis.getComputedStyle = () => ({
  getPropertyValue: () => "40px",
  minHeight: `${LOWEST_OUTPUT}px`,
});

/** The handle with the design system's own hook, between a code pane and an output panel. */
function workspace({ value = 34, height = 640, onChange = true } = {}) {
  const css = new Map();
  const saved = [];
  let measure;
  const world = { value, height };
  /** As the browser lays the panel out from its style. */
  const share = () => {
    const limit = parseFloat(css.get("--contest-output-limit") ?? "100");
    const wanted = (Math.min(world.value, limit) / 100) * world.height;
    return (Math.max(wanted, LOWEST_OUTPUT) / world.height) * 100;
  };
  const box = (high) => ({ getBoundingClientRect: () => ({ width: 900, height: high() }) });
  const editor = () => world.height - (share() / 100) * world.height;
  const parts = {
    '[aria-label="Code editor"]': { ...box(editor), querySelector: () => null },
    ".cm-editor": box(() => Math.max(0, editor() - TOOLBAR)),
    ".contest-terminal-panel": box(() => (share() / 100) * world.height),
  };
  const container = {
    ...box(() => world.height),
    querySelector: (one) => parts[one] ?? null,
    style: { setProperty: (name, to) => css.set(name, to) },
  };
  const roomPage = { setAttribute() {}, removeAttribute() {} };
  const element = {
    ...box(() => 1),
    closest: (one) => (one === "[data-contest-page]" ? roomPage : container),
  };
  const resizable = {
    ResizeHandle(props) {
      props.ref.current = element;
      return { type: "separator", props };
    },
  };
  const page = livePage({
    "@astryxdesign/core/Resizable": resizable,
    "../workspace-geometry-observer": {
      observeWorkspaceGeometry(_, look) {
        measure = look;
        look();
        return () => {};
      },
    },
  });
  resizable.useResizable = page.load(HOOK).useResizable;
  const { WorkspaceResizeHandle } = page.load(PANEL);
  const draw = () =>
    page.draw(
      page.jsx(WorkspaceResizeHandle, {
        ...{ direction: "vertical", reversed: true, value: world.value, min: 18, max: 55 },
        ...{ containerSelector: ".contest-editor-output", label: "Resize output panel" },
        onCollapse() {},
        onChange(next) {
          saved.push(next);
          if (onChange) world.value = next;
        },
      })
    );
  const settle = () => {
    // The page measures again whenever what it measured has moved.
    for (let i = 0; i < 6; i++) {
      draw();
      measure();
    }
    draw();
  };
  const handle = () => page.nodes().find(({ type }) => type === "separator").props;
  settle();
  return {
    world,
    saved,
    share,
    handle,
    grow(...heights) {
      for (const next of heights) {
        world.height = next;
        measure();
        settle();
      }
    },
    /** As the design system's handle does for a drag, and for a key with one step. */
    move(...steps) {
      const { resizable } = handle();
      resizable._onResizeStart();
      for (const step of steps) resizable._onResizeMove(step);
      resizable._onResizeEnd();
      settle();
    },
  };
}
const near = (a, b, what) => assert.ok(Math.abs(a - b) < 0.2, `${what}: ${a}, not ${b}`);

test("a window that is low for a moment does not change the student's share", () => {
  for (const heights of [
    [250, 640],
    [500, 400, 300, 250, 260, 300, 380, 460, 540, 640],
  ]) {
    const it = workspace();
    near(it.share(), 34, "at first");
    it.grow(...heights);
    near(it.share(), 34, "afterwards");
    assert.deepEqual(it.saved, [], "saved without the student");
  }
});

test("a share that was chosen comes back too, by dragging or by keys", () => {
  for (const steps of [[-20, -60, -90], [10]]) {
    const it = workspace();
    it.move(...steps);
    const chosen = it.world.value;
    near(chosen, 34 + (steps.at(-1) / 640) * 100, "chosen");
    const before = it.saved.length;
    it.grow(250, 300, 640);
    near(it.share(), chosen, "afterwards");
    assert.equal(it.saved.length, before, "saved without the student");
  }
});

test("a share that does not fit is shown smaller and kept", () => {
  const it = workspace({ value: 55, height: 300 });
  // Three lines' worth of code and the toolbar stay.
  assert.ok(it.share() < 41, `shown: ${it.share()}`);
  assert.equal(it.world.value, 55);
  assert.equal(it.handle()["aria-valuetext"], `${Math.round(it.share())} percent`);
  // Upwards nothing moves, so nothing is chosen.
  it.move(10);
  it.move(5, 40);
  assert.equal(it.world.value, 55);
  it.grow(640);
  near(it.share(), 55, "with room again");
});

test("a move from a share that does not fit starts at what is shown", () => {
  const it = workspace({ value: 55, height: 400 });
  const shown = it.share();
  assert.ok(shown < 55);
  it.move(-10);
  near(it.world.value, shown - (10 / 400) * 100, "chosen");
  near(it.share(), it.world.value, "shown");
});

test("a drag that comes back to where it began ends there", () => {
  const it = workspace();
  it.move(10, 40, 0);
  near(it.world.value, 34, "chosen");
});

test("folding the panel away keeps the share", () => {
  const it = workspace();
  it.move(-1000);
  assert.equal(it.world.value, 34);
  assert.deepEqual(it.saved, []);
});

// The hook reports every size it is given, also one that the handle gave it only to
// follow the page: that report alone would save the limit.
test("what the handle tells the design system is not taken for a choice", () => {
  const it = workspace({ onChange: false });
  it.grow(250, 300, 640, 500);
  assert.deepEqual(it.saved, []);
  it.move(-10);
  assert.equal(it.saved.length, 1);
});
