import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = (file) => readFileSync(new URL(file, import.meta.url), "utf8");
const script = read("./stay-on-page.js");

/** A window with as much of a history as the script uses. `behind` are the entries of
 * pages that were open before this one: a step onto one of them leaves the page. */
function windowWith({ behind = [], state = null } = {}) {
  class History {
    entries = [...behind, { state, address: "app:/home" }];
    at = this.entries.length - 1;
    get state() {
      return this.entries[this.at].state;
    }
    pushState(state, _, address = location.href) {
      this.entries.splice(++this.at, Infinity, { state, address });
    }
    replaceState(state, _, address = location.href) {
      this.entries[this.at] = { state, address };
    }
    go(steps) {
      if (!this.entries[this.at + steps]) return;
      this.at += steps;
      if (this.at < behind.length) page.left = true;
      else page.dispatchEvent(Object.assign(new Event("popstate"), { state: this.state }));
    }
  }
  const page = new EventTarget();
  const listeners = [];
  // Node cannot make a trusted event, so this one goes to the listeners by hand.
  page.press = (type) => {
    for (const [name, listener] of listeners) if (name === type) listener({ isTrusted: true });
  };
  const history = new History();
  const location = {
    get href() {
      return history.entries[history.at].address;
    },
  };
  const context = vm.createContext({
    history,
    location,
    addEventListener: (name, listener, capture) => {
      listeners.push([name, listener]);
      page.addEventListener(name, listener, capture);
    },
  });
  const run = () => vm.runInContext(script, context);
  run();
  // As the router does, which comes after it.
  page.routed = [];
  page.addEventListener("popstate", (event) => page.routed.push(event.state));
  return { page, history, location, run };
}

test("the side buttons of a mouse have no effect of their own, and the others keep theirs", () => {
  const { page } = windowWith();
  for (const name of ["pointerdown", "mousedown", "pointerup", "mouseup", "auxclick"])
    for (const button of [-1, 0, 1, 2, 3, 4]) {
      const event = Object.assign(new Event(name, { cancelable: true }), { button });
      page.dispatchEvent(event);
      assert.equal(event.defaultPrevented, button > 2, `${name} ${button}`);
    }
});

test("no screen that was open before is in the history", () => {
  const { page, history, location } = windowWith();
  history.pushState("setup", "", "app:/setup");
  history.pushState("room", "", "app:/room");
  assert.deepEqual(
    history.entries.map(({ address }) => address),
    ["app:/home", "app:/room"]
  );
  for (const steps of [-1, -1, 1, -2, -1]) {
    history.go(steps);
    assert.equal(location.href, "app:/room");
    assert.equal(history.state, "room", "the router's own note of the screen");
  }
  assert.deepEqual(page.routed, [], "the router would change the screen");
  assert.equal(history.entries.length, 2, "it grows");
});

test("the address of a later screen is the one that returns", () => {
  const { history, location } = windowWith();
  history.pushState("room", "", "app:/room");
  history.go(-1);
  history.pushState("results", "", "app:/results");
  history.replaceState("results, sorted", "");
  history.go(-1);
  assert.equal(location.href, "app:/results");
  assert.equal(history.state, "results, sorted");
});

test("a page that was open before this document is not reached", () => {
  const { page, history, location } = windowWith({
    behind: [{ state: "home", address: "app:/home" }],
  });
  history.replaceState("room", "", "app:/room");
  for (let i = 0; i < 5; i++) history.go(-1);
  assert(!page.left);
  assert.equal(location.href, "app:/room");
});

test("a page that was loaded again has an entry of its own below it", () => {
  // The one that is there can belong to the document before, which a step back would load.
  const { page, history, location } = windowWith({
    behind: [{ state: null, address: "app:/home" }],
    state: "room",
  });
  history.go(-1);
  assert(!page.left);
  assert.equal(history.state, "room");
  assert.equal(location.href, "app:/home");
});

test("a press or a key adds an entry once after each step back, for the engines that ask", () => {
  const { page, history, location } = windowWith();
  history.replaceState("room", "", "app:/room");
  // What a script makes says nothing of a person, and the engines know.
  page.dispatchEvent(new Event("mousedown"));
  assert.equal(history.entries.length, 2);
  for (const entries of [3, 4]) {
    for (const name of ["keydown", "mousedown", "keydown"]) page.press(name);
    assert.equal(history.entries.length, entries);
    history.go(-1);
    assert.equal(history.entries.length, entries);
    assert.equal(location.href, "app:/room");
    assert.equal(history.state, "room");
  }
});

test("a second run changes nothing", () => {
  const { history, run } = windowWith();
  run();
  history.pushState("room", "", "app:/room");
  history.go(-1);
  assert.equal(history.entries.length, 2);
});

test("every page brings it along, and the desktop app puts it before each of them", () => {
  assert.match(read("../app/layout.tsx"), /<script [^>]*__html: STAY_ON_PAGE_SCRIPT/);
  const desktop = read("../../../desktop/src-tauri/src/lib.rs");
  assert.match(
    desktop,
    /STAY_ON_PAGE: &str = include_str!\("[./]+\/web\/src\/lib\/stay-on-page\.js"\)/
  );
  assert.match(desktop, /\.js_init_script\(STAY_ON_PAGE\)/);
});
