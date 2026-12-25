import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const componentSource = readFileSync(
  new URL("./Stage12_IntegrityConfirmation.tsx", import.meta.url),
  "utf8"
);
const pageSource = readFileSync(new URL("../../page.tsx", import.meta.url), "utf8");

// Execute the real component with presentation-only dependencies stubbed.
function element(type, props, ...children) {
  return { type, props: { ...props, children } };
}
const component = ts.transpileModule(componentSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React,
    jsxFactory: "element",
  },
}).outputText;
const support = {
  REVIEW_STAGE: 12,
  STAGES: [
    { id: 1, label: "Secure Full-Screen" },
    { id: 5, label: "Application Check" },
  ],
};
// The review marks the rows a blocking report names; it reads the report with labels.ts.
const reviewKeyboard = await import("../../keyboard-outcome.ts");
const reviewLabels = {};
new Function(
  "require",
  "exports",
  ts.transpileModule(readFileSync(new URL("../labels.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
)(() => support, reviewLabels);
const exports = {};
new Function("require", "exports", "element", component)(
  (name) => {
    if (name === "../../support") return support;
    if (name === "../labels") return reviewLabels;
    return new Proxy({}, { get: (_, key) => key });
  },
  exports,
  element
);

function nodes(node) {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  return [node, ...nodes(node.props?.children)];
}
function render(props = {}) {
  return nodes(
    exports.Stage12_IntegrityConfirmation({
      results: { 1: "pass", 5: "pass" },
      onPass() {},
      ...props,
    })
  );
}
function text(node) {
  if (Array.isArray(node)) return node.map(text).join("");
  if (node && typeof node === "object") return text(node.props?.children);
  return typeof node === "string" ? node : "";
}

test("blocked review displays the exact reason locally even with green setup checks", () => {
  const reason = "Keyboard lockdown: interception could not be verified.\nRun device setup again.";
  const tree = render({ blocked: true, blockReason: reason });
  const banner = tree.find((node) => node.type === "Banner");
  assert.equal(banner.props.status, "error");
  assert.equal(banner.props.title, "Contest entry is blocked");
  assert.equal(text(banner.props.description), reason);
  assert.ok(!tree.some((node) => node.type === "Button"));
});

test("a blocked review shows the restore buttons, a passed one does not", () => {
  const recovery = element("EntryRestore", {});
  const has = (props) => render(props).some((node) => node.type === "EntryRestore");
  assert.equal(has({ blocked: true, recovery }), true);
  assert.equal(has({ recovery }), false);
});

test("blocked review has actionable fallback guidance when the reason is unavailable", () => {
  const banner = render({ blocked: true }).find((node) => node.type === "Banner");
  assert.match(text(banner.props.description), /invigilator|organizer/i);
  assert.doesNotMatch(text(banner.props.description), /guidance above/i);
});

test("unblocked review still allows an explicit Continue", () => {
  const tree = render();
  assert.equal(tree.find((node) => node.type === "Banner").props.status, "success");
  assert.ok(tree.some((node) => node.type === "Button" && node.props.label === "Continue"));
});

test("a Mac's review gives the lid and charger advice, unless entry is blocked", () => {
  const has = (props) => render(props).some((node) => node.type === "PowerAdvice");
  assert.equal(has({ platform: "macos" }), true);
  assert.equal(has({ platform: "macos", blocked: true }), false);
  assert.equal(has({ platform: "windows" }), false);
});

test("onboarding passes both native-policy and contest-window reasons into the review", () => {
  const ast = ts.createSourceFile(
    "page.tsx",
    pageSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let review;
  function visit(node) {
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(ast) === "Stage12_IntegrityConfirmation"
    )
      review = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(review);
  const attribute = review.attributes.properties.find(
    (attr) => attr.name?.getText(ast) === "blockReason"
  );
  assert.ok(attribute, "review must receive the block reason, not just a boolean");
  const expression = attribute.initializer.expression.getText(ast);
  const reason = new Function("policyBlock", "entryBlockedMessage", `return ${expression};`);
  assert.equal(reason("native readiness failed", null), "native readiness failed");
  assert.equal(reason(null, "Check-in has not opened yet."), "Check-in has not opened yet.");
});

const labelsExports = {};
const labelsSource = readFileSync(new URL("../labels.ts", import.meta.url), "utf8");
new Function(
  "require",
  "exports",
  ts.transpileModule(labelsSource, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
)(() => ({}), labelsExports);

let lastBlockReport;
function catchLaunchError(error) {
  const ast = ts.createSourceFile(
    "page.tsx",
    pageSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let launchCatch;
  function visit(node) {
    if (ts.isCatchClause(node) && node.block.getText(ast).includes("const rawMsg"))
      launchCatch = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(launchCatch, "test must exercise the actual launch catch block");
  const code = ts.transpileModule(launchCatch.block.getText(ast), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const context = {
    error,
    SessionBindingError: class extends Error {},
    EntryCancelledError: class extends Error {},
    EntryTimeoutError: class extends Error {},
    attempts: { current: () => true },
    attempt: 1,
    setEntryRetryAvailable() {},
    windowMeta: null,
    isTestAccount: false,
    readinessErrorText: labelsExports.readinessErrorText,
    readinessBlockMessage: labelsExports.readinessBlockMessage,
    REVIEW_STAGE: 12,
    setCurrentStage() {},
    setTransitioning() {},
    setReadyForStart() {},
    setPolicyBlock: (message) => {
      result = message;
    },
    readinessBlockKinds: labelsExports.readinessBlockKinds,
    setBlockReport: (report) => {
      lastBlockReport = report;
    },
  };
  let result;
  new Function(...Object.keys(context), code)(...Object.values(context));
  return result;
}

test("actual launch catch preserves and translates the JSON string rejected by Tauri", async () => {
  const report = JSON.stringify({
    decision: "blocked",
    checks: [
      {
        kind: "keyboard_lockdown",
        blocking: true,
        outcome: "fail",
        detail: "Windows keyboard interception did not engage.",
      },
    ],
  });
  // Rust Result<_, String> rejects with a string, not a JavaScript Error.
  const message = await Promise.reject(report).catch(catchLaunchError);
  assert.match(message, /Keyboard lockdown: Windows keyboard interception did not engage/);
  // The kinds travel with the message they belong to (review item 6).
  assert.deepEqual(lastBlockReport, [message, ["keyboard_lockdown"]]);
  assert.doesNotMatch(message, /Readiness policy blocked contest launch/);
  const banner = render({ blocked: true, blockReason: message }).find(
    (node) => node.type === "Banner"
  );
  assert.equal(text(banner.props.description), message);
});

test("actual launch catch preserves native plain-string and JavaScript Error details", () => {
  const detail = "Required desktop protections failed: keyboard hook installation failed.";
  assert.equal(catchLaunchError(detail), detail);
  assert.equal(catchLaunchError(new Error(detail)), detail);
});

test("actual launch catch provides recovery guidance for an empty or unknown rejection", () => {
  for (const error of [undefined, null, "", "  ", new Error("")]) {
    assert.match(catchLaunchError(error), /invigilator|organizer/i);
  }
});

test("readiness error copy includes an unknown check that actually blocks", () => {
  const message = labelsExports.readinessBlockMessage(
    JSON.stringify({
      decision: "blocked",
      checks: [
        {
          kind: "external_display",
          blocking: true,
          outcome: "unknown",
          detail: "Could not verify the Windows display list.",
        },
      ],
    })
  );
  assert.match(message, /External display: Could not verify the Windows display list/);
});

test("readiness error copy does not blame advisory platform warnings for a real block", () => {
  const message = labelsExports.readinessBlockMessage(
    JSON.stringify({
      decision: "blocked",
      checks: [
        {
          kind: "platform",
          blocking: false,
          outcome: "warn",
          detail: "Advisory platform warning.",
        },
        { kind: "camera", blocking: true, outcome: "fail", detail: "Camera is unavailable." },
      ],
    })
  );
  assert.match(message, /Camera: Camera is unavailable/);
  // The candidate never sees an em dash (round 2, item 5).
  assert.doesNotMatch(message, /\u2014/);
  assert.doesNotMatch(message, /platform/i);
});

test("Mac advisory review preserves the exact warning without claiming entry is guaranteed", () => {
  const detail = "Microphone access was declined; continue without microphone.";
  const tree = render({
    platform: "macos",
    results: { 1: "warn", 5: "pass" },
    warningDetails: { 1: detail },
  });
  const summary = tree.find((node) => node.type === "Banner");
  assert.match(summary.props.title, /advisory warning/);
  assert.match(text(summary.props.description), /entry requirements are checked/);
  assert.ok(tree.some((node) => text(node) === detail));
  assert.ok(tree.some((node) => node.type === "Button" && node.props.label === "Continue"));
  const repaired = render({
    platform: "macos",
    results: { 1: "pass", 5: "pass" },
    warningDetails: { 1: detail },
  });
  assert.ok(!repaired.some((node) => text(node) === detail));
  assert.equal(
    repaired.find((node) => node.type === "Banner").props.title,
    "Your setup checks passed"
  );
});

const transpileUi = () =>
  ts.transpileModule(readFileSync(new URL("../ui.tsx", import.meta.url), "utf8"), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.React,
      jsxFactory: "element",
    },
  }).outputText;
function checkLineHarness(delay) {
  let state;
  let initialized = false;
  let effect;
  const timers = new Map();
  const output = {};
  new Function("require", "exports", "element", "setTimeout", "clearTimeout", transpileUi())(
    (name) =>
      name === "react"
        ? {
            useState(initial) {
              if (!initialized) {
                state = initial;
                initialized = true;
              }
              return [
                state,
                (value) => {
                  state = value;
                },
              ];
            },
            useEffect(callback) {
              effect = callback;
            },
          }
        : new Proxy({}, { get: (_, key) => key }),
    output,
    element,
    (callback, ms) => {
      timers.set(1, { callback, ms });
      return 1;
    },
    (id) => timers.delete(id)
  );
  return {
    timers,
    render: () => output.CheckLine({ label: "Camera ready", status: "pass", delay }),
    effect: () => effect(),
  };
}

test("ordinary check rows exist on first render without scheduling a layout insertion", () => {
  const h = checkLineHarness(undefined);
  assert.ok(h.render());
  h.effect();
  assert.equal(h.timers.size, 0);
});

test("explicitly delayed check rows still wait and cancel their timer on unmount", () => {
  const h = checkLineHarness(600);
  assert.equal(h.render(), null);
  const cleanup = h.effect();
  const timer = h.timers.get(1);
  assert.equal(timer.ms, 600);
  timer.callback();
  assert.ok(h.render());
  cleanup();
  assert.equal(h.timers.size, 0);
});

test("blocked review offers the retry beside the reason and marks the check that blocked (D-06)", () => {
  const reason =
    "Your device isn't ready for a secured contest:\nRestricted applications: OBS Studio is running";
  const retry = element("Button", { label: "Retry contest entry" });
  const props = { blocked: true, blockReason: reason, blockedKinds: ["restricted_apps"] };
  const tree = render({ ...props, action: retry });
  const banner = tree.find((node) => node.type === "Banner");
  assert.ok(
    nodes(banner.props.endContent).includes(retry),
    "the action sits in the blocked banner"
  );
  // Revealed once when the block appears: the page is often scrolled to where Continue was.
  let focused = false;
  banner.props.endContent.props.ref({ querySelector: () => ({ focus: () => (focused = true) }) });
  assert.equal(focused, true, "the retry takes focus, which scrolls it into view");
  const row = (label) =>
    tree.find((node) => node.type === "CheckLine" && node.props.label === label);
  // The application check passed during setup, but entry was refused for it.
  assert.equal(row("Application Check").props.status, "fail");
  assert.equal(row("Secure Full-Screen").props.status, "pass");
  // Without a retry to offer, no button appears and nothing takes focus.
  const plain = render(props).find((n) => n.type === "Banner");
  assert.ok(!nodes(plain.props.endContent).some((node) => node.type === "Button"));
  assert.doesNotThrow(() => plain.props.endContent.props.ref({ querySelector: () => null }));
  // A Retry that arrives after the banner mounted gets a fresh holder, so its
  // ref runs again and it still takes focus once (review item 6).
  assert.notEqual(plain.props.endContent.props.key, banner.props.endContent.props.key);
  // Not blocked: nothing in the banner.
  assert.equal(render().find((n) => n.type === "Banner").props.endContent, undefined);
});

test("rows follow the report's check kinds, not the wording of the reason (review item 6)", () => {
  // Rows are marked from kinds, whatever the text says.
  const odd = render({ blocked: true, blockReason: "anything", blockedKinds: ["restricted_apps"] });
  assert.equal(
    odd.find((n) => n.type === "CheckLine" && n.props.label === "Application Check").props.status,
    "fail"
  );
  // Kinds no setup row re-tests appear as their own failed rows.
  const tree = render({
    blocked: true,
    blockReason: "x",
    blockedKinds: ["clock_integrity", "platform", "remote_server"],
  });
  const failed = tree.filter((n) => n.type === "CheckLine" && n.props.status === "fail");
  assert.deepEqual(
    failed.map((n) => n.props.label),
    ["Device clock", "Platform compatibility", "Remote-desktop session"]
  );
  // A server-side refusal (contest window, check-in) names no device check:
  // every row stays as setup found it, and no row is added.
  for (const blockedKinds of [[], undefined]) {
    const server = render({ blocked: true, blockReason: "This contest has ended.", blockedKinds });
    const lines = server.filter((n) => n.type === "CheckLine");
    assert.equal(lines.length, 2);
    assert.ok(lines.every((n) => n.props.status === "pass"));
  }
  // A review that is not blocked never marks anything.
  const open = render({ blockedKinds: ["restricted_apps"] });
  assert.ok(open.filter((n) => n.type === "CheckLine").every((n) => n.props.status === "pass"));
});

test("each blocking check kind marks the setup row that re-tests it", () => {
  // The real stage table, read from support.ts so a renumbering fails here.
  const supportSource = readFileSync(new URL("../../support.ts", import.meta.url), "utf8");
  const stages = Object.fromEntries(
    [...supportSource.matchAll(/\{ id: (\d+), label: "([^"]+)"/g)].map(([, id, label]) => [
      label,
      +id,
    ])
  );
  const expected = {
    external_display: "Display Check",
    keyboard_lockdown: "Keyboard Setup",
    restricted_apps: "Application Check",
    camera: "Camera Setup",
    microphone: "Microphone Check",
    network: "Connection Check",
    network_lockdown: "Connection Check",
  };
  for (const [kind, row] of Object.entries(expected))
    assert.deepEqual(reviewLabels.markBlockedChecks({}, [kind]), { [stages[row]]: "fail" }, kind);
});

test("the blocking kinds are read from the readiness report itself", () => {
  const report = JSON.stringify({
    decision: "blocked",
    checks: [
      { kind: "restricted_apps", blocking: true, detail: "OBS Studio is running\nand Discord" },
      { kind: "camera", blocking: false },
      { kind: "clock_integrity", blocking: true },
    ],
  });
  assert.deepEqual(reviewLabels.readinessBlockKinds(report), [
    "restricted_apps",
    "clock_integrity",
  ]);
  for (const raw of [
    "fixture: lockdown could not be engaged",
    "",
    JSON.stringify({ decision: "allowed", checks: [] }),
  ])
    assert.deepEqual(reviewLabels.readinessBlockKinds(raw), []);
});

test("review guidance keeps asking for help as an addition, and names what is verified (round 2, item 4)", () => {
  const guidance = (stage) => componentSource.match(new RegExp(`\\n  ${stage}: "([^"]+)",`))?.[1];
  assert.equal(
    guidance(3),
    "Keyboard controls need attention. Check your system permissions or ask an invigilator. Keyboard controls are verified again before entry."
  );
  assert.equal(
    guidance(5),
    "The application check reported a warning. Close other apps before entry. Ask an invigilator if you need help."
  );
  assert.equal(
    guidance(8),
    "Presence could not be confirmed cleanly. Stay alone in the camera frame with your face clearly visible. Ask an invigilator if you need help."
  );
  assert.equal(
    reviewKeyboard.LINUX_CONTROL_CHECKED_DETAIL,
    "AMS Access applied and restored the desktop controls it could verify. Linux cannot confirm every shortcut, so setup records a warning; contest entry applies the available controls again."
  );
});

test("a report naming the same kind twice still gives every extra row its own key", () => {
  const tree = render({
    blocked: true,
    blockReason: "x",
    blockedKinds: ["clock_integrity", "clock_integrity"],
  });
  const keys = tree
    .filter((n) => n.type === "CheckLine" && n.props.status === "fail")
    .map((n) => n.props.key);
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys).size, 2);
});

/** What a review shows as full rows, and what as the short list of ready checks. */
function rows(props) {
  const tree = render(props);
  const lines = (list) =>
    list.filter((n) => n.type === "CheckLine").map((n) => [n.props.label, n.props.status]);
  const short = tree.find((n) => n.type === "Grid");
  const inShort = lines(nodes(short));
  return { full: lines(tree).slice(0, lines(tree).length - inShort.length), short: inShort };
}
test("ready checks are a short list, what needs attention stays a full row above it", () => {
  support.STAGES.push({ id: 9, label: "Microphone Check" }, { id: 10, label: "Connection Check" });
  try {
    assert.deepEqual(rows({ results: { 1: "pass", 5: "pass", 9: "pass", 10: "pass" } }), {
      full: [],
      short: [
        ["Secure Full-Screen", "pass"],
        ["Application Check", "pass"],
        ["Microphone Check", "pass"],
        ["Connection Check", "pass"],
      ],
    });
    // A check without a result is not ready, and is never shown as that.
    assert.deepEqual(rows({ results: { 1: "pass", 9: "pass", 10: "warn" } }), {
      full: [
        ["Connection Check", "warn"],
        ["Application Check", "unknown"],
      ],
      short: [
        ["Secure Full-Screen", "pass"],
        ["Microphone Check", "pass"],
      ],
    });
    const blocked = rows({
      results: { 1: "pass", 5: "pass", 9: "pass", 10: "pass" },
      blocked: true,
      blockReason: "x",
      blockedKinds: ["restricted_apps", "clock_integrity"],
    });
    assert.deepEqual(blocked.full, [
      ["Device clock", "fail"],
      ["Application Check", "fail"],
    ]);
    assert.equal(blocked.short.length, 3);
  } finally {
    support.STAGES.length = 2;
  }
});

/** The conditions under which page.tsx shows an element, from its source. */
function shownWhen(tag, title) {
  const ast = ts.createSourceFile(
    "page.tsx",
    pageSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const found = [];
  const values = new Map();
  (function visit(node) {
    if (ts.isVariableDeclaration(node) && node.initializer)
      values.set(node.name.getText(ast), node.initializer.getText(ast));
    if (
      ts.isJsxSelfClosingElement(node) &&
      node.tagName.getText(ast) === tag &&
      (!title || node.getText(ast).includes(title))
    )
      found.push(node);
    ts.forEachChild(node, visit);
  })(ast);
  assert.equal(found.length, 1, `${tag} is in the page once`);
  const conditions = [];
  for (let node = found[0]; node.parent; node = node.parent)
    if (
      ts.isBinaryExpression(node.parent) &&
      node.parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      node.parent.right === node
    )
      conditions.push(node.parent.left.getText(ast));
  assert.ok(conditions.length);
  const own = values.has("reviewOnScreen")
    ? `const reviewOnScreen = ${values.get("reviewOnScreen")};`
    : "";
  return (state) => {
    const all = { REVIEW_STAGE: 11, setupAccessReady: true, dryRunComplete: false, ...state };
    return Boolean(
      new Function(
        ...Object.keys(all),
        `${own} return ${conditions.map((c) => `(${c})`).join("&&")}`
      )(...Object.values(all))
    );
  };
}
test("the reason of a blocked entry stands once: in the review, or else in the page's banner", () => {
  const banner = shownWhen("Banner", "Setup needs your attention");
  const review = shownWhen("Stage12_IntegrityConfirmation");
  for (let currentStage = 1; currentStage <= 12; currentStage++)
    // Without the checks the review is not on screen, for example before check-in opens.
    for (const canRunChecks of [true, false]) {
      const state = { currentStage, canRunChecks, policyBlock: "OBS Studio is running" };
      const where = `step ${currentStage}, checks ${canRunChecks}`;
      assert.equal(review(state), currentStage === 11 && canRunChecks, where);
      assert.equal(banner(state), !review(state), where);
      assert.equal(banner({ ...state, policyBlock: null }), false, where);
    }
});

test("a block that arrives at the review is a new alert, so it is read out", () => {
  const key = (props) => render(props).find((n) => n.type === "Banner").props;
  const [open, blocked] = [key({}), key({ blocked: true, blockReason: "x" })];
  assert.equal(blocked.status, "error"); // An error banner has the role alert.
  assert.notEqual(open.key, blocked.key);
});

const setupFile = (name) => readFileSync(new URL(`../../${name}`, import.meta.url), "utf8");
/** Every text of a file, without its comments, imports and code. */
function textsOf(name) {
  const texts = [];
  const ast = ts.createSourceFile(name, setupFile(name), ts.ScriptTarget.Latest, true);
  (function visit(node) {
    if (ts.isImportDeclaration(node)) return;
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddleOrTemplateTail(node) ||
      ts.isJsxText(node)
    )
      texts.push(node.text.replace(/\s+/g, " ").trim());
    ts.forEachChild(node, visit);
  })(ast);
  return texts.filter(Boolean);
}
test("setup speaks of an invigilator, and keeps the names of what is recorded", () => {
  const files = ["", "components/", "components/stages/"].flatMap((folder) =>
    readdirSync(new URL(`../../${folder}`, import.meta.url))
      .filter((file) => /\.tsx?$/.test(file))
      .map((file) => folder + file)
  );
  assert.ok(files.length > 30);
  const old = files.flatMap((file) =>
    textsOf(file)
      .filter((text) => /proctor/i.test(text))
      .map((text) => `${file}: ${text}`)
  );
  const recorded = [
    "page.tsx: log_proctoring_event",
    "components/stages/Stage8_FaceCalibration.tsx: log_proctoring_event",
    "face-review.ts: Candidate requested manual proctor review after the face calibration check.",
  ];
  assert.deepEqual([...new Set(old)].sort(), recorded.sort());
});

test("the words for the state of a check, and the name of the face step", () => {
  const ui = {};
  new Function("require", "exports", "element", transpileUi())(
    () => new Proxy({}, { get: (_, key) => key }),
    ui,
    element
  );
  assert.deepEqual(
    ["pass", "warn", "fail", "checking", "unknown"].map((s) => ui.statusPresentation(s).label),
    ["Ready", "Warning", "Must fix", "Checking", "Not checked"]
  );
  assert.equal(labelsExports.PHASE_FRIENDLY_NAME["Identity Scan"], "Face and presence check");
});

test("each step gives its instruction itself, the page adds none", () => {
  assert.doesNotMatch(pageSource + setupFile("support.ts"), /STAGE_META/);
  // What only the page said is now said by the step.
  const says = (file) => textsOf(`components/stages/${file}.tsx`).join(" ");
  assert.match(says("Stage8_FaceCalibration"), /Your face position is checked on this device\./);
  assert.match(says("Stage10_AudioVerification"), /Allow it when prompted/);
  assert.match(says("Stage11_NetworkValidation"), /Make sure your internet connection is stable\./);
});

test("the display check shows the screen, not its technical data", () => {
  const output = {};
  const source = setupFile("components/stages/Stage2_MonitorDetection.tsx");
  new Function(
    "require",
    "exports",
    "element",
    "window",
    ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        jsxFactory: "element",
        jsxFragmentFactory: "'Fragment'",
      },
    }).outputText
  )(
    (name) =>
      name === "react"
        ? {
            useState: (value) => [value, () => {}],
            useRef: (current) => ({ current }),
            useCallback: (callback) => callback,
            useEffect() {},
          }
        : name === "../../readiness-action"
          ? { readinessAction: () => ({ decision: "pending" }) }
          : name === "../../use-waiver-watch"
            ? { useWaiverWatch() {} }
            : new Proxy({}, { get: (_, key) => key }),
    output,
    element,
    { screen: { width: 1280, height: 800, colorDepth: 24 } }
  );
  const shown = nodes(output.Stage2_MonitorDetection({ policy: null }));
  assert.deepEqual(
    shown.filter((n) => n.type === "MetadataListItem").map((n) => n.props.label),
    ["Primary display"]
  );
});

