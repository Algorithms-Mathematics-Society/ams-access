import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as programCheck from "../../program-check.ts";
import * as programScan from "../../../../../lib/program-scan.ts";

const code = ts.transpileModule(
  readFileSync(new URL("./Stage5_RestrictedApps.tsx", import.meta.url), "utf8"),
  {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "element",
      jsxFragmentFactory: "Fragment",
    },
  }
).outputText;

const CHROME = {
  key: "chrome",
  program: "Google Chrome",
  category: "browser",
  place: "behind",
  over_exam: "no",
};

/** The real step with hooks that keep their state, and the desktop side in `native`. */
async function step({ native, platform = "Win32", ...props }) {
  const hooks = [];
  const sent = [];
  const went = [];
  const permitted = [];
  let watch = null;
  let told = null;
  let at = 0;
  let dirty = false;
  let tree;
  let effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const slot = (make) => (hooks[at++] ??= make());
  const react = {
    useState(initial) {
      const cell = slot(() => ({ value: typeof initial === "function" ? initial() : initial }));
      cell.set ??= (next) => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(value, cell.value)) dirty = true;
        cell.value = value;
      };
      return [cell.value, cell.set];
    },
    useRef: (current) => slot(() => ({ current })),
    useCallback(callback, deps) {
      const cell = slot(() => ({}));
      if (!same(cell.deps, deps)) Object.assign(cell, { callback, deps });
      return cell.callback;
    },
    useEffect(effect, deps) {
      const cell = slot(() => ({}));
      if (same(cell.deps, deps)) return;
      cell.deps = deps;
      effects.push(() => {
        cell.stop?.();
        cell.stop = effect();
      });
    },
    Fragment: "Fragment",
  };
  const output = {};
  new Function(
    "require",
    "exports",
    "element",
    "Fragment",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "navigator",
    "window",
    code
  )(
    (name) => {
      if (name === "react") return react;
      if (name === "../../program-check") return programCheck;
      if (name === "@/lib/program-scan") return programScan;
      if (name === "../../use-waiver-watch")
        return {
          useWaiverWatch: (stopped, checks, _use, report) => {
            watch = stopped ? checks : null;
            told = stopped ? report : null;
          },
        };
      if (name === "@/lib/contest-allowances")
        return { permitPrograms: (_store, ...args) => permitted.push(args) };
      if (name === "../../support")
        return {
          invoke: async (command, args) => {
            sent.push([command, args]);
            if (!(command in native)) throw Error(`Command ${command} not found`);
            return native[command](args);
          },
          withNullableTimeout: (promise) => promise.catch(() => null),
        };
      return new Proxy({}, { get: (_, key) => key });
    },
    output,
    (type, attributes, ...children) => ({ type, props: attributes ?? {}, children }),
    "Fragment",
    (callback) => setImmediate(callback),
    clearImmediate,
    () => 1,
    () => {},
    { platform },
    { location: { search: "?contestId=c1" }, localStorage: {} }
  );
  const all = { onPass: () => went.push("pass"), onWarn: () => went.push("warn"), ...props };
  async function settle() {
    for (let i = 0; i < 20; i++) {
      do {
        dirty = false;
        at = 0;
        effects = [];
        tree = output.Stage5_RestrictedApps(all);
        for (const run of effects) run();
      } while (dirty);
      await new Promise((done) => setImmediate(done));
    }
  }
  const nodes = (node) =>
    Array.isArray(node)
      ? node.flatMap(nodes)
      : node && typeof node === "object"
        ? [node, ...node.children.flatMap(nodes)]
        : [];
  await settle();
  return {
    sent,
    went,
    permitted,
    /** The permissions that the step waits for, or null. */
    watch: () => watch,
    told: () => told,
    buttons: () =>
      nodes(tree)
        .filter((it) => it.type === "Button")
        .map((it) => it.props.label),
    lines: () =>
      nodes(tree)
        .filter((it) => it.type === "CheckLine")
        .map((it) => it.props.label),
    says: () =>
      nodes(tree)
        .filter((it) => it.type === "Banner")
        .map((it) => it.props.description),
    titles: () =>
      nodes(tree)
        .filter((it) => it.type === "Banner")
        .map((it) => it.props.title),
    async click(label) {
      const button = nodes(tree).find((it) => it.type === "Button" && it.props.label === label);
      assert.ok(button, label);
      button.props.onClick();
      await settle();
    },
  };
}
const scan = (more) => () => ({ found: [], clean: true, ...more });
const notesOf = (it) =>
  it.sent
    .filter(([command]) => command === "note_programs_still_open")
    .map(([, { programs }]) => programs);

