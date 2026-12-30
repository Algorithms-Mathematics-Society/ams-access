import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { approvalMessage, approvalLabel, acceptedRequestTime } from "./approval-feedback.ts";
import { deriveContestantReadiness } from "./readiness-context.ts";
import { fixLabel, readinessFindings } from "./readiness-advisories.ts";
import * as states from "./readiness-status.ts";
import { mergeResumeRequestIntoSession } from "./resume-polling.ts";

function extract(path, names, bindings) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const ast = ts.createSourceFile(
    "source.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const functions = [];
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && names.includes(node.name?.text))
      functions.push(node.getText(ast));
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.equal(functions.length, names.length);
  const compiled = ts.transpileModule(functions.join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(bindings), `${compiled}; return {${names.join(",")}};`)(
    ...Object.values(bindings)
  );
}
function approvalHarness({ latest } = {}) {
  const session = { id: "session", contest_id: "contest" };
  const state = {};
  const calls = [];
  const refs = { current: session };
  const bindings = {
    recoveryEpochRef: { current: 0 },
    recoveryCurrent: (id, epoch) => refs.current?.id === id && epoch === 0,
    resumeInFlightRef: { current: false },
    resumePollInFlightRef: { current: false },
    resumeConsumeInFlightRef: { current: false },
    activeSessionRef: refs,
    setResumeBusy: (value) => {
      state.busy = value;
    },
    setResumeStatus: (value) => {
      state.message = value;
    },
    setApprovalUnavailable: (value) => {
      state.unavailable = value;
    },
    setActiveSession: (value) => {
      state.session = value;
      refs.current = value;
    },
    appendSecurityEvent() {},
    latestResumeRequest: async () => latest(),
    consumeApprovedResume: async () => {
      calls.push("consume");
    },
    localStorage: { setItem() {} },
    ACTIVE_SESSION_KEY: "session",
    approvalMessage,
    mergeResumeRequestIntoSession,
  };
  return {
    ...extract("../page.tsx", ["refreshResumeRequest"], bindings),
    state,
    calls,
    session,
    refs,
  };
}

test("failed and missing approval reads keep uncertainty distinct from pending", async () => {
  for (const latest of [
    async () => {
      throw Error("offline");
    },
    async () => null,
  ]) {
    const h = approvalHarness({ latest });
    await h
      .refreshResumeRequest(h.session)
      .catch((error) => assert.equal(error.message, "offline"));
    assert.equal(h.state.unavailable, true);
    assert.doesNotMatch(h.state.message, /^Waiting for organizer approval/);
    assert.equal(h.state.session, undefined);
  }
});

test("approved background read never consumes approval", async () => {
  const h = approvalHarness({ latest: async () => ({ uid: "request", status: "approved" }) });
  await h.refreshResumeRequest(h.session);
  assert.equal(h.state.unavailable, false);
  assert.match(h.state.message, /Choose Resume/);
  assert.deepEqual(h.calls, []);
});

test("unavailable baseline check does not assert device eligibility", () => {
  const readiness = {
    network: "ok",
    camera: "ok",
    mic: "ok",
    vm: "ok",
    keyboard: "unavailable",
    platform: "ok",
    restrictedApps: "warn",
  };
  const result = deriveContestantReadiness({ readiness, report: null, entryWindowStatus: null });
  assert.equal(result.status, "advisory_warning");
  assert.match(result.message, /not verified/);
  assert.doesNotMatch(result.message, /eligible to enter/);
});

test("approval labels distinguish decisions and never fabricate times", () => {
  assert.equal(approvalLabel("approved", false), "Approved to rejoin");
  assert.equal(approvalLabel("pending", true), "Status unavailable");
  assert.match(approvalMessage("rejected", "Ask at desk"), /declined.*Ask at desk/);
  assert.equal(acceptedRequestTime("invalid"), null);
  assert.equal(acceptedRequestTime(), null);
  assert.ok(acceptedRequestTime("2026-10-24T10:00:00Z"));
});

test("setup describes manual status checks and names its approved action", () => {
  assert.match(approvalMessage("pending"), /refreshes automatically/);
  // Setup asks by itself too.
  assert.equal(approvalMessage("pending", null, "setup"), approvalMessage("pending"));
  assert.match(approvalMessage("approved", null, "setup"), /Continue to setup/);
  assert.match(approvalMessage("approved"), /Choose Resume/);
});

