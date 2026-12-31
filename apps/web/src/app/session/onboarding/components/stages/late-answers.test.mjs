// The real steps of the setup on a computer whose desktop side answers correctly, only late.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as displayCheck from "../../display-check.ts";
import * as programCheck from "../../program-check.ts";
import * as programScan from "../../../../../lib/program-scan.ts";
import * as readiness from "../../readiness-action.ts";
import * as pace from "../../setup-pace.ts";

const load = (path) =>
  ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "element",
      jsxFragmentFactory: "Fragment",
    },
  }).outputText;
const evaluate = (path, modules, globals = {}) => {
  const output = {};
  new Function("require", "exports", "element", "Fragment", ...Object.keys(globals), load(path))(
    (name) => modules[name] ?? new Proxy({}, { get: (_, key) => key }),
    output,
    (type, attributes, ...children) => ({ type, props: attributes ?? {}, children }),
    "Fragment",
    ...Object.values(globals)
  );
  return output;
};

/** `file` on screen, with hooks that keep their state and a clock that the test moves. */
async function step(t, file, { native = {}, screens = async () => [{}], modules, ...props }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hooks = [];
  const went = [];
  const asked = [];
  let [at, dirty, tree, effects] = [0, true, null, []];
  const slot = (make) => (hooks[at++] ??= make());
  const changed = (cell, deps) => {
    const same = cell.deps?.length === deps.length && deps.every((v, i) => v === cell.deps[i]);
    cell.deps = deps;
    return !same;
  };
  const react = {
    useState(initial) {
      const cell = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      cell.set ??= (next) => {
        cell.value = typeof next === "function" ? next(cell.value) : next;
        dirty = true;
      };
      return [cell.value, cell.set];
    },
    useRef: (current) => slot(() => ({ current })),
    useCallback(callback, deps) {
      const cell = slot(() => ({}));
      if (changed(cell, deps)) cell.callback = callback;
      return cell.callback;
    },
    useEffect(effect, deps) {
      const cell = slot(() => ({}));
      if (!changed(cell, deps)) return;
      effects.push(() => {
        cell.stop?.();
        cell.stop = effect();
      });
    },
  };
  const window = {
    __TAURI__: {
      core: { invoke: async (command) => (asked.push(command), native[command]?.()) },
      window: { availableMonitors: () => (asked.push("screens"), screens()) },
    },
    location: { search: "" },
  };
  const apiBase = { resolveApiBase: () => "https://api.example.invalid" };
  const support = evaluate("../../support.ts", { "@/lib/api-base": apiBase }, { window });
  const Step = Object.values(
    evaluate(
      `./${file}.tsx`,
      {
        react,
        "../../support": support,
        "../../setup-pace": pace,
        "../../display-check": displayCheck,
        "../../readiness-action": readiness,
        "../../use-waiver-watch": { useWaiverWatch() {} },
        ...modules,
      },
      { window, navigator: { platform: "Win32" } }
    )
  )[0];
  const all = { onPass: () => went.push("pass"), onWarn: () => went.push("warn"), ...props };
  async function settle() {
    for (let i = 0; i < 5; i++) {
      for (; dirty; effects.splice(0).forEach((run) => run())) {
        dirty = false;
        at = 0;
        tree = Step(all);
      }
      await new Promise((done) => setImmediate(done));
    }
  }
  const nodes = (node) =>
    Array.isArray(node)
      ? node.flatMap(nodes)
      : node?.children
        ? [node, ...Object.values(node.props).flatMap(nodes), ...node.children.flatMap(nodes)]
        : [];
  const shown = (type, name) =>
    nodes(tree)
      .filter((it) => it.type === type)
      .map((it) => it.props[name]);
  await settle();
  return {
    went,
    asked,
    lines: () => shown("CheckLine", "label"),
    titles: () => shown("Banner", "title"),
    waits: () => shown("Spinner").length > 0,
    async pass(ms) {
      for (let left = ms; left > 0; left -= 100) {
        t.mock.timers.tick(100);
        await settle();
      }
    },
    async click(label) {
      const button = nodes(tree).find((it) => it.type === "Button" && it.props.label === label);
      assert.ok(button, label);
      button.props.onClick();
      await settle();
    },
  };
}
const later = (ms, answer) => () => new Promise((resolve) => setTimeout(() => resolve(answer), ms));

const STRICT = {
  checks: [{ kind: "external_display", required: true, severity: "block" }],
};
const displays = (t, more) => step(t, "Stage2_MonitorDetection", { policy: STRICT, ...more });
const CHECKING = "Checking connected displays...";
const UNKNOWN = "Could not verify your display setup";
const AGAIN = "Re-scan displays";