test("a desktop side that does not fill the list goes on by itself, as before", async () => {
  for (const more of [{}, { open: null }, { open: [] }]) {
    const it = await step({ native: { scan_processes: scan(more) } });
    assert.deepEqual(it.went, ["pass"]);
    assert.deepEqual(
      it.sent.map(([command]) => command),
      ["scan_processes", "get_remote_desktop_warning", "note_programs_still_open"]
    );
  }
  const blocked = await step({
    native: { scan_processes: scan({ clean: false, found: ["anydesk"], open: null }) },
  });
  assert.equal(blocked.told(), null, "the person can still close it alone");
  await blocked.click("Check apps again");
  await blocked.click("Check apps again");
  assert.deepEqual(blocked.told(), {
    check: "restricted_apps",
    reason: "restricted_application_detected",
    detail: "restricted applications: anydesk",
  });
  assert.deepEqual(blocked.lines(), ["AnyDesk"]);
  assert.deepEqual(blocked.buttons(), ["Check apps again"], "only staff can permit this one");
  assert.deepEqual(blocked.went, []);
  assert.deepEqual(blocked.watch(), ["restricted_apps", "remote_server"]);
});

const REMOTE = "Remote Desktop is switched on in Windows.";
test("Remote Desktop is told beside the programs, while it can still be switched off", async () => {
  let on = REMOTE;
  const native = { scan_processes: scan(), get_remote_desktop_warning: () => on };
  const it = await step({ native });
  assert.deepEqual([it.says(), it.went], [[REMOTE], []], "nobody passes without having read it");
  assert.deepEqual(it.buttons(), ["Check again", "Continue"], "the launch decides, as before");
  assert.deepEqual(it.watch(), ["restricted_apps", "remote_server"]);
  await it.click("Check again");
  assert.deepEqual(it.went, []);
  on = null;
  await it.click("Check again");
  assert.deepEqual([it.says(), it.went], [[], ["pass"]]);

  on = REMOTE;
  const goesOn = await step({ native });
  await goesOn.click("Continue");
  assert.deepEqual(goesOn.went, ["warn"]);
  // A program that has to be closed still has to be closed.
  const found = scan({ clean: false, found: ["anydesk"] });
  const both = await step({ native: { ...native, scan_processes: found } });
  assert.deepEqual([both.says()[1], both.buttons()], [REMOTE, ["Check apps again"]]);
  // A look at the programs that failed goes on by itself, but not over this.
  const failed = await step({ native: { ...native, scan_processes: scan({ clean: false }) } });
  assert.deepEqual(failed.went, []);
  assert.deepEqual(failed.buttons(), ["Try the check again", "Continue"]);
});

test("the console hears of programs only when they stop the person", async () => {
  const native = { get_remote_desktop_warning: () => REMOTE };
  const look = async (scanned, props = {}) => {
    const it = await step({ native: { ...native, scan_processes: scan(scanned) }, ...props });
    const again = it.buttons().find((label) => /again/.test(label));
    await it.click(again);
    await it.click(again);
    return it.told();
  };
  const must = { clean: false, found: ["anydesk"] };
  assert.equal((await look({ open: [CHROME] })) ?? null, null, "only Remote Desktop is on");
  assert.equal((await look(must, { allowed: true })) ?? null, null, "the programs are permitted");
  assert.match((await look(must)).detail, /anydesk/);
});

