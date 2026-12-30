// Home's first scan is made with a baseline policy, where nearly everything is only
// a warning. What setup refuses must not be told there as "eligible to enter".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as blocking from "./readiness-blocking.ts";
import * as advisories from "./readiness-advisories.ts";
import { deriveContestantReadiness } from "./readiness-context.ts";
import * as states from "./readiness-status.ts";

// Written by core-rs itself, see policy-parity.test.mjs in @ams/api-client.
const rules = JSON.parse(
  readFileSync(new URL("../../../../../../packages/policy-fixtures.json", import.meta.url), "utf8")
);
const ELIGIBLE = /eligible to enter/;
const CONTEST_DECIDES =
  "Most contests do not allow what was found. Setup decides by the contest’s rules.";
const OBS = {
  restricted_apps: {
    reason: "restricted_application_detected",
    detail: "restricted applications: obs",
  },
};
const NO_CAMERA = { camera: { reason: "camera_unavailable", detail: "camera unavailable" } };
const NO_MIC = {
  microphone: { reason: "microphone_unavailable", detail: "microphone unavailable" },
};
const NOT_READ = { reason: "probe_unavailable", detail: "readiness probe did not return a result" };

/** A report as core-rs makes it: `evaluate_requirement` for each check of the policy. */
function report(platform, found, profile = "internal_pilot", permitted = []) {
  const checks = Object.entries(rules[`${profile}/${platform}`]).map(([kind, rule]) => {
    const { required, severity } = permitted.includes(kind)
      ? { required: false, severity: "warning" }
      : rule;
    const problem = found[kind];
    const blocks = required && severity === "block";
    const outcome = !problem ? "pass" : (problem.outcome ?? (blocks ? "fail" : "warn"));
    return {
      ...{ kind, required, severity, outcome, blocking: outcome === "fail" },
      ...{ reason: problem?.reason ?? null, detail: problem?.detail ?? null },
    };
  });
  const blocked = checks.some((check) => check.blocking);
  const open = checks.some((check) => check.outcome !== "pass");
  return {
    policy_profile: profile,
    decision: blocked ? "blocked" : open ? "allowed_with_warnings" : "allowed",
    checks,
    required_checks: checks.filter((check) => check.required),
    optional_checks: checks.filter((check) => !check.required),
  };
}

const firstState = (value) => [typeof value === "function" ? value() : value, () => {}];
const invoked = [];
function component(path, useState = firstState) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  const known = {
    react: {
      memo: (fn) => fn,
      useState,
      useMemo: (compute) => compute(),
      useCallback: (fn) => fn,
      useRef: (value) => ({ current: value }),
      useEffect() {},
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "@ams/api-client": { invoke: async (...call) => void invoked.push(call) },
    "./readiness-advisories": advisories,
    "./readiness-blocking": blocking,
    "./readiness-status": states,
    "./utils": {
      readinessCheckCopy: (kind) => ({ label: `label of ${kind}`, fail: "Failed" }),
      getThemeColors: () => ({}),
    },
    "@/lib/use-app-version": { useAppVersion: () => ({ version: "1", source: "native" }) },
    "@/app/session/contest/restricted-apps": {
      appList: (names) => names.join(" and "),
      trayHint: () => null,
    },
  };
  new Function("require", "exports", outputText)(
    (name) => known[name] ?? new Proxy({}, { get: (_, key) => key }),
    exports
  );
  return exports;
}
const nodes = (node) =>
  Array.isArray(node)
    ? node.flatMap(nodes)
    : node && typeof node === "object"
      ? [node, ...nodes(node.props?.children)]
      : [];
const { ReadinessWidget, ReadinessItem } = component("./ReadinessPanel.tsx");

/** The name of a warning, without the hidden "Resolve" of one that opens its guide. */
const warningName = ({ props: { label } }) =>
  typeof label === "string" ? label : label.props.children.at(-1);

