// Home's first scan is made with a baseline policy, where nearly everything is only
// a warning. What setup refuses must not be told there as "eligible to enter".
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as blocking from "./readiness-blocking.ts";
import * as advisories from "./readiness-advisories.ts";
import { deriveContestantReadiness } from "./readiness-context.ts";
import { readinessStatusForOutcome } from "./readiness-status.ts";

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

function component(path) {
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
      useState: (value) => [typeof value === "function" ? value() : value, () => {}],
      useMemo: (compute) => compute(),
      useCallback: (fn) => fn,
      useRef: (value) => ({ current: value }),
      useEffect() {},
    },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "./readiness-advisories": advisories,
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

/** What Home shows for a report, and for what was measured after it. */
function home(platform, made, later = {}) {
  const blocks = (key) => blocking.checkBlocksEntry(key, made, platform);
  const readiness = Object.fromEntries(
    Object.entries(blocking.CHECK_KINDS).map(([key, kind]) => [
      key,
      readinessStatusForOutcome(made.checks.find((check) => check.kind === kind).outcome),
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
    listed: all.filter((node) => node.type === "ListItem").map(({ props }) => props.label),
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
  assert.equal(linux.rows.find((row) => row.label === "Camera access").token, "Not available");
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
  const { SettingsPermissions } = component("./SettingsDetails.tsx");
  const line = nodes(
    SettingsPermissions({ readiness: { camera: "warn", mic: "warn" }, platform: "windows" })
  ).filter((node) => typeof node.type === "function" && node.props.label);
  const token = (label) => {
    const { type, props } = line.find((node) => node.props.label === label);
    return nodes(type(props).props.label).find((node) => node.type === "Token").props.label;
  };
  assert.equal(token("Camera"), "Check access");
  // Home's scan does not open the microphone.
  assert.equal(token("Microphone"), "Checking");
});