function component(path, bindings = {}) {
  const code = ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText;
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  const require = (name) => {
    if (Object.hasOwn(bindings, name)) return bindings[name];
    if (name === "react") return { memo: (fn) => fn, useState: (value) => [value, () => {}] };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "./approval-feedback") return { approvalLabel, acceptedRequestTime };
    return new Proxy({}, { get: (_, key) => key });
  };
  new Function("require", "exports", code)(require, exports);
  return exports;
}
function nodes(node) {
  return !node || typeof node !== "object"
    ? []
    : [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
}

test("a finished graded contest opens submissions, while a finished practice contest can reopen", () => {
  const paths = [];
  const entries = [];
  const { ActiveContestCard } = component("./ContestCards.tsx", {
    react: {
      memo: (fn) => fn,
      useState: (value) => [typeof value === "function" ? value() : value, () => {}],
      useMemo: (compute) => compute(),
      useRef: (value) => ({ current: value }),
      useEffect() {},
    },
    "next/navigation": { useRouter: () => ({ push: (path) => paths.push(path) }) },
    "@/lib/proctor-api": { serverNow: () => 0 },
    "@/lib/date-time-format": { dateTimeFormatter: () => ({ format: () => "1 June" }) },
    "./utils": {
      getContestEntryState: () => ({
        phase: "live",
        canEnter: true,
        ctaLabel: "Enter Contest",
        statusLabel: "LIVE",
        sessionType: "resume",
      }),
      formatDurationUntil: () => "1 hour",
    },
  });
  for (const is_practice of [false, true]) {
    const rendered = nodes(
      ActiveContestCard({
        c: { id: "live", title: "Algorithms", session_finished: true, is_practice },
        onPreflight: async (id) => entries.push(id),
      })
    );
    const action = rendered.findLast((node) => node.type === "Button");
    assert.equal(action.props.label, is_practice ? "Enter Contest" : "View my submissions");
    assert.equal(action.props.isDisabled, false);
    assert.ok(rendered.some((node) => node.props?.label === (is_practice ? "LIVE" : "Finished")));
    action.props.onClick();
  }
  assert.deepEqual(paths, ["/results?contestId=live"]);
  assert.deepEqual(entries, ["live"]);
});
/** What the card of a graded contest offers in this phase. */
function gradedCard(phase, contest) {
  const live = phase === "live";
  const { ActiveContestCard } = component("./ContestCards.tsx", {
    react: {
      memo: (fn) => fn,
      useState: (value) => [typeof value === "function" ? value() : value, () => {}],
      useMemo: (compute) => compute(),
      useRef: (value) => ({ current: value }),
      useEffect() {},
    },
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/lib/proctor-api": { serverNow: () => 0 },
    "@/lib/date-time-format": { dateTimeFormatter: () => ({ format: () => "1 June" }) },
    "./utils": {
      getContestEntryState: () => ({
        phase,
        canEnter: live,
        ctaLabel: live ? "Enter Contest" : "Ended",
        statusLabel: phase.toUpperCase(),
        sessionType: "resume",
      }),
      formatDurationUntil: () => "1 hour",
    },
  });
  const entries = [];
  const shown = nodes(
    ActiveContestCard({
      c: { id: "c", title: "Algorithms", ...contest },
      onPreflight: async (...entry) => entries.push(entry),
    })
  );
  const buttons = shown.filter((node) => node.type === "Button").map((node) => node.props);
  return { entries, buttons, status: shown.find((node) => node.type === "Token").props.label };
}

test("a session the server closed is finished only while its contest is over", () => {
  const closed = { session_finished: true, session_closed: true };
  const over = gradedCard("ended", closed);
  assert.equal(over.status, "Finished");
  assert.deepEqual(
    over.buttons.map(({ label }) => label),
    ["View my submissions"]
  );
  // The organizer added time: the server goes on with this session, without approval.
  const extended = gradedCard("live", closed);
  assert.equal(extended.status, "LIVE");
  assert.deepEqual(
    extended.buttons.map(({ label, isDisabled }) => [label, isDisabled]),
    [["Enter Contest", false]]
  );
  extended.buttons[0].onClick();
  assert.deepEqual(extended.entries, [["c", "resume"]]);
});

test("someone who finished a contest that still runs can ask to go back in", () => {
  const { buttons, entries } = gradedCard("live", { session_finished: true });
  const [ask, view] = buttons;
  assert.deepEqual(
    buttons.map(({ label, isDisabled }) => [label, isDisabled]),
    [
      ["Request re-entry approval", false],
      ["View my submissions", false],
    ]
  );
  assert.deepEqual([ask.variant, view.variant], ["secondary", "primary"]);
  // To setup, which asks the server and files the request, as after any other way there.
  ask.onClick();
  assert.deepEqual(entries, [["c", "resume"]]);
  // The words of the button there.
  const setup = readFileSync(new URL("../../session/onboarding/page.tsx", import.meta.url), "utf8");
  assert.ok(setup.includes(`label="${ask.label}"`));
  // Nowhere else: not after the end, not before the finish, not in practice.
  for (const [phase, contest] of [
    ["ended", { session_finished: true }],
    ["live", {}],
    ["live", { session_finished: true, session_closed: true }],
    ["live", { session_finished: true, is_practice: true }],
  ])
    assert.equal(gradedCard(phase, contest).buttons.length, 1);
});

test("readiness rows expose actual outcome visibly, not only in aria labels", () => {
  const { ReadinessItem } = component("./ReadinessPanel.tsx", {
    "./readiness-advisories": { fixLabel },
    "./readiness-status": states,
  });
  for (const [status, label] of [
    ["ok", "Passed"],
    ["fail", "Must fix"],
    ["warn", "Warning"],
    ["unavailable", "Not verified"],
    ["checking", "Checking"],
  ]) {
    const row = ReadinessItem({ label: "Camera", status, theme: "light", onResolve() {} });
    assert.match(row.props.description.props.children, new RegExp(label));
    assert.doesNotMatch(row.props.description.props.children, /you can still enter/);
  }
});
test("a failed check that does not keep the student out is a warning, and only that one", () => {
  const { ReadinessItem, ReadinessWidget } = component("./ReadinessPanel.tsx", {
    "./readiness-advisories": { fixLabel, readinessFindings },
    "./readiness-status": states,
  });
  const says = (props) => {
    const row = ReadinessItem({ label: "Microphone", status: "fail", onResolve() {}, ...props });
    // The words on the screen and the words a screen reader hears are the same.
    assert.ok(row.props["aria-label"].endsWith(row.props.description.props.children));
    assert.equal(typeof row.props.onClick, "function");
    return row.props.description.props.children;
  };
  assert.match(says({ blocks: false }), /^Warning/);
  assert.equal(says({ blocks: true }), "Must fix");
  // Nobody said: then it is not played down.
  assert.equal(says({}), "Must fix");
  const rows = nodes(
    ReadinessWidget({
      readiness: { mic: "fail", restrictedApps: "fail" },
      blocks: (key) => key === "restrictedApps",
      theme: "light",
      onSettingsRedirect() {},
    })
  ).filter((node) => node.type === ReadinessItem);
  assert.deepEqual(
    rows.map(({ props }) => [props.label, props.blocks]),
    [
      ["Restricted apps", undefined],
      ["Microphone", false],
    ]
  );
});

test("Settings calls open restricted apps what Home calls them", () => {
  const { SettingsSecurity } = component("./SettingsDetails.tsx");
  const token = (restrictedAppsBlock, clean = false) =>
    nodes(
      SettingsSecurity({
        telemetry: {
          processes: { clean, found: clean ? [] : ["obs"] },
          scanErrors: [],
          lastScannedAt: 1,
        },
        lastScannedLabel: "now",
        onScan() {},
        restrictedAppsBlock,
      })
    ).find((node) => node.type === "Token").props.label;
  assert.equal(token(true), "Must fix");
  assert.equal(token(false), "Warning");
  assert.equal(token(true, true), "No restricted apps found");
});

test("Home, its guide and Settings get the same answer about a check", () => {
  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  const panel = readFileSync(new URL("./SettingsPanel.tsx", import.meta.url), "utf8");
  const owner = readFileSync(new URL("./use-device-readiness.ts", import.meta.url), "utf8");
  assert.match(owner, /checkBlocksEntry\(key, readinessReport, devicePlatform \?\?/);
  assert.match(page, /<ReadinessWidget[^>]*?\sblocks=\{blocks\}/);
  assert.match(page, /advisory=\{!blocks\(activeResolveModal\)\}/);
  assert.match(page, /<SettingsPanel[^>]*?\srestrictedAppsBlock=\{blocks\("restrictedApps"\)\}/);
  assert.match(panel, /<SettingsSecurity[^>]*?\srestrictedAppsBlock=\{restrictedAppsBlock\}/);
});

test("pending approval has help and neutral status; unavailable cannot look approved", () => {
  const { SessionActionsPanel } = component("./SessionActionsPanel.tsx");
  for (const unavailable of [false, true]) {
    const result = nodes(
      SessionActionsPanel({
        activeSession: {
          id: "s",
          contest_id: "contest",
          resume_request_status: "PENDING",
          resume_request_id: "r",
          resume_request_requested_at: "2026-10-24T10:00:00Z",
        },
        onResume() {},
        resumeBusy: false,
        resumeStatus: approvalMessage("PENDING"),
        resumeVerification: "verified",
        approvalUnavailable: unavailable,
        sessionsError: null,
        theme: "light",
      })
    );
    assert.ok(
      result.some((node) => node.type === "Button" && node.props.label === "Get help rejoining")
    );
    assert.equal(
      result.find((node) => node.type === "Token").props.label,
      unavailable ? "Status unavailable" : "Approval pending"
    );
    assert.equal(
      result.some((node) => node.type === "InlineAlert"),
      unavailable
    );
  }
});

test("declined and expired decisions retain help independently of message wording", () => {
  const { SessionActionsPanel } = component("./SessionActionsPanel.tsx");
  for (const status of ["REJECTED", "rejected", "EXPIRED"]) {
    for (const message of [approvalMessage(status), "Please contact the organizer.", null]) {
      const result = nodes(
        SessionActionsPanel({
          activeSession: { id: "s", contest_id: "contest", resume_request_status: status },
          onResume() {},
          resumeBusy: false,
          resumeStatus: message,
          resumeVerification: "verified",
          sessionsError: null,
          theme: "light",
        })
      );
      assert.ok(
        result.some((node) => node.type === "Button" && node.props.label === "Get help rejoining")
      );
      assert.equal(
        result.some((node) => node.type === "InlineAlert"),
        Boolean(message)
      );
    }
  }
});

function sessionPanel(props) {
  const { SessionActionsPanel } = component("./SessionActionsPanel.tsx");
  return SessionActionsPanel({
    activeSession: { id: "s", contest_id: "contest" },
    onResume() {},
    resumeBusy: false,
    resumeStatus: null,
    resumeVerification: "verified",
    sessionsError: null,
    theme: "light",
    ...props,
  });
}

test("Resume and its sentence follow one answer: does it lead back in", () => {
  const SAVED = "Your contest is saved. You can go back in.";
  const show = (props) => {
    const all = nodes(sessionPanel(props));
    return {
      resume: all.find((node) => node.type === "Button").props,
      says: all.some((node) => node.props?.children === SAVED),
    };
  };
  const yes = show({ goesBackIn: true });
  assert.equal(yes.resume.variant, "primary");
  assert.equal(yes.says, true);
  // Contest over: the button stays and works, without the promise.
  const no = show({ goesBackIn: false });
  assert.equal(no.resume.label, "Resume Active Session");
  assert.equal(no.resume.isDisabled, false);
  assert.equal(no.resume.variant, "secondary");
  assert.equal(no.says, false);
  // Practice beside a real exam: it still goes on, but is not the main button.
  const practice = show({ goesBackIn: true, quiet: true });
  assert.equal(practice.resume.variant, "secondary");
  assert.equal(practice.resume.isDisabled, false);
  assert.equal(practice.says, true);
  // Another message takes the place of the sentence, it does not join it.
  assert.equal(show({ goesBackIn: true, resumeStatus: "Re-entry approved." }).says, false);
});

test("the session check and its good news share one status that stays in place", () => {
  const region = (props) => {
    const panel = sessionPanel(props);
    const all = nodes(panel);
    const regions = all.filter((node) => node.props?.role === "status");
    assert.equal(regions.length, 1, "one status");
    const inside = nodes(regions[0]);
    return {
      place: [panel.props.children].flat().indexOf(regions[0]),
      text: inside.map((node) => node.props?.children).filter((text) => typeof text === "string"),
      alert: inside.some((node) => node.type === "InlineAlert"),
      style: regions[0].props.style,
    };
  };
  const checking = region({
    goesBackIn: true,
    resumeStatus: "Validating stored session...",
    resumeVerification: "checking",
  });
  const saved = region({ goesBackIn: true });
  assert.deepEqual(checking.text, ["Validating stored session..."]);
  assert.deepEqual(saved.text, ["Your contest is saved. You can go back in."]);
  // A failure is said in the same place, with its frame.
  const failed = region({ resumeStatus: "Session not found." });
  assert.deepEqual(failed.text, ["Session not found."]);
  assert.equal(failed.alert, true);
  assert.equal(saved.alert, false);
  // With nothing to say it is still there, and takes no room: no gap in the column.
  const quiet = region({ goesBackIn: false });
  assert.deepEqual(quiet.text, []);
  assert.equal(quiet.style.position, "absolute");
  assert.equal(saved.style, undefined);
  for (const other of [saved, failed, quiet]) assert.equal(other.place, checking.place);
});

test("the card of the contest that Resume leads to is not a second main button", () => {
  const card = component("./ContestCards.tsx", {
    react: {
      memo: (fn, same) => Object.assign(fn, { same }),
      useState: (value) => [typeof value === "function" ? value() : value, () => {}],
      useMemo: (compute) => compute(),
      useRef: (value) => ({ current: value }),
      useEffect() {},
    },
    "next/navigation": { useRouter: () => ({ push() {} }) },
    "@/lib/proctor-api": { serverNow: () => 0 },
    "@/lib/date-time-format": { dateTimeFormatter: () => ({ format: () => "1 June" }) },
    "./utils": {
      getContestEntryState: () => ({ phase: "live", canEnter: true, ctaLabel: "Enter Contest" }),
      formatDurationUntil: () => "1 hour",
    },
  }).ActiveContestCard;
  for (const session_finished of [false, true]) {
    const button = (isResumable) => {
      const c = { id: "a", title: "A", session_finished };
      return nodes(card({ c, isResumable })).findLast((node) => node.type === "Button").props;
    };
    const [alone, beside] = [button(false), button(true)];
    assert.equal(alone.variant, "primary");
    assert.equal(beside.variant, "secondary");
    assert.equal(beside.label, alone.label);
    assert.equal(beside.isDisabled, alone.isDisabled);
  }
  // The card is memoized: a changed answer has to reach it.
  const props = { c: {}, col: {}, isResumable: false };
  assert.equal(card.same(props, { ...props }), true);
  assert.equal(card.same(props, { ...props, isResumable: true }), false);
});

test("Home shows no recovery section when there is nothing to resume", () => {
  const nothing = { activeSession: null, resumeVerification: "none" };
  assert.equal(sessionPanel(nothing), null);
  // The list says itself that it could not be refreshed: no Resume that nobody can press.
  assert.equal(sessionPanel({ ...nothing, sessionsError: "Could not refresh sessions." }), null);
  // Anything there is to say still has its section.
  for (const props of [
    { ...nothing, resumeStatus: "Stored session has expired.", resumeVerification: "invalid" },
    { sessionsError: "Could not refresh sessions." },
  ])
    assert.equal(sessionPanel(props).props["aria-label"], "Session recovery");
});

test("the app check says must fix only when the open apps block entry", () => {
  const { ResolveModal } = component("./ResolveModal.tsx", {
    react: {
      useState: (value) => [value, () => {}],
      useEffect() {},
      useMemo: (compute) => compute(),
      useRef: (value) => ({ current: value }),
      useCallback: (fn) => fn,
    },
    "./utils": { getThemeColors: () => ({}) },
    "@/app/session/contest/restricted-apps": { appList: String, trayHint: () => null },
  });
  const text = (advisory) =>
    JSON.stringify(
      ResolveModal({
        isOpen: true,
        onClose() {},
        checkKey: "restrictedApps",
        advisory,
        theme: "light",
        telemetry: { processes: { clean: false, found: ["obs"] } },
      })
    );
  assert.match(text(false), /"Must fix"/);
  assert.doesNotMatch(text(true), /Must fix/);
  assert.match(text(true), /"Warning"/);
});

function entryFeedbackHarness(onPreflight) {
  const updates = [];
  const bindings = {
    entryAttempt: { current: 0 },
    entryBusy: { current: false },
    setEntering: (value) => updates.push(value),
    onPreflight,
    c: { id: "contest" },
    entryState: { sessionType: "new" },
  };
  const { enterContest } = extract("./ContestCards.tsx", ["enterContest"], bindings);
  // Run the component's actual lifecycle effect and its cleanup.
  const source = readFileSync(new URL("./ContestCards.tsx", import.meta.url), "utf8");
  const ast = ts.createSourceFile(
    "card.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let lifecycle;
  function visit(node) {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(ast) === "useEffect" &&
      node.arguments[0].getText(ast).includes("entryAttempt.current++")
    )
      lifecycle = node.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  assert.ok(lifecycle);
  const mount = new Function(...Object.keys(bindings), `return (${lifecycle})();`);
  const cleanup = mount(...Object.values(bindings));
  updates.length = 0;
  return { enterContest, updates, cleanup, bindings };
}

test("contest row stays pending until entry resolves, prevents duplicate activation, and retries blocked or ignored outcomes", async () => {
  for (const outcome of ["blocked", "ignored"]) {
    let resolve;
    let calls = 0;
    const h = entryFeedbackHarness(() => {
      calls++;
      return new Promise((r) => {
        resolve = r;
      });
    });
    const pending = h.enterContest();
    await h.enterContest();
    assert.equal(calls, 1);
    assert.deepEqual(h.updates, [true]);
    resolve(outcome);
    await pending;
    assert.deepEqual(h.updates, [true, false]);
    const retry = h.enterContest();
    assert.equal(calls, 2);
    resolve("blocked");
    await retry;
    h.cleanup();
  }
});

test("successful contest navigation keeps pending feedback and rejection releases retry", async () => {
  const navigating = entryFeedbackHarness(async () => "navigating");
  await navigating.enterContest();
  assert.deepEqual(navigating.updates, [true]);
  assert.equal(navigating.bindings.entryBusy.current, true);
  navigating.cleanup();
  const rejected = entryFeedbackHarness(async () => {
    throw Error("failed");
  });
  await rejected.enterContest();
  assert.deepEqual(rejected.updates, [true, false]);
  assert.equal(rejected.bindings.entryBusy.current, false);
  rejected.cleanup();
});

test("late contest entry completion cannot update an unmounted row or clear a newer attempt", async () => {
  const resolvers = [];
  const h = entryFeedbackHarness(() => new Promise((resolve) => resolvers.push(resolve)));
  const old = h.enterContest();
  h.cleanup();
  resolvers.shift()("blocked");
  await old;
  assert.deepEqual(h.updates, [true]);
  const previous = h.enterContest();
  h.cleanup();
  const current = h.enterContest();
  const count = h.updates.length;
  resolvers.shift()("blocked");
  await previous;
  assert.equal(h.updates.length, count);
  assert.equal(h.bindings.entryBusy.current, true);
  resolvers.shift()("blocked");
  await current;
  assert.equal(h.updates.at(-1), false);
});

test("resolve support copy reports unavailable or denied clipboard and only acknowledges a completed write", async () => {
  for (const mode of ["missing", "denied", "success"]) {
    const state = {};
    let complete;
    const clipboard =
      mode === "missing"
        ? undefined
        : {
            writeText: () =>
              mode === "denied"
                ? Promise.reject(Error("denied"))
                : new Promise((r) => {
                    complete = r;
                  }),
          };
    const { copySupportDetails } = extract("./ResolveModal.tsx", ["copySupportDetails"], {
      navigator: { clipboard },
      activeCheckKey: "camera",
      activeFlow: { title: "Camera", problem: "Unavailable", details: [] },
      setCopied: (value) => {
        state.copied = value;
      },
      setActionNotice: (value) => {
        state.notice = value;
      },
      setTimeout: () => 1,
    });
    const pending = copySupportDetails();
    assert.equal(state.copied, false);
    if (mode === "success") complete();
    await pending;
    assert.equal(state.copied, mode === "success");
    if (mode !== "success")
      assert.match(state.notice, mode === "missing" ? /unavailable/ : /denied/);
  }
});

test("what only an administrator start can switch on again is told, without a warning", () => {
  const LABEL = "Still switched off: Task Manager";
  const notice = (status) => {
    const effects = [];
    const kept = [];
    let slot = 0;
    const { SettingsPermissions } = component("./SettingsDetails.tsx", {
      react: {
        memo: (fn) => fn,
        useState(value) {
          const i = slot++;
          if (!(i in kept)) kept[i] = typeof value === "function" ? value() : value;
          return [kept[i], (next) => (kept[i] = next)];
        },
        useRef: (value) => ({ current: value }),
        useEffect: (run) => effects.push(run),
      },
      "@ams/api-client": {
        invoke: () => ({ then: (accept) => (accept(status), { catch() {} }) }),
        listen: () => ({ catch: () => Promise.resolve(null) }),
      },
      "@/lib/release-device-controls": {
        getLastReleaseResult: () => null,
        recoveryIsPending: () => false,
        releaseRestoreStatus: () => null,
      },
      "./readiness-status": states,
    });
    const page = nodes(SettingsPermissions({ readiness: {}, platform: "windows" }));
    const card = page.find((node) => node.props?.platform === "windows");
    card.type(card.props);
    effects[0]();
    slot = 0;
    return nodes(card.type(card.props))
      .filter((node) => node.type === "Banner")
      .map(({ props }) => {
        if (props.title === LABEL) {
          // Who switched it off is not known: it can be a rule of the college.
          assert.match(props.description, /by an exam or by a rule of this computer/);
          assert.match(props.description, /ask the administrator of the computer/);
          assert.match(props.description, /even if it is their rule/);
        }
        return [props.status, props.title];
      });
  };
  const items = [{ label: LABEL, fix_command: "" }];
  assert.deepEqual(notice({ pending: false, items }), [["info", LABEL]]);
  assert.deepEqual(notice({ pending: false, items: [] }), []);
  // Among what a restore can still bring back it stands in the list.
  assert.deepEqual(notice({ pending: true, items }), [
    ["warning", "Some settings are still changed"],
  ]);
});

test("a setting without a command of its own has no box, no Copy and no word about pasting", () => {
  const notice = (platform, ...commands) => {
    const items = commands.map((fix_command, i) => ({ label: `Setting ${i}`, fix_command }));
    const { SettingsPermissions } = component("./SettingsDetails.tsx", {
      react: {
        memo: (fn) => fn,
        useState: (value) => [typeof value === "function" ? value() : value, () => {}],
        useRef: (value) => ({ current: value }),
        useEffect() {},
      },
      "@/lib/release-device-controls": {
        getLastReleaseResult: () => ({}),
        recoveryIsPending: () => false,
        releaseRestoreStatus: () => ({ pending: true, items }),
      },
      "./readiness-status": states,
    });
    const page = nodes(SettingsPermissions({ readiness: {}, platform }));
    const card = page.find((node) => node.props?.platform === platform);
    const all = nodes(card.type(card.props));
    return {
      says: all.find((node) => node.props?.title === "Some settings are still changed").props
        .description,
      list: all
        .filter((node) => node.type === "ListItem")
        .map(({ props }) => [
          nodes(props.label)[0].props.children,
          props.description?.props.code,
          props.description?.props.hasCopyButton,
        ]),
    };
  };
  const COMMAND = "gsettings reset org.gnome.mutter overlay-key";
  const none = notice("linux", "", "");
  assert.deepEqual(none.list, [
    ["Setting 0", undefined, undefined],
    ["Setting 1", undefined, undefined],
  ]);
  assert.equal(none.says, "AMS Access keeps retrying in the background.");
  // One that has a command keeps it, with the way to use it.
  const mixed = notice("linux", "", COMMAND);
  assert.deepEqual(mixed.list, [
    ["Setting 0", undefined, undefined],
    ["Setting 1", COMMAND, true],
  ]);
  assert.match(mixed.says, /paste its command into Terminal\.$/);
  // Discarding a record can leave work without a list.
  assert.doesNotMatch(notice("macos").says, /paste/);
  assert.match(notice("windows", "").says, /^Some Windows settings could not be restored\./);
});