/** What Home shows for a report, and for what was measured after it. */
function home(platform, made, later = {}) {
  const blocks = (key) => blocking.checkBlocksEntry(key, made, platform);
  const readiness = Object.fromEntries(
    Object.entries(blocking.CHECK_KINDS).map(([key, kind]) => [
      key,
      states.readinessStatusForOutcome(made.checks.find((check) => check.kind === kind).outcome),
    ])
  );
  Object.assign(readiness, later);
  const context = deriveContestantReadiness({
    readiness,
    report: made,
    entryWindowStatus: null,
    blocks,
  });
  const all = nodes(
    ReadinessWidget({
      readiness,
      report: made,
      blocks,
      context,
      theme: "light",
      onSettingsRedirect() {},
      onResolve() {},
    })
  );
  const rows = all
    .filter((node) => node.type === ReadinessItem)
    .map(({ props }) => [props.label, ReadinessItem(props).props["aria-label"]]);
  const saying = (word) => rows.filter(([, says]) => says.includes(word)).map(([label]) => label);
  return {
    readiness,
    fixes: advisories.readinessFindings(readiness, made, blocks).fixes,
    context,
    message: context.message,
    summary: all.find((node) => node.props?.type === "large").props.children,
    order: rows.map(([label]) => label),
    says: Object.fromEntries(rows),
    mustFix: saying("Must fix"),
    contestDecides: saying("Not allowed in most contests"),
    warned: saying("Warning"),
    unverified: saying("Not verified"),
    // Rows of the list under "Warnings to review".
    listed: all.filter((node) => node.type === "ListItem").map(warningName),
  };
}

test("an open restricted app from the first scan must be fixed, on every system", () => {
  for (const platform of ["windows_no_firewall", "macos", "linux"]) {
    const shown = home(platform, report(platform, OBS));
    assert.deepEqual(shown.mustFix, ["Restricted apps"], platform);
    assert.deepEqual(shown.listed, [], platform);
    assert.equal(shown.message, "Fix 1 required check before entering.", platform);
    assert.equal(shown.context.status, "needs_action", platform);
    assert.equal(shown.summary, "1 check needs attention", platform);
  }
});

test("a missing camera must be fixed where a contest needs one, and is a warning on Linux", () => {
  for (const platform of ["windows", "windows_no_firewall", "macos"]) {
    const shown = home(platform, report(platform, NO_CAMERA));
    assert.deepEqual(shown.mustFix, ["Camera"], platform);
    assert.deepEqual(shown.listed, [], platform);
    assert.equal(shown.message, "Fix 1 required check before entering.", platform);
  }
  const shown = home("linux", report("linux", NO_CAMERA));
  assert.deepEqual(shown.mustFix, []);
  assert.deepEqual(shown.listed, ["label of camera"]);
  assert.equal(shown.message, "1 advisory warning. Device is eligible to enter.");
});

test("a failed microphone leaves the device eligible, from the scan and from Settings", () => {
  for (const platform of ["windows", "macos", "linux"]) {
    const scanned = home(platform, report(platform, NO_MIC));
    assert.deepEqual(scanned.mustFix, [], platform);
    assert.deepEqual(scanned.listed, ["label of microphone"], platform);
    assert.equal(scanned.message, "1 advisory warning. Device is eligible to enter.", platform);
    // Home's scan does not open the microphone, the test in Settings does.
    const unread = report(platform, { microphone: NOT_READ });
    assert.equal(home(platform, unread).message, scanned.message);
    const tested = home(platform, unread, { mic: "fail" });
    assert.deepEqual(tested.warned, ["Microphone"], platform);
    assert.deepEqual(tested.listed, [], "once, not in both places");
    assert.equal(tested.message, scanned.message, platform);
  }
});

test("one that blocks and one warning: each once, and only the first is counted to fix", () => {
  const made = report("linux", { ...OBS, ...NO_MIC });
  const shown = home("linux", made);
  assert.deepEqual(shown.mustFix, ["Restricted apps"]);
  assert.deepEqual(shown.listed, ["label of microphone"]);
  assert.equal(shown.message, "Fix 1 required check before entering.");
  assert.equal(shown.context.failedRequired, 1);
  assert.equal(shown.context.failedOptional, 1);
  // What must be fixed stands first, also when the warning is a row of the same list.
  const tested = home("linux", made, { mic: "fail" });
  assert.deepEqual(tested.order.slice(0, 2), ["Restricted apps", "Microphone"]);
  assert.deepEqual(tested.listed, []);
  assert.equal(tested.context.failedOptional, 1);
});