test("a list of screens that comes late is still the answer", async (t) => {
  const it = await displays(t, { screens: later(2_500, [{}]) });
  await it.pass(2_400);
  assert.deepEqual([it.lines(), it.titles()], [[CHECKING], []], "it waits, and says so");
  await it.pass(1_000);
  assert.deepEqual([it.went, it.titles()], [["pass"], []]);
});

test("two screens stop the person, however late the answer is", async (t) => {
  const it = await displays(t, { screens: later(5_000, [{}, {}]) });
  await it.pass(20_000);
  assert.deepEqual([it.went, it.titles()], [[], ["One screen is required"]]);
});

test("without an answer the step stays closed, also after a new scan", async (t) => {
  const it = await displays(t, { screens: () => new Promise(() => {}) });
  await it.pass(8_100);
  assert.deepEqual([it.went, it.titles()], [[], [UNKNOWN]]);
  await it.click(AGAIN);
  assert.deepEqual([it.lines(), it.titles()], [[CHECKING], []]);
  await it.pass(20_000);
  assert.deepEqual([it.went, it.titles()], [[], [UNKNOWN]]);
});

test("a new scan takes the answer to the question that still runs", async (t) => {
  const it = await displays(t, { screens: later(10_000, [{}]) });
  await it.pass(8_500);
  assert.deepEqual(it.titles(), [UNKNOWN]);
  await it.click(AGAIN);
  await it.pass(2_500);
  assert.deepEqual(it.went, ["pass"], "after ten seconds, not eight and a half more");
});

test("a question that got lost does not hold up the next scan", async (t) => {
  let asked = 0;
  const it = await displays(t, {
    screens: () => (asked++ ? Promise.resolve([{}]) : new Promise(() => {})),
  });
  await it.pass(8_100);
  await it.click(AGAIN);
  await it.pass(600);
  assert.deepEqual(it.went, ["pass"]);
});

test("a finished question is not used again: a new scan looks anew", async (t) => {
  let screens = [{}, {}];
  const it = await displays(t, { screens: async () => screens });
  assert.deepEqual(it.titles(), ["One screen is required"]);
  await it.click("Check displays again");
  assert.deepEqual([it.went, it.titles()], [[], ["One screen is required"]]);
  screens = [{}];
  await it.click("Check displays again");
  await it.pass(600);
  assert.deepEqual(it.went, ["pass"]);
});

test("a note about a hidden second screen may come late too", async (t) => {
  const it = await displays(t, { native: { get_screen_hint: later(2_500, "wireless") } });
  await it.pass(4_000);
  assert.deepEqual([it.went, it.titles()], [[], ["A wireless screen is connected"]]);
});

const PROGRAMS = { "../../program-check": programCheck, "@/lib/program-scan": programScan };
const apps = (t, native) => step(t, "Stage5_RestrictedApps", { native, modules: PROGRAMS });

test("a slow look at the programs still names the one to close", async (t) => {
  const found = { found: ["anydesk"], clean: false, open: [] };
  const it = await apps(t, { scan_processes: later(5_000, found) });
  await it.pass(5_000);
  assert.deepEqual(
    it.lines(),
    ["Checking for restricted applications..."],
    "it waits, and says so"
  );
  await it.pass(2_000);
  assert.deepEqual([it.lines(), it.went], [["AnyDesk"], []]);
});

test("a slow answer about Remote Desktop is still told", async (t) => {
  const native = {
    scan_processes: () => ({ found: [], clean: true, open: [] }),
    get_remote_desktop_warning: later(5_000, "Remote Desktop is switched on in Windows."),
  };
  const it = await apps(t, native);
  await it.pass(10_000);
  assert.deepEqual([it.titles().length, it.went], [1, []]);
});

test("no answer about the programs goes on with a warning, as before", async (t) => {
  const it = await apps(t, { scan_processes: () => new Promise(() => {}) });
  await it.pass(9_000);
  assert.deepEqual(it.went, ["warn"]);
});

const network = (t, answer) =>
  step(t, "Stage11_NetworkValidation", {
    native: { check_network_stability: answer },
    modules: {
      "@/lib/gating": { isGatingRelaxed: () => false },
      "../../network-helper": { ensureNetworkHelper: async () => true },
    },
  });

test("a slow connection check still says that the network works", async (t) => {
  const fair = { reachable: true, latency_ms: 900, quality: "fair" };
  const it = await network(t, later(5_900, fair));
  await it.pass(5_500);
  assert.equal(it.waits(), true);
  await it.pass(450);
  assert.ok(it.lines().includes("Connection quality: fair"), it.lines().join());
  await it.pass(600);
  assert.deepEqual(it.went, ["pass"]);
});

test("no answer about the network is unreachable, as before", async (t) => {
  const it = await network(t, () => new Promise(() => {}));
  await it.pass(7_100);
  assert.ok(it.lines().includes("Connection quality: unreachable"), it.lines().join());
  assert.deepEqual(it.went, []);
});
