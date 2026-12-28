import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { livePage } from "../../../../lib/live-component.mjs";

// What a candidate is told and cannot put away (the camera, a second screen, the time
// the window was not in front) lay over the language picker and over other messages.
const NOW = Date.UTC(2026, 0, 1);
const CAMERA = { id: "camera", status: "error", title: "Camera not responding", message: "Wait." };
const FOOT = { foot: "of the statement" };

/** Something that takes listeners, as the window and the page do. */
const target = () => ({
  heard: {},
  addEventListener(name, run) {
    (this.heard[name] ??= new Set()).add(run);
  },
  removeEventListener(name, run) {
    this.heard[name].delete(run);
  },
  tell(name) {
    for (const run of [...(this.heard[name] ?? [])]) run();
  },
  get listeners() {
    return Object.values(this.heard).reduce((sum, runs) => sum + runs.size, 0);
  },
});

let kept;
beforeEach(() => {
  kept = globalThis.window;
  mock.timers.enable({ apis: ["Date", "setInterval"], now: NOW });
});
afterEach(() => {
  globalThis.window = kept;
  mock.timers.reset();
});

function room({ listen, ...first } = {}) {
  const query = { matches: false };
  const desktop = { released: 0 };
  globalThis.window = target();
  const page = livePage({
    "react-dom": {
      createPortal: (children, into) => ({ type: "portal", props: { into, children } }),
    },
    "@astryxdesign/core/hooks": {
      useMediaQuery: (media) => ((query.media = media), query.matches),
    },
    "@ams/api-client": {
      listen:
        listen ??
        ((name, handler) => {
          Object.assign(desktop, { name, handler });
          return Promise.resolve(() => void desktop.released++);
        }),
    },
  });
  Object.assign(page.document, target());
  const { RoomNotices } = page.load("app/session/contest/room/RoomNotices.tsx");
  let props = { camera: null, statementFoot: FOOT, statementInView: true, ...first };
  const draw = (next = {}) => {
    props = { ...props, ...next };
    page.draw(page.jsx(RoomNotices, props));
  };
  draw();
  const text = (node) =>
    [node]
      .flat(Infinity)
      .map((one) => (one?.props ? text(one.props.children) : (one ?? "")))
      .join("");
  const region = () => page.nodes().filter(({ props: p }) => p.role === "status");
  return {
    ...{ page, draw, desktop, query, window: globalThis.window },
    region,
    told: () => region()[0].props.children.flat(Infinity).filter(Boolean).map(text),
    keys: () => page.nodes().filter(({ type }) => type === "Banner"),
    shown: () =>
      page
        .nodes()
        .filter(({ type }) => type === "Banner")
        .map(({ props: p }) => p.title),
    place: () =>
      page.nodes().find(({ props: p }) => p["data-room-notices"])?.props["data-room-notices"],
    portal: () => page.nodes().find(({ type }) => type === "portal")?.props.into,
    async event(event) {
      desktop.handler(event);
      draw();
    },
    leave: () => page.draw(null),
  };
}
const LEFT = { kind: "focus_resumed", duration_ms: 4200, ever_locked: false };
const LEFT_TEXT = "You left the exam window: 4s logged";

test("a notice stands at the foot of the statement, or of the room where none is in view", () => {
  const view = room({ camera: CAMERA });
  assert.deepEqual([view.place(), view.portal()], ["statement", FOOT]);
  view.draw({ statementInView: false });
  assert.deepEqual([view.place(), view.portal()], ["room", undefined]);
  view.draw({ statementInView: true, statementFoot: null });
  assert.equal(view.place(), "room", "before the statement is there");
});

test("it moves to the foot of the room when the parts stand below each other, and back", () => {
  const view = room({ camera: CAMERA });
  assert.equal(view.query.media, "(max-width:1000px)");
  view.query.matches = true;
  view.draw();
  assert.equal(view.place(), "room");
  view.query.matches = false;
  view.draw();
  assert.equal(view.place(), "statement");
});

test("two notices stand in one stack and take their place in the layout", async () => {
  const view = room({ camera: CAMERA });
  await view.event(LEFT);
  assert.deepEqual(view.shown(), [CAMERA.title, LEFT_TEXT]);
  const boxes = view.page.nodes().filter(({ props }) => props["data-room-notices"]);
  assert.equal(boxes.length, 1);
  assert.equal(boxes[0].props.style.flexShrink, 0);
  for (const name of ["position", "zIndex", "pointerEvents", "top"])
    assert.equal(boxes[0].props.style[name], undefined, `${name}: it would lie over something`);
});