test("a finding without a row of its own gets one, with what to do", () => {
  const detail = "A second or wireless display is connected: disconnect it to continue.";
  const found = { external_display: { reason: "external_display_detected", detail } };
  const shown = home("windows", report("windows", found));
  assert.deepEqual([shown.mustFix, shown.warned], [[], []]);
  assert.deepEqual(shown.contestDecides, ["label of external_display"]);
  // Measured only when Home opens: the row stays after the display is unplugged.
  assert.equal(
    shown.says["label of external_display"],
    `label of external_display: Not allowed in most contests. ${detail} Setup checks this again and decides by the contest’s rules.`
  );
  assert.doesNotMatch(home("linux", report("linux", OBS)).says["Restricted apps"], /again/);
  assert.doesNotMatch(shown.says["label of external_display"], /^Resolve/, "there is no guide");
  assert.deepEqual(shown.listed, []);
  assert.equal(shown.message, CONTEST_DECIDES);
  assert.equal(shown.summary, "1 check needs attention");
  // A contest on macOS lets the student in with it.
  const mac = home("macos", report("macos", found));
  assert.deepEqual(mac.listed, ["label of external_display"]);
  assert.match(mac.message, ELIGIBLE);
});

test("what a contest can allow is neither to fix nor harmless, and is not counted to fix", () => {
  const both = { external_display: NO_ROW.external_display, remote_server: NO_ROW.remote_server };
  for (const platform of ["windows", "windows_no_firewall"]) {
    const shown = home(platform, report(platform, both));
    assert.deepEqual([shown.mustFix, shown.warned, shown.listed], [[], [], []], platform);
    assert.equal(shown.contestDecides.length, 2, platform);
    assert.equal(shown.message, CONTEST_DECIDES, platform);
    assert.equal(shown.context.status, "advisory_warning", platform);
    assert.deepEqual([shown.context.failedRequired, shown.context.failedOptional], [0, 2]);
  }
  // Beside something that no contest allows: only that one is counted.
  const mixed = home("windows", report("windows", { ...both, ...OBS }));
  assert.deepEqual(mixed.mustFix, ["Restricted apps"]);
  assert.equal(mixed.contestDecides.length, 2);
  assert.equal(mixed.message, "Fix 1 required check before entering.");
  assert.equal(mixed.summary, "3 checks need attention");
  // Beside a check without a result it is still the thing to say.
  const unread = home("windows", report("windows", { ...both, camera: NOT_READ }));
  assert.equal(unread.message, CONTEST_DECIDES);
});

test("a contest's own report knows its rules, so there nothing is left open", () => {
  const { external_display } = NO_ROW;
  const strict = (permitted) =>
    home("windows", report("windows", { external_display }, "strict_contest", permitted));
  assert.deepEqual(strict([]).mustFix, ["label of external_display"]);
  assert.equal(
    strict([]).says["label of external_display"],
    "label of external_display: Must fix. 2 displays detected. Setup checks this again."
  );
  assert.equal(strict([]).message, "Fix 1 required check before entering.");
  const allowed = strict(["external_display"]);
  assert.deepEqual([allowed.mustFix, allowed.contestDecides], [[], []]);
  assert.match(allowed.message, ELIGIBLE);
});

test("the later result counts: closed apps are done, and an app opened later is not eligible", () => {
  const closed = home("linux", report("linux", OBS), { restrictedApps: "ok" });
  assert.deepEqual([closed.mustFix, closed.listed], [[], []]);
  assert.equal(closed.message, "Device check complete.");
  const opened = home("linux", report("linux", {}), { restrictedApps: "fail" });
  assert.deepEqual(opened.mustFix, ["Restricted apps"]);
  assert.equal(opened.message, "Fix 1 required check before entering.");
  // The camera works again after a test in Settings.
  const camera = home("macos", report("macos", NO_CAMERA), { camera: "ok" });
  assert.deepEqual(camera.mustFix, []);
  assert.equal(camera.message, "Device check complete.");
});