test("the review names Remote Desktop, and no app that would have to be closed", async () => {
  const native = { scan_processes: scan(), get_remote_desktop_warning: () => REMOTE };
  const details = [];
  const it = await step({ native, onWarn: (detail) => details.push(detail) });
  await it.click("Continue");
  assert.deepEqual(details, [REMOTE]);
});

test("nothing is told about Remote Desktop where it is permitted, or is no setting", async () => {
  const native = { scan_processes: scan(), get_remote_desktop_warning: () => REMOTE };
  for (const props of [
    { remoteAllowed: true },
    { platform: "MacIntel" },
    { platform: "Linux x86_64" },
  ]) {
    const it = await step({ native, ...props });
    assert.deepEqual([it.says(), it.went], [[], ["pass"]]);
    assert.ok(!it.sent.some(([command]) => command === "get_remote_desktop_warning"));
  }
});

test("staff permit what is open when the person goes on, and the exam page knows it", async () => {
  const native = { scan_processes: scan({ clean: false, found: ["anydesk", "Foo"] }) };
  for (const practice of [false, true]) {
    const it = await step({ allowed: true, practice, native });
    assert.deepEqual(it.permitted, []);
    assert.equal(it.watch(), null, "nothing to wait for");
    await it.click("Continue with organizer approval");
    assert.deepEqual(it.went, ["warn"]);
    assert.deepEqual(it.permitted, practice ? [] : [["c1", ["anydesk", "Foo"]]]);
    // The review says that, and not "Close other apps before entry".
    const details = [];
    const again = await step({ allowed: true, practice, native, onWarn: (d) => details.push(d) });
    await again.click("Continue with organizer approval");
    assert.deepEqual(details, ["Your organizer permitted these apps."]);
  }
});

test("on Linux the person is told that a permitted program can still be closed", async () => {
  const native = { scan_processes: scan({ clean: false, found: ["anydesk"] }) };
  const linux = await step({ allowed: true, platform: "Linux x86_64", native });
  assert.match(linux.says()[0], /Save your work in them first/);
  for (const platform of ["Win32", "MacIntel"]) {
    const it = await step({ allowed: true, platform, native });
    assert.deepEqual(it.says(), ["You can continue with them open."]);
  }
});

test("a scan that could not read the programs is told as that, not as a clean one", async () => {
  const it = await step({ native: { scan_processes: scan({ clean: false }) } });
  assert.deepEqual(it.lines(), ["Restricted applications: not checked"]);
  assert.deepEqual(it.went, ["warn"], "and the person goes on");
});

test("an open program is named, asked for twice, and then noted once", async () => {
  const notes = [];
  const it = await step({
    native: {
      scan_processes: scan({ open: [CHROME] }),
      note_programs_still_open: (note) => void notes.push(note),
    },
  });
  assert.deepEqual(it.lines(), ["Google Chrome"]);
  assert.deepEqual(it.buttons(), ["Check apps again"], "nobody passes without having been asked");
  await it.click("Check apps again");
  assert.deepEqual(it.buttons(), ["Check apps again"]);
  await it.click("Check apps again");
  await it.click("Continue");
  assert.deepEqual(it.went, ["warn"]);
  assert.deepEqual(notes, [
    { programs: [{ key: "chrome", place: "behind", asked: "asked_to_close", tries: 2 }] },
  ]);
});

test("closed after the first question: no note and the step passes", async () => {
  let open = [CHROME];
  const it = await step({ native: { scan_processes: () => scan({ open })() } });
  open = [];
  await it.click("Check apps again");
  assert.deepEqual(it.went, ["pass"]);
  assert.deepEqual(notesOf(it), [[]]);
});

