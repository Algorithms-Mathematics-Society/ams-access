import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import ts from "typescript";
import { createAppUpdater } from "../lib/app-update.ts";
import * as appUpdate from "../lib/app-update.ts";
import * as copy from "../lib/app-update-copy.ts";
import * as clientUpdate from "../lib/client-update.ts";
import * as offerRule from "../lib/update-offer-rule.ts";

// The real screen logic over the real updater, with React's hooks, the
// native side and the server replaced by small stand-ins.
const js = ts.transpileModule(readFileSync(new URL("./AppUpdate.tsx", import.meta.url), "utf8"), {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;

const HOUR = 3_600_000;
const START = Date.parse("2026-12-23T10:00:00Z");
const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
const status = (state, over = {}) => ({
  state,
  reason: null,
  current: "6.0.1",
  version: "6.1.0",
  kind: "appimage",
  size_bytes: 24_000_000,
  downloaded_bytes: null,
  ...over,
});
const summary = (startsIn, over = {}) => ({
  uid: "c1",
  starts_at: new Date(START + startsIn).toISOString(),
  ends_at: new Date(START + startsIn + HOUR).toISOString(),
  is_practice: false,
  status: "published",
  ...over,
});

/** Takes the screens of a test away: each may have a timer of its own. */
const shown = [];
afterEach(() => {
  for (const instances of shown.splice(0))
    for (const { hooks } of instances.values()) for (const cell of hooks) cell.undo?.();
});

function screen(name, props, { native = {}, server = {}, store = {}, latest = "6.1.0" } = {}) {
  const calls = [];
  const opened = [];
  let emit = () => {};
  const answers = {
    update_status: status("idle", { version: null, size_bytes: null }),
    update_check: status("available"),
    update_download: status("downloading", { downloaded_bytes: 0 }),
    update_cancel: status("idle"),
    update_install: () => new Promise(() => {}),
    ...native,
  };
  const updater = createAppUpdater({
    invoke: async (command) => {
      calls.push(command);
      const answer = answers[command];
      return typeof answer === "function" ? answer() : answer;
    },
    listen: async (_, handler) => void (emit = handler),
  });
  const world = { now: START, clock: true, list: [], ...server };
  let wake;
  let known = null;

  // One component instance per path in the tree, each with its own hooks.
  const instances = new Map();
  shown.push(instances);
  let instance;
  const hook = (make) => {
    const i = instance.index++;
    if (!(i in instance.hooks)) instance.hooks[i] = make();
    return instance.hooks[i];
  };
  const changed = (a, b) => !a || !b || a.some((value, i) => !Object.is(value, b[i]));
  const effect = (run, deps) => {
    const cell = hook(() => ({}));
    if (changed(cell.deps, deps)) {
      instance.effects.push(() => {
        cell.undo?.();
        cell.undo = run();
      });
      cell.deps = deps;
    }
  };
  const react = {
    useState: (initial) => {
      const cell = hook(() => ({ value: typeof initial === "function" ? initial() : initial }));
      cell.set ??= (next) => {
        cell.value = typeof next === "function" ? next(cell.value) : next;
      };
      return [cell.value, cell.set];
    },
    useRef: (current) => hook(() => ({ current })),
    useCallback: (fn) => fn,
    useEffect: effect,
    useLayoutEffect: () => {},
    useSyncExternalStore: (subscribe, read) => {
      effect(() => subscribe(() => {}), []);
      return read();
    },
  };
  const jsx = (type, p, key) => ({ type, props: p, key });
  const modules = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "@astryxdesign/core/hooks": { useMediaQuery: () => false },
    "@/lib/app-updater": { appUpdater: updater },
    "@/lib/app-update": appUpdate,
    "@/lib/app-update-copy": copy,
    "@/lib/update-offer-rule": offerRule,
    "@/lib/api-base": { resolveApiBase: () => "fixture" },
    "@/lib/client-update": {
      ...clientUpdate,
      knownClientVersion: () => known,
      fetchClientVersion: async () => {
        calls.push("version");
        return (known = latest && { latest, download_url: "https://example.test/get" });
      },
    },
    "@/lib/open-external": { openExternal: (url) => opened.push(url) },
    "@/lib/proctor-api": {
      serverNow: () => world.now,
      clockIsSynchronised: () => world.clock,
      noteListServerTime: () => {
        world.clockSets = (world.clockSets ?? 0) + 1;
        return world.clock;
      },
      listContests: async () => {
        calls.push("contests");
        if (world.list instanceof Error) throw world.list;
        return world.list;
      },
      getContest: async () => {
        calls.push("contest");
        throw new Error("offline");
      },
    },
    "@/lib/server-clock-wake": { watchClockAfterSleep: (run) => ((wake = run), () => {}) },
  };
  const exported = {};
  new Function(
    "require",
    "exports",
    "sessionStorage",
    "process",
    "setInterval",
    "clearInterval",
    js
  )(
    (id) => modules[id] ?? new Proxy({}, { get: (_, key) => String(key) }),
    exported,
    { getItem: (k) => store[k] ?? null, setItem: (k, v) => void (store[k] = v) },
    { env: { NEXT_PUBLIC_APP_VERSION: "6.0.1" } },
    () => 0,
    () => {}
  );

  /** Expand function components in place; host nodes and strings stay. */
  function expand(node, path) {
    if (Array.isArray(node)) return node.map((child, i) => expand(child, `${path}/${i}`));
    if (!node?.props) return node;
    if (typeof node.type === "function") {
      const id = `${path}:${node.type.name}`;
      const own = instances.get(id) ?? { hooks: [] };
      instances.set(id, own);
      const outer = instance;
      instance = Object.assign(own, { index: 0, effects: [] });
      const out = node.type(node.props);
      instance = outer;
      pending.push(...own.effects);
      return expand(out, id);
    }
    const p = {};
    for (const [key, value] of Object.entries(node.props))
      p[key] =
        value && typeof value === "object" && key !== "style"
          ? expand(value, `${path}.${key}`)
          : value;
    return { ...node, props: p };
  }
  let pending = [];
  let tree;
  async function render() {
    // Until the effects have nothing more to change.
    for (let i = 0; i < 8; i++) {
      pending = [];
      tree = expand({ type: exported[name], props }, "");
      for (const run of pending) run();
      await flush();
    }
  }
  const nodes = (node = tree) => {
    if (Array.isArray(node)) return node.flatMap(nodes);
    if (!node?.props) return [];
    return [
      node,
      ...Object.values(node.props).flatMap((v) => (typeof v === "object" ? nodes(v) : [])),
    ];
  };
  const find = (type) => nodes().filter((node) => node.type === type);
  return {
    calls,
    opened,
    updater,
    world,
    store,
    props,
    render,
    wake: () => wake(),
    emit: (...args) => emit(status(...args)),
    tree: () => tree,
    banner: () => find("Banner")[0]?.props,
    fallback: () => nodes().some((node) => node.props.id === "today"),
    buttons: () => find("Button").map((node) => node.props.label),
    spoken: () => find("VisuallyHidden")[0]?.props.children,
    bar: () => find("ProgressBar")[0]?.props,
    async press(label, event = { detail: 1 }) {
      const button = find("Button").find((node) => node.props.label === label);
      assert.ok(button, `no "${label}" button`);
      button.props.onClick(event);
      await render();
    },
  };
}

const today = { type: "p", props: { id: "today" } };
async function launch(options, contests = []) {
  const s = screen(
    "LaunchUpdateOffer",
    { contests, downloadUrl: "https://example.test/get", fallback: today },
    options
  );
  await s.render();
  return s;
}

test("the offer has a size and two buttons, and the whole way works", async () => {
  const s = await launch();
  assert.equal(s.banner().title, "Version 6.1.0 is available");
  assert.match(JSON.stringify(s.banner().description), /About 24 MB\./);
  assert.deepEqual(s.buttons(), ["Update now", "Later"]);
  await s.press("Update now");
  assert.deepEqual(s.buttons(), ["Cancel"]);
  s.emit("downloading", { downloaded_bytes: 12_000_000 });
  await s.render();
  assert.equal(s.bar().value, 50);
  assert.equal(s.spoken(), "50 percent downloaded");
  s.emit("ready");
  await s.render();
  assert.equal(s.banner().title, "Ready to install");
  await s.press("Install now");
  assert.equal(s.calls.at(-1), "update_install");
  assert.deepEqual(s.buttons(), []);
});

test("the banner is silent: only the status region speaks", async () => {
  const s = await launch();
  assert.equal(s.banner().role, "group");
  assert.equal(s.spoken(), "Version 6.1.0 is available. About 24 MB.");
});

test("the second half of a double click never cancels", async () => {
  const s = await launch();
  await s.press("Update now");
  await s.press("Cancel", { detail: 2 });
  assert.ok(!s.calls.includes("update_cancel"));
  await s.press("Cancel");
  assert.ok(s.calls.includes("update_cancel"));
  assert.equal(s.banner().title, "Update cancelled");
  assert.deepEqual(s.buttons(), ["Update now", "Later"]);
});

for (const [name, native] of [
  ["an app without the commands", { update_status: () => Promise.reject(new Error("not found")) }],
  [
    "deb, rpm, Store and others",
    { update_status: status("unavailable", { reason: "unsupported_package" }) },
  ],
  ["a build without a key", { update_status: status("unavailable", { reason: "not_configured" }) }],
])
  test(`${name} keeps today's notice and asks the server nothing more`, async () => {
    for (const contests of [[], null, [summary(HOUR)]]) {
      const s = await launch({ native }, contests);
      assert.equal(s.fallback(), true);
      assert.deepEqual(s.calls, ["update_status"]);
    }
  });

test("a release without its file shows today's notice, also after Update now", async () => {
  const missing = status("failed", { reason: "not_published" });
  const s = await launch({ native: { update_check: missing } });
  assert.equal(s.fallback(), true);
  assert.equal(s.banner(), undefined);

  const later = await launch({ native: { update_download: missing } });
  await later.press("Update now");
  assert.equal(later.fallback(), true);

  // Home had no notice of its own, so it gets the same words.
  const home = screen("HomeUpdateOffer", { contests: [] }, { native: { update_check: missing } });
  await home.render();
  assert.equal(home.banner().title, "Update available, install after your exam");
  assert.equal(home.banner().description, "6.0.1 → 6.1.0");
  await home.press("Download");
  assert.equal(home.opened.length, 1);
});

test("a check that failed by itself shows today's notice; a useful reason is said", async () => {
  for (const reason of ["network", "timeout", "bad_file", "busy_other"]) {
    const s = await launch({ native: { update_check: status("failed", { reason }) } });
    assert.equal(s.fallback(), true, reason);
  }
  // The states are the ones the app answers with (updates/status.rs).
  for (const [state, reason] of [
    ["unavailable", "not_writable"],
    ["unavailable", "system_too_old"],
    ["failed", "no_space"],
  ]) {
    const s = await launch({ native: { update_check: status(state, { reason }) } });
    assert.equal(s.banner().title, "Update not installed", reason);
    assert.ok(s.buttons().includes("Open download page"));
  }
});

test("the offer is hidden without an answer, near a contest and during one", async () => {
  const hidden = async (options, contests) => {
    const s = await launch(options, contests);
    assert.equal(s.banner(), undefined);
    assert.equal(s.fallback(), false);
    assert.ok(!s.calls.includes("update_check"));
  };
  await hidden({}, null);
  await hidden({ server: { list: new Error("offline") } }, "ask");
  await hidden({}, [summary(2 * HOUR)]);
  await hidden({}, [summary(-HOUR / 2)]);
  // The server's time is not known, and asking for it failed.
  await hidden({ server: { clock: false } }, [summary(9 * HOUR)]);
  assert.ok((await launch({}, [summary(2 * HOUR + 1)])).banner());
});

test("one session was asked about at launch, so the list is asked for the offer", async () => {
  const s = await launch({ server: { list: [summary(9 * HOUR)] } }, "ask");
  assert.equal(s.calls.filter((call) => call === "contests").length, 1);
  assert.deepEqual(s.buttons(), ["Update now", "Later"]);
});

test("a list the launch screen hands over does not put the clock back", async () => {
  const known = await launch({}, [summary(9 * HOUR)]);
  assert.equal(known.world.clockSets, undefined);
  assert.ok(known.banner());
  const asked = await launch({ server: { list: [summary(9 * HOUR)] } }, "ask");
  assert.equal(asked.world.clockSets, 1);
});

test("a click is judged by the time of the click", async () => {
  const s = await launch({}, [summary(3 * HOUR)]);
  s.world.now += HOUR + 1;
  await s.press("Update now");
  assert.ok(!s.calls.includes("update_download"));
  assert.equal(s.banner(), undefined);
});

test("a download that runs into the two hours is stopped and says why", async () => {
  const s = await launch({}, [summary(3 * HOUR)]);
  await s.press("Update now");
  s.emit("ready");
  await s.render();
  s.world.now += HOUR;
  await s.press("Install now");
  assert.ok(!s.calls.includes("update_install"));
  assert.ok(s.calls.includes("update_cancel"));
  assert.equal(s.banner().title, "Update stopped");
  assert.deepEqual(s.buttons(), ["Later"]);
  await s.press("Later");
  assert.equal(s.banner(), undefined);
});

test("after sleep the contests are asked again before anything is offered", async () => {
  const s = await launch({}, [summary(9 * HOUR)]);
  assert.ok(s.banner());
  s.world.list = new Error("no network yet");
  await assert.rejects(s.wake());
  await s.render();
  assert.equal(s.banner(), undefined);
  s.world.list = [summary(9 * HOUR)];
  await s.wake();
  await s.render();
  assert.ok(s.banner());
});

test("Later works in every step and lasts until the app is opened again", async () => {
  for (const state of [null, "ready", "failed"]) {
    const store = {};
    const s = await launch({ store });
    if (state) {
      await s.press("Update now");
      s.emit(state, { reason: state === "failed" ? "network" : null });
      await s.render();
    }
    await s.press("Later");
    assert.equal(s.banner(), undefined, String(state));
    assert.equal(s.calls.includes("update_cancel"), state === "ready");
    const again = await launch({ store });
    assert.equal(again.banner(), undefined);
    assert.ok(!again.calls.includes("update_check"));
  }
});

test("a failure the person caused is said, with a way on", async () => {
  const s = await launch({ native: { update_download: status("failed", { reason: "network" }) } });
  await s.press("Update now");
  assert.deepEqual(s.buttons(), ["Try again", "Open download page", "Later"]);
  await s.press("Open download page");
  assert.deepEqual(s.opened, ["https://example.test/get"]);
  await s.press("Try again");
  assert.equal(s.calls.filter((call) => call === "update_download").length, 2);
});

test("Home offers a new minor version, and nothing for a patch or no answer", async () => {
  const home = async (latest) => {
    const s = screen("HomeUpdateOffer", { contests: [] }, { latest });
    await s.render();
    return s;
  };
  assert.deepEqual((await home("6.1.0")).buttons(), ["Update now", "Later"]);
  for (const latest of ["6.0.9", "6.0.1", null]) {
    const s = await home(latest);
    assert.equal(s.banner(), undefined);
    assert.ok(!s.calls.includes("update_check"));
  }
  const old = screen(
    "HomeUpdateOffer",
    { contests: [] },
    { native: { update_status: () => Promise.reject(new Error("not found")) } }
  );
  await old.render();
  assert.equal(old.tree(), null);
  assert.deepEqual(old.calls, ["update_status"]);
});

test("Update required offers any version, a patch included, whatever the contests", async () => {
  const offered = [];
  const s = screen(
    "RequiredUpdate",
    { onOffered: (value) => offered.push(value) },
    {
      native: { update_check: status("available", { version: "6.0.2" }) },
      server: { list: new Error("offline"), clock: false },
    }
  );
  await s.render();
  assert.deepEqual(s.buttons(), ["Update now"]);
  assert.equal(offered.at(-1), true);
  await s.press("Update now");
  assert.deepEqual(s.buttons(), ["Cancel"]);
  s.emit("failed", { reason: "network" });
  await s.render();
  assert.deepEqual(s.buttons(), ["Try again"]);
  assert.equal(offered.at(-1), false);
});

test("Update required is as before when the app or the release has no update", async () => {
  for (const native of [
    { update_status: status("unavailable", { reason: "unsupported_package" }) },
    { update_check: status("failed", { reason: "not_published" }) },
  ]) {
    const offered = [];
    const s = screen("RequiredUpdate", { onOffered: (value) => offered.push(value) }, { native });
    await s.render();
    assert.deepEqual(s.buttons(), []);
    assert.equal(offered.at(-1), false);
  }
});