test("a check without a result is not called must fix, and not eligible where it can block", () => {
  const unread = home("windows", report("windows", { camera: NOT_READ }));
  assert.deepEqual(unread.mustFix, []);
  assert.deepEqual(unread.listed, ["label of camera"]);
  assert.doesNotMatch(unread.message, ELIGIBLE);
  assert.match(unread.message, /not verified/);
  // A desktop without such a lock: a contest on Linux does not ask for it.
  const none = { reason: "probe_unsupported_on_platform", detail: "none", outcome: "unknown" };
  const linux = home("linux", report("linux", { keyboard_lockdown: none }));
  assert.deepEqual(linux.unverified, ["Keyboard lockdown"]);
  assert.deepEqual([linux.mustFix, linux.listed], [[], []]);
  assert.equal(linux.message, "1 advisory warning. Device is eligible to enter.");
  // Still scanning.
  assert.equal(home("linux", report("linux", OBS), { mic: "checking" }).context.status, "checking");
});

test("Home belongs to no contest, which is nothing to fix", () => {
  const made = report("windows", {
    contest_id: { reason: "contest_id_missing", detail: "contest id missing" },
  });
  const shown = home("windows", made);
  assert.deepEqual(shown.mustFix, []);
  assert.equal(shown.message, "1 advisory warning. Device is eligible to enter.");
});

test("a contest's own report decides both ways, with what staff permitted", () => {
  const strict = (platform, found, permitted) =>
    home(platform, report(platform, found, "strict_contest", permitted));
  const refused = strict("windows", { ...OBS, ...NO_CAMERA });
  assert.deepEqual(refused.mustFix, ["Camera", "Restricted apps"]);
  assert.equal(refused.message, "Fix 2 required checks before entering.");
  const permitted = strict("windows", OBS, ["restricted_apps"]);
  assert.deepEqual(permitted.mustFix, []);
  assert.deepEqual(permitted.listed, ["label of restricted_apps"]);
  assert.equal(permitted.message, "1 advisory warning. Device is eligible to enter.");
});

test("on an unknown platform what may block is not called eligible", () => {
  const made = report("none", NO_CAMERA);
  const blocks = (key) => blocking.checkBlocksEntry(key, made, undefined);
  const { message } = deriveContestantReadiness({
    readiness: { camera: "warn", mic: "ok" },
    report: made,
    entryWindowStatus: null,
    blocks,
  });
  assert.equal(message, "Fix 1 required check before entering.");
});

test("a warning with a row of its own opens its guide, another one does not", () => {
  const keyboard = {
    keyboard_lockdown: {
      reason: "keyboard_lockdown_unavailable",
      detail: "keyboard lockdown unavailable on macos (method: accessibility_denied)",
    },
    network_lockdown: { reason: "network_helper_unavailable", detail: "no helper" },
  };
  const made = report("macos", keyboard);
  const opened = [];
  const rows = nodes(
    ReadinessWidget({
      readiness: { keyboard: "warn", networkLockdown: "warn" },
      report: made,
      blocks: (key) => blocking.checkBlocksEntry(key, made, "macos"),
      theme: "light",
      onSettingsRedirect() {},
      onResolve: (key) => opened.push(key),
    })
  ).filter((node) => node.type === "ListItem");
  const row = (kind) => rows.find((node) => warningName(node) === `label of ${kind}`).props;
  row("keyboard_lockdown").onClick();
  assert.deepEqual(opened, ["keyboard"]);
  assert.match(row("keyboard_lockdown")["aria-label"], /^Resolve/);
  assert.equal(nodes(row("keyboard_lockdown").label)[1].type, "VisuallyHidden");
  assert.equal(row("network_lockdown").onClick, undefined);
});

for (const [system, label, key, title, button] of [
  [
    "windows",
    "windows_no_firewall",
    "camera",
    "Camera needs attention",
    "Open Windows camera settings",
  ],
  [
    "windows",
    "windows_no_firewall",
    "mic",
    "Microphone needs attention",
    "Open Windows microphone settings",
  ],
  ["windows", "windows_no_firewall", "platform", "Platform not supported", "Run checks again"],
  [
    "windows",
    "windows_no_admin",
    "platform",
    "Administrator approval needed",
    "Relaunch as Administrator",
  ],
  ["linux", "linux", "keyboard", "System shortcut control unavailable", "Run checks again"],
])
  test(`the guide on ${label}, for ${key}, before any scan of Settings`, () => {
    const { ResolveModal } = component("./ResolveModal.tsx");
    const elevated = system !== "windows";
    const all = nodes(
      ResolveModal({
        isOpen: true,
        onClose() {},
        checkKey: key,
        theme: "light",
        telemetry: { platform: { label, os: system, arch: "x", family: "f", elevated } },
      })
    );
    assert.equal(
      all.find((node) => node.props?.labelId === "resolve-modal-title").props.title,
      title
    );
    assert.ok(
      all.some((node) => node.props?.children === button),
      button
    );
  });