test("a screen reader hears each notice once, wherever it stands", async () => {
  const view = room();
  assert.equal(view.region().length, 1, "the region is there before the first notice");
  assert.deepEqual([view.told(), view.shown(), view.place()], [[], [], undefined]);
  view.draw({ camera: CAMERA });
  await view.event(LEFT);
  assert.deepEqual(view.told(), ["Camera not responding. Wait.", LEFT_TEXT]);
  const [region] = view.region();
  assert.equal(region.props["aria-live"], "polite");
  assert.equal(region.props["aria-atomic"], "false", "a second notice does not repeat the first");
  // The box is new on the page when it moves; the region stays the same one.
  view.draw({ statementInView: false });
  assert.equal(view.region().length, 1);
  const box = view.page.nodes().find(({ props }) => props["data-room-notices"]);
  assert.equal(box.props["aria-hidden"], "true");
  for (const banner of view.keys()) assert.equal(banner.props.role, "none");
});

test("the words of each desktop event, and none for the others", async () => {
  const { returnNoticeText: say } = room().page.load(
    "app/session/contest/room/use-return-notice.ts"
  );
  const woke = (slept_secs) => say({ kind: "system_woke", payload: { slept_secs } });
  assert.equal(woke(20), "Your computer was asleep for less than a minute. This was logged");
  assert.equal(woke(60), "Your computer was asleep for 1 minute. This was logged");
  assert.equal(woke(300), "Your computer was asleep for 5 minutes. This was logged");
  assert.equal(say({ kind: "system_woke" }), woke(0));
  assert.match(say({ kind: "injected_input" }), /^Typing with an on-screen keyboard/);
  assert.equal(say(LEFT), LEFT_TEXT);
  assert.equal(say({ kind: "focus_resumed" }), "You left the exam window: 0s logged");
  assert.equal(say({ ...LEFT, ever_locked: true }), "Your screen was locked: 4s logged");
  for (const other of [{ kind: "network_changed" }, null, undefined])
    assert.equal(say(other), null);
});

test("the notice about the return goes after eight seconds, in any of three ways", async () => {
  for (const [way, wake] of Object.entries({
    "by the clock": () => mock.timers.tick(500),
    "when the window has the focus": (view) => view.window.tell("focus"),
    "when the page is seen": (view) => view.page.document.tell("visibilitychange"),
  })) {
    const view = room();
    await view.event(LEFT);
    mock.timers.tick(7999);
    view.window.tell("focus");
    view.draw();
    assert.deepEqual(view.shown(), [LEFT_TEXT], `${way}: still there`);
    mock.timers.setTime(Date.now() + 1);
    wake(view);
    view.draw();
    assert.deepEqual(view.shown(), [], way);
    assert.equal(view.window.listeners, 0, "nothing listens any more");
  }
});

test("it stays through another problem and a folded column, and the same words are news again", async () => {
  const view = room();
  await view.event(LEFT);
  const [first] = view.keys();
  mock.timers.tick(3000);
  for (const step of [{ statementInView: false }, { statementInView: true }, { camera: CAMERA }]) {
    view.draw(step);
    assert(view.shown().includes(LEFT_TEXT), JSON.stringify(step));
  }
  await view.event(LEFT);
  const again = view.keys().find(({ props }) => props.title === LEFT_TEXT);
  assert.notEqual(again.key, first.key, "a new line in the region is read");
  await view.event({ kind: "network_changed" });
  assert(view.shown().includes(LEFT_TEXT), "an event that says nothing does not take it away");
});

test("the desktop side is told when nobody listens any more, also when it answers late", async () => {
  const settle = () => new Promise((done) => setImmediate(done));
  const view = room();
  assert.equal(view.desktop.name, "lockdown-event");
  await settle();
  view.leave();
  assert.equal(view.desktop.released, 1);
  let answer;
  let released = 0;
  const late = room({ listen: () => new Promise((done) => (answer = done)) });
  late.leave();
  answer(() => void released++);
  await settle();
  assert.equal(released, 1);
  const refused = room({ listen: () => Promise.reject(new Error("no desktop")) });
  await settle();
  refused.leave();
});
