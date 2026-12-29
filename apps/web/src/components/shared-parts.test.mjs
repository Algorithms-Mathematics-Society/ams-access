import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { livePage } from "../lib/live-component.mjs";

// The parts that more than one screen uses. Each screen used to have its own copy, a
// little different from the next one.

const text = (node) =>
  [node]
    .flat(Infinity)
    .map((one) => (one?.props ? text(one.props.children) : typeof one === "string" ? one : ""))
    .join("");

/** The dialog with an element behind it that closes as a browser does. */
function dialog(props, name = "components/AccessDialog.tsx", part = "AccessDialog") {
  const page = livePage({
    "@/components/AppUpdate": { RequiredUpdate: "RequiredUpdate" },
    "@/components/CloseAppButton": { CloseAppButton: "CloseAppButton" },
  });
  Object.assign(page.react, { lazy: () => "Later" });
  const heard = [];
  const native = {
    addEventListener: (event, run) => heard.push([event, run]),
    removeEventListener: (event, run) =>
      heard.splice(heard.findIndex(([one, by]) => one === event && by === run) >>> 0, 1),
  };
  const find = page.document.querySelector;
  let shows = 0;
  page.document.querySelector = (selector) => {
    const place = find(selector);
    return place && Object.assign(place, native, { showModal: () => void shows++ });
  };
  const component = page.load(name)[part];
  const draw = (next) => page.draw(page.jsx(component, { ...props, ...next }));
  draw();
  const node = (type) => page.nodes().find((one) => one.type === type);
  return {
    ...{ page, draw, node, heard },
    closes: () => heard.filter(([event]) => event === "close").forEach(([, run]) => run()),
    shows: () => shows,
  };
}
const WINDOW = {
  open: true,
  title: "Settings",
  labelId: "settings",
  width: "10rem",
  children: "x",
};

test("an ordinary window can be put away in every way", () => {
  let closed = 0;
  const { node, heard } = dialog({ ...WINDOW, onClose: () => void closed++ });
  assert.equal(node("dialog").props.purpose, "form");
  node("dialog").props.onOpenChange(true);
  node("DialogHeader").props.onOpenChange(true);
  assert.equal(closed, 0);
  node("dialog").props.onOpenChange(false);
  node("DialogHeader").props.onOpenChange(false);
  assert.equal(closed, 2);
  assert.deepEqual(heard, []);
});

test("a window without a way to close it stays, whatever is pressed", () => {
  const { node, heard, closes, shows, draw, page } = dialog(WINDOW);
  assert.equal(node("dialog").props.purpose, "required");
  assert.equal(node("DialogHeader").props.onOpenChange, undefined, "a cross that does nothing");
  node("dialog").props.onOpenChange(false);
  assert.equal(node("dialog").props.isOpen, true);
  closes();
  assert.equal(shows(), 1, "the browser closed it, and it did not come back");
  draw({ open: false });
  assert.deepEqual(heard, [], "it comes back after the app has closed it");
  draw({ open: true });
  assert.equal(heard.length, 1);
  page.draw(null);
  assert.deepEqual(heard, []);
});

const UPDATE = { currentVersion: "6.0.0", latestVersion: "6.2.3", downloadUrl: "https://x.test/" };
const update = (props) =>
  dialog({ ...UPDATE, ...props }, "app/login/UpdateRequiredDialog.tsx", "UpdateRequiredDialog");

test("the needed update is the shared window, and nobody can put it away", () => {
  globalThis.window = {};
  const { node, page, draw } = update();
  assert.equal(node("dialog").props["aria-label"], "Update AMS Access");
  assert.equal(node("dialog").props.purpose, "required");
  const versions = () => {
    const lines = page.nodes().filter(({ type }) => type === "Text");
    return lines.map(text).filter((line) => line.includes("6.0.0"));
  };
  assert.deepEqual(versions(), ["Installed: 6.0.0 · Available: 6.2.3"]);
  // The server refused the app without saying which version it wants.
  draw({ latestVersion: "" });
  assert.deepEqual(versions(), ["Installed: 6.0.0"]);
  delete globalThis.window;
});