test("the camera guide names the chosen camera only when there is one", () => {
  const { ResolveModal } = component("./ResolveModal.tsx");
  const steps = (os, cameraChosen) =>
    nodes(
      ResolveModal({
        ...{ isOpen: true, onClose() {}, checkKey: "camera", theme: "light", cameraChosen },
        telemetry: { platform: { os, arch: "x", family: "f" } },
      })
    )
      .filter((node) => node.type === "ListItem")
      .map((node) => node.props.label.props.children);
  const chosen = "Connect the camera that you chose in Settings, or choose another one there.";
  for (const os of ["windows", "macos", "linux"]) {
    assert.deepEqual(steps(os, true), [chosen, ...steps(os, false)]);
    assert.ok(!steps(os, false).includes(chosen));
  }
});

test("the guide of a computer without a camera says that, and nothing about permissions", () => {
  const { ResolveModal } = component("./ResolveModal.tsx");
  for (const os of ["windows", "macos", "linux"]) {
    const all = nodes(
      ResolveModal({
        ...{ isOpen: true, onClose() {}, checkKey: "camera", theme: "light", cameraMissing: true },
        telemetry: { platform: { os, arch: "x", family: "f" } },
      })
    );
    const dialog = all.find((node) => node.props?.labelId === "resolve-modal-title").props;
    assert.equal(dialog.subtitle, "No camera was found on this computer.");
    const steps = all
      .filter((node) => node.type === "ListItem")
      .map((node) => node.props.label.props.children)
      .join(" ");
    assert.match(steps, /connect a USB webcam/);
    assert.match(steps, /tell your organizer before the exam day/);
    assert.doesNotMatch(steps, /permission|Zoom/i);
    assert.ok(all.some((node) => node.props?.children === "Run checks again"));
    // The privacy switch of Windows can look like no camera at all.
    const windows = os === "windows";
    assert.equal(/Turn on “Camera access”/.test(steps), windows);
    assert.match(steps, /built-in camera, turn it on with its switch or key\. If not, connect/);
    const open = all.find((node) => node.props?.children === "Open Windows camera settings");
    assert.equal(open !== undefined, windows);
    if (windows) {
      open.props.onClick();
      assert.deepEqual(invoked.at(-1), ["open_privacy_settings", { section: "camera" }]);
    }
  }
  assert.match(
    readFileSync(new URL("../page.tsx", import.meta.url), "utf8"),
    /cameraMissing=\{cameraMissing\}/
  );
});

test("while the camera is still opening, what must be fixed is not called a warning", () => {
  const made = report("windows", { ...OBS, ...NO_CAMERA });
  const shown = home("windows", made, { camera: "checking" });
  assert.deepEqual([shown.mustFix, shown.warned], [["Restricted apps"], []]);
  assert.equal(shown.message, "Checking your device...", "and nothing says ready");
  assert.equal(shown.says.Camera, "Camera: Checking...");
});

test("only a finding without a guide gets Check again", () => {
  const buttons = (found) => {
    const made = report("windows", found);
    const status = (kind) =>
      states.readinessStatusForOutcome(made.checks.find((check) => check.kind === kind).outcome);
    return nodes(
      ReadinessWidget({
        readiness: { restrictedApps: status("restricted_apps") },
        report: made,
        blocks: (key) => blocking.checkBlocksEntry(key, made, "windows"),
        theme: "light",
        onSettingsRedirect() {},
        onResolve() {},
        onCheckAgain: async () => {},
      })
    ).filter((node) => node.props?.label === "Check again");
  };
  const display = { external_display: { reason: "external_display_detected", detail: "two" } };
  assert.equal(buttons(display).length, 1);
  assert.equal(buttons(OBS).length, 0);
});