test("however the step ends, an older note is replaced", async () => {
  const ends = {
    clean: scan(),
    "could not run": () => {
      throw Error("no answer");
    },
  };
  for (const [name, scan_processes] of Object.entries(ends)) {
    for (const practice of [false, true]) {
      const it = await step({ practice, native: { scan_processes } });
      assert.equal(it.went.length, 1, name);
      assert.deepEqual(notesOf(it), [[]], name);
    }
  }
  // Permitted by staff: nothing was asked, so there is nothing to note.
  const found = scan({ clean: false, found: ["anydesk"] });
  const it = await step({ allowed: true, native: { scan_processes: found } });
  assert.deepEqual(notesOf(it), [], "the step goes on");
  await it.click("Continue with organizer approval");
  assert.deepEqual(notesOf(it), [[]]);
});

test("a desktop side without the note, and a practice run, let the person go on", async () => {
  for (const practice of [false, true]) {
    const it = await step({ practice, native: { scan_processes: scan({ open: [CHROME] }) } });
    await it.click("Check apps again");
    await it.click("Check apps again");
    await it.click("Continue");
    assert.deepEqual(it.went, ["warn"]);
    assert.deepEqual(
      notesOf(it).map((programs) => programs.length),
      [practice ? 0 : 1]
    );
  }
});

test("on a Mac a click asks the program to close, and only a click", async () => {
  const close = "I saved my work: close Google Chrome";
  const notes = [];
  let answer = false;
  const native = {
    scan_processes: scan({ open: [CHROME] }),
    ask_program_to_close: () => answer,
    note_programs_still_open: (note) => void notes.push(note),
  };
  const it = await step({ platform: "MacIntel", native });
  assert.ok(it.buttons().includes(close));
  assert.ok(it.sent.every(([command]) => command === "scan_processes"));
  await it.click(close);
  assert.deepEqual(it.lines(), ["Google Chrome: please close it yourself"]);
  answer = true;
  await it.click(close);
  assert.deepEqual(
    it.sent.filter(([command]) => command === "ask_program_to_close").map(([, args]) => args),
    [{ key: "chrome" }, { key: "chrome" }]
  );
  await it.click("Check apps again");
  await it.click("Check apps again");
  await it.click("Continue");
  assert.equal(notes[0].programs[0].asked, "close_requested");

  // An app without that command: the button goes, nothing else happens.
  delete native.ask_program_to_close;
  const older = await step({ platform: "MacIntel", native });
  await older.click(close);
  assert.deepEqual(older.buttons(), ["Check apps again"]);
  assert.deepEqual(older.went, []);
});

test("only the first group has to be closed, and the second is called a second one only then", async () => {
  const titles = async (found, open, props) =>
    (
      await step({
        ...props,
        native: { scan_processes: scan({ clean: found.length === 0, found, open }) },
      })
    ).titles();
  assert.deepEqual(await titles(["anydesk"], [CHROME]), [
    "You must close these",
    "Close these too, if you can",
  ]);
  assert.deepEqual(await titles(["anydesk"], []), ["You must close these"]);
  assert.deepEqual(await titles([], [CHROME]), ["Close these if you can"]);
  // Staff permitted the first group: nothing there has to be closed.
  assert.deepEqual(await titles(["anydesk"], [CHROME], { allowed: true }), [
    "Your organizer permitted these apps",
    "Close these if you can",
  ]);
  assert.equal(
    (await titles(["anydesk"], [], { allowed: true }))[0],
    "Your organizer permitted these apps"
  );
});

test("beside apps that must be closed, nobody is told that they can continue", async () => {
  const found = ["anydesk"];
  for (const practice of [false, true]) {
    const both = await step({
      practice,
      native: { scan_processes: scan({ clean: false, found, open: [CHROME] }) },
    });
    const alone = await step({ practice, native: { scan_processes: scan({ open: [CHROME] }) } });
    for (const it of [both, alone]) {
      await it.click("Check apps again");
      await it.click("Check apps again");
    }
    assert.deepEqual(both.buttons(), ["Check apps again"]);
    assert.doesNotMatch(both.says()[1], /You can continue/);
    assert.match(both.says()[1], /These do not stop you/);
    assert.match(alone.says()[0], /You can continue/);
    for (const it of [both, alone])
      assert.equal(/invigilator will see/.test(it.says().at(-1)), !practice);
  }
});