test("its two actions stand in one row, and the page is opened only at a press", async () => {
  globalThis.window = {};
  const opened = [];
  const { page } = update({ onInstall: (url) => opened.push(url) });
  const row = page.nodes().find(({ type, props }) => type === "HStack" && props.justify === "end");
  const inRow = page.nodes(row.props.children).map(({ type, props }) => props.label ?? type);
  assert.deepEqual(inRow, ["CloseAppButton", "Open official download"]);
  assert.equal(page.control("Open official download").props.variant, "primary");
  const told = () => page.nodes().filter(({ props }) => props.role === "status").length;
  assert.equal(told(), 0);
  assert.deepEqual(opened, []);
  await page.press("Open official download");
  assert.deepEqual(opened, [UPDATE.downloadUrl]);
  assert.equal(told(), 1);
  delete globalThis.window;
});

test("in the desktop app its own update leads as soon as there is one", () => {
  globalThis.window = { __TAURI__: {} };
  const { page } = update();
  const own = () => page.nodes().find(({ props }) => props.onOffered);
  assert.equal(page.control("Open official download").props.variant, "primary");
  own().props.onOffered(true);
  page.draw();
  assert.equal(page.control("Open official download").props.variant, "secondary");
  delete globalThis.window;
});

const part = (name, component, props) => {
  const page = livePage({
    "lucide-react": new Proxy({}, { get: (_, key) => String(key) }),
    "@/lib/verdict": blank().load("lib/verdict.ts"),
  });
  page.draw(page.jsx(page.load(name)[component], props));
  return page.nodes();
};
const blank = () => livePage();

test("every step of setup has the shared title", () => {
  const nodes = part("app/session/onboarding/components/ui.tsx", "StageHeader", {
    label: "Camera",
    children: "Look into it.",
  });
  assert.equal(nodes[0].props.gap, 2);
  assert.equal(text(nodes[0]), "CameraLook into it.");
  assert.equal(nodes[1].props.level, 2);
  const folder = new URL("../app/session/onboarding/components/stages/", import.meta.url);
  const own = readdirSync(folder)
    .filter((name) => name.endsWith(".tsx"))
    .filter((name) =>
      /<Heading\b[^>]*level=\{2\}/.test(readFileSync(new URL(name, folder), "utf8"))
    );
  assert.deepEqual(own, []);
});

test("an empty list says so where its rows would start", () => {
  const [empty] = part("app/home/components/ListEmpty.tsx", "ListEmpty", {
    title: "No contests yet",
    style: { minHeight: 9 },
  });
  assert.equal(empty.type, "EmptyState");
  assert.equal(empty.props.title, "No contests yet");
  assert.equal(empty.props.className, "list-empty");
  assert.equal(empty.props.style.alignItems, "flex-start");
  assert.equal(empty.props.style.minHeight, 9);
});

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

test("a list with a name says it to a screen reader", () => {
  const page = livePage();
  const { NamedList } = page.load("components/NamedList.tsx");
  page.draw(page.jsx(NamedList, { name: "Passed checks", density: "compact", children: "x" }));
  const list = page.nodes().find((one) => one.type === "List");
  assert.equal(list.props.density, "compact");
  assert.equal(list.props.name, undefined);
  const written = [];
  list.props.ref({ setAttribute: (...pair) => written.push(pair) });
  list.props.ref(null);
  assert.deepEqual(written, [["aria-label", "Passed checks"]]);
});

test("no screen gives its name to the library's list, which would lose it", () => {
  const src = new URL("../", import.meta.url);
  const lost = readdirSync(src, { recursive: true })
    .filter((file) => file.endsWith(".tsx"))
    .filter((file) => /<List\b[^>]*aria-label/.test(readFileSync(new URL(file, src), "utf8")));
  assert.deepEqual(lost, []);
});