test("Check again says what came of it", async () => {
  const said = [];
  const { ReadinessWidget: Card } = component("./ReadinessPanel.tsx", (value) => [
    value,
    (next) => said.push(next),
  ]);
  const made = report("windows", {
    external_display: { reason: "external_display_detected", detail: "two" },
  });
  for (const [result, words] of [
    [{}, /^Checked at \d\d:\d\d:\d\d\.$/],
    [null, /^The check did not finish\. /],
  ]) {
    said.length = 0;
    const button = nodes(
      Card({
        readiness: {},
        report: made,
        blocks: (key) => blocking.checkBlocksEntry(key, made, "windows"),
        theme: "light",
        onSettingsRedirect() {},
        onCheckAgain: async () => result,
      })
    ).find((node) => node.props?.label === "Check again");
    button.props.onClick();
    await new Promise((resolve) => setTimeout(resolve));
    assert.deepEqual([said[0], said[1], said.at(-1)], [true, null, false]);
    assert.match(said[2], words);
  }
});

test("a finding that is gone takes neither the button nor what came of it along", async () => {
  const state = [];
  let at = 0;
  const { ReadinessWidget: Card } = component("./ReadinessPanel.tsx", (first) => {
    const mine = at++;
    state[mine] ??= { value: first };
    return [state[mine].value, (next) => (state[mine].value = next)];
  });
  let found = { external_display: { reason: "external_display_detected", detail: "two" } };
  let finish;
  const shown = () => {
    at = 0;
    const made = report("windows", found);
    const all = nodes(
      Card({
        readiness: {},
        report: made,
        blocks: (key) => blocking.checkBlocksEntry(key, made, "windows"),
        theme: "light",
        onSettingsRedirect() {},
        onCheckAgain: () => new Promise((resolve) => (finish = resolve)),
      })
    );
    const button = all.find((node) => node.props?.label === "Check again");
    const block = all.find((node) => [node.props?.children].flat().includes(button));
    const said = block?.props.children.find((node) => node?.props?.role === "status");
    return { button, said };
  };
  // A live region that comes together with its words is often not read out.
  assert.equal(shown().said.props.children, null);
  shown().button.props.onClick();
  const asked = finish;
  // The focus stays on a button that is busy, but not on one that is disabled.
  assert.ok(shown().button.props.isLoading && shown().button.props.isInterruptible);
  assert.ok(!shown().button.props.isDisabled);
  shown().button.props.onClick();
  assert.equal(finish, asked, "one check at a time");
  // The second display was unplugged.
  found = {};
  assert.ok(shown().button, "while the check runs");
  finish({});
  await new Promise((resolve) => setTimeout(resolve));
  assert.ok(shown().button);
  assert.ok(!shown().button.props.isLoading);
  assert.match(shown().said.props.children, /^Checked at \d\d:\d\d:\d\d\.$/);
});

test("all well", () => {
  for (const platform of ["windows", "macos", "linux"]) {
    const shown = home(platform, report(platform, {}));
    assert.deepEqual([shown.mustFix, shown.warned, shown.listed], [[], [], []], platform);
    assert.equal(shown.message, "Device check complete.", platform);
    assert.equal(shown.summary, "Checks complete", platform);
  }
});

test("the guide knows what the first scan found, before any scan of Settings", () => {
  const { ResolveModal } = component("./ResolveModal.tsx");
  const guide = (props) =>
    Object.fromEntries(
      nodes(
        ResolveModal({
          isOpen: true,
          onClose() {},
          checkKey: "restrictedApps",
          theme: "light",
          telemetry: { processes: null, lastScannedAt: null },
          ...props,
        })
      )
        .filter((node) => node.type === "MetadataListItem")
        .map(({ props: item }) => [item.label, item.children.props.children])
    );
  const reported = { detail: "restricted applications: obs, zoom", at: 1 };
  const first = guide({ reported });
  assert.equal(first["Flagged apps"], "obs and zoom");
  assert.equal(first.Status, "Must fix");
  assert.notEqual(first["Latest scan"], "Not scanned yet");
  assert.equal(guide({ reported, advisory: true }).Status, "Warning");
  // A scan made later knows better.
  const later = { processes: { clean: true, found: [] }, lastScannedAt: 2 };
  assert.equal(guide({ reported, telemetry: later }).Status, "No restricted apps found");
  assert.equal(guide({}).Status, "Unknown");
});