test("the rail knows whether the contest or the student's device is what blocks", () => {
  const ast = ts.createSourceFile(
    "page.tsx",
    pageSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let given;
  (function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "ProgressBar")
      given = node.attributes.properties.find((a) => a.name?.getText(ast) === "blocked");
    ts.forEachChild(node, visit);
  })(ast);
  const blockedBy = (policyBlock, entryBlockedMessage) =>
    new Function(
      "policyBlock",
      "entryBlockedMessage",
      "blocked",
      `return ${given.initializer.expression.getText(ast)}`
    )(policyBlock, entryBlockedMessage, Boolean(policyBlock) || Boolean(entryBlockedMessage));
  assert.equal(blockedBy(null, "This contest has ended."), "contest");
  assert.equal(blockedBy("OBS Studio is running", null), true);
  assert.equal(blockedBy("OBS Studio is running", "This contest has ended."), true);
  assert.equal(blockedBy(null, null), false);
});

test("a practice without the network protection shows a warning, and help still hears of the failure", () => {
  const output = {};
  new Function(
    "require",
    "exports",
    "element",
    ts.transpileModule(setupFile("components/DryRunSummary.tsx"), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.React,
        jsxFactory: "element",
      },
    }).outputText
  )(
    (name) =>
      name === "react"
        ? { useState: (value) => [value, () => {}] }
        : name === "../support"
          ? support
          : name === "./ui"
            ? { statusPresentation: (status) => ({ label: status, variant: status }) }
            : new Proxy({}, { get: (_, key) => key }),
    output,
    element
  );
  const summary = (networkOutcome, results = { 1: "pass", 5: "pass" }) => {
    const tree = nodes(output.DryRunSummary({ results, networkOutcome, onDone() {} }));
    const row = (label) => tree.find((n) => n.props.as === "li" && n.props.key === label);
    const dot = (label) => nodes(row(label)).find((n) => n.type === "StatusDot").props.label;
    return { tree, dot };
  };
  const failed = summary("failed");
  assert.equal(failed.dot("Network Lockdown"), "warn");
  assert.equal(summary("ok").dot("Network Lockdown"), "pass");
  assert.equal(summary("ok", { 1: "pass", 5: "fail" }).dot("Application Check"), "fail");
  const help = failed.tree.find((n) => n.type === "HelpRequestModal");
  assert.equal(help.props.details.checks["Network Lockdown"], "fail");
  assert.ok(failed.tree.some((n) => n.type === "Button" && n.props.label === "Get help"));
});