// Home opens this guide for a microphone that nobody has tested yet.
test("the guide does not call a device failed that nobody has checked", () => {
  const { ResolveModal } = component("./ResolveModal.tsx");
  const guide = (checkKey, status) =>
    Object.fromEntries(
      nodes(ResolveModal({ isOpen: true, onClose() {}, checkKey, status, theme: "light" }))
        .filter((node) => node.type === "MetadataListItem")
        .map(({ props: item }) => [item.label, item.children.props.children])
    );
  for (const [key, failed] of [
    ["mic", "Microphone failed readiness"],
    ["camera", "Camera failed readiness"],
  ]) {
    assert.equal(guide(key, "unavailable")["Device check"], "Not verified on this device");
    assert.equal(guide(key, "warn")["Device check"], failed);
    assert.equal(guide(key, "fail")["Device check"], failed);
    assert.equal(guide(key, "ok")["Device check"], "Passed");
  }
  // The connection is measured since ce22cbb3, so no guide may say it is not.
  const network = Object.values(guide("network", "warn"));
  assert.ok(network.length > 0 && !network.some((value) => /disabled/i.test(value)));
  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  assert.match(page, /<ResolveModal\s(?:(?!\/>)[^])*?\sstatus=\{readiness\[/);
});

/** The Device page beside what Home shows. */
function device({ readiness, fixes }, telemetry = {}) {
  const { DiagnosticsPanel } = component("./DiagnosticsPanel.tsx");
  const all = nodes(
    DiagnosticsPanel({
      readiness,
      fixes,
      telemetry: {
        platform: { os: "windows", arch: "x86_64" },
        processes: { clean: true, found: [] },
        env: {},
        network: { reachable: true, quality: "good" },
        lastScannedAt: 1,
        ...telemetry,
      },
      async refreshTelemetry() {},
    })
  );
  const rows = all
    .filter((node) => node.type === "ListItem")
    .map(({ props }) => {
      const label = nodes(props.label);
      return {
        label: label.find((node) => node.type === "Text").props.children,
        token: label.find((node) => node.type === "Token").props.label,
        says: props.description.props.children,
      };
    });
  return {
    all,
    rows,
    title: all.find((node) => node.props?.id === "device-snapshot-heading").props.children,
    open: rows.filter((row) => row.token === "Needs attention").map((row) => row.label),
  };
}
const NO_ROW = {
  external_display: { reason: "external_display_detected", detail: "2 displays detected" },
  remote_server: { reason: "remote_server_detected", detail: "Close: AnyDesk" },
  clock_integrity: { reason: "clock_skew_detected", detail: "device clock differs by 300 s" },
};

test("the Device page is well only when nothing must be fixed", () => {
  const good = device(home("windows", report("windows", {})));
  assert.deepEqual([good.title, good.open], ["Latest checks look good", []]);
  for (const [kind, problem] of Object.entries(NO_ROW)) {
    const shown = home("windows_no_firewall", report("windows_no_firewall", { [kind]: problem }));
    const page = device(shown);
    const open = kind !== "clock_integrity";
    assert.equal(
      shown.message,
      open ? CONTEST_DECIDES : "Fix 1 required check before entering.",
      kind
    );
    assert.equal(page.title, "1 item needs attention", kind);
    // Listed once, with the words of Home, and no other row is marked.
    assert.deepEqual(page.open, [`label of ${kind}`]);
    const { label, says } = page.rows.find((row) => row.token === "Needs attention");
    assert.equal(`${label}: ${says}`, shown.says[label]);
    assert.match(
      says,
      open
        ? /^Not allowed in most contests\. [A-Z0-9].*[^.]\. Setup checks this again and decides by the contest’s rules\.$/
        : /^Must fix\. [A-Z0-9].*[^.]\. Setup checks this again\.$/
    );
  }
});

test("the Device page counts findings with and without a row of its own", () => {
  const found = { ...NO_CAMERA, ...NO_ROW };
  const shown = home("windows_no_firewall", report("windows_no_firewall", found));
  const page = device(shown);
  assert.equal(shown.message, "Fix 2 required checks before entering.");
  assert.equal(page.title, "4 items need attention");
  assert.equal(page.open.length, 4);
  assert.ok(page.open.includes("Camera access"));
  // Restricted apps have a row there, which reads a scan of its own.
  const apps = home("windows", report("windows", { ...OBS, ...NO_CAMERA }));
  const found2 = { processes: { clean: false, found: ["obs"] } };
  assert.equal(device(apps, found2).title, "2 items need attention");
  assert.deepEqual(device(apps, { processes: null }).open, ["Camera access", "Restricted apps"]);
});

test("the Device page and Settings do not say less than Home about the camera", () => {
  const { all, title, open } = device(home("windows", report("windows", NO_CAMERA)));
  assert.deepEqual([title, open], ["1 item needs attention", ["Camera access"]]);
  const linux = device(home("linux", report("linux", NO_CAMERA)));
  assert.deepEqual([linux.title, linux.open], ["1 item needs attention", ["Camera access"]]);
  // The exported file keeps what was measured.
  let file;
  const real = [globalThis.Blob, globalThis.document, URL.createObjectURL];
  globalThis.Blob = function (parts) {
    file = JSON.parse(parts[0]);
  };
  globalThis.document = { createElement: () => ({ click() {} }) };
  URL.createObjectURL = () => "blob:x";
  try {
    all.find((node) => node.props?.onClick?.name === "exportReport").props.onClick();
  } finally {
    [globalThis.Blob, globalThis.document, URL.createObjectURL] = real;
  }
  assert.equal(file.setup_checks[0].status, "warn");
  assert.equal(file.setup_checks.length, 6);

  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  assert.match(page, /<DiagnosticsPanel\s(?:(?!\/>)[^])*?\sfixes=\{fixes\}/);
  assert.match(page, /<ResolveModal\s(?:(?!\/>)[^])*?\sreported=\{reported\}/);
  assert.equal(permission("camera", "warn"), "Check access");
});

/** What Settings, Permissions says about a device in this state. */
function permission(device, status) {
  const { SettingsPermissions } = component("./SettingsDetails.tsx");
  const line = nodes(
    SettingsPermissions({
      readiness: { camera: "ok", mic: "ok", [device]: status },
      platform: "windows",
    })
  ).find(
    (node) =>
      typeof node.type === "function" &&
      node.props.label === (device === "mic" ? "Microphone" : "Camera")
  );
  return nodes(line.type(line.props).props.label).find((node) => node.type === "Token").props.label;
}

// Home's scan does not open the microphone, so it stays "unavailable" until the
// student tests it. Settings and the Device page called that "Checking", for ever.
test("a device nobody has checked is not called Checking on any page", () => {
  const { ReadinessItem } = component("./ReadinessPanel.tsx");
  const onHome = (status) =>
    nodes(ReadinessItem({ label: "Microphone", status }).props.description)[0].props.children;
  const NO_RESULT = "Not verified on this device";
  for (const [key, label, row] of [
    ["mic", "Microphone", "Microphone access"],
    ["camera", "Camera", "Camera access"],
  ]) {
    const page = (status, telemetry) => {
      const shown = device({ readiness: { [key]: status }, fixes: [] }, telemetry);
      return { title: shown.title, token: shown.rows.find((item) => item.label === row).token };
    };
    assert.equal(onHome("unavailable"), NO_RESULT, label);
    assert.equal(permission(key, "unavailable"), NO_RESULT, label);
    assert.deepEqual(page("unavailable"), {
      title: "Some checks are not available yet",
      token: NO_RESULT,
    });
    // The device scan opens neither of them.
    assert.equal(page("unavailable", { isLoading: true }).token, NO_RESULT, label);
    // While a check runs, and only then.
    assert.equal(onHome("checking"), "Checking...");
    assert.equal(permission(key, "checking"), "Checking...");
    assert.equal(page("checking").token, "Checking...");
    // A result is never lost in one of the two.
    for (const status of ["warn", "fail"]) {
      assert.equal(permission(key, status), "Check access", `${label} ${status}`);
      assert.equal(page(status).token, "Needs attention", `${label} ${status}`);
    }
    assert.equal(permission(key, "ok"), "Ready");
    assert.equal(page("ok").token, "Ready");
  }
  // A check of the scan itself has no result yet, and one is on the way.
  const apps = (telemetry) =>
    device({ readiness: {}, fixes: [] }, { processes: null, ...telemetry }).rows.find(
      (item) => item.label === "Restricted apps"
    ).token;
  assert.equal(apps({ isLoading: true }), "Checking...");
  assert.equal(apps({}), "Not available");
});
