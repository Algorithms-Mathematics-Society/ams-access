import { roomSource } from "./room-source.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { voiceMemberRows } from "../../../lib/team-voice-members.ts";
import { voiceErrorAdvice } from "../../../lib/team-voice-presentation.ts";
function harness() {
  const source = readFileSync(
    new URL("./components/VoiceEndedNotice.tsx", import.meta.url),
    "utf8"
  );
  const state = [],
    effects = [],
    pending = [];
  let cursor = 0,
    timer;
  const react = {
    useRef(v) {
      const i = cursor++;
      return (state[i] ??= { current: v });
    },
    useState(v) {
      const i = cursor++;
      state[i] ??= v;
      return [
        state[i],
        (v) => {
          state[i] = v;
        },
      ];
    },
    useEffect(fn, deps) {
      const i = cursor++,
        old = effects[i];
      if (!old || deps.some((v, j) => !Object.is(v, old.deps[j])))
        pending.push(() => {
          old?.cleanup?.();
          effects[i] = { deps, cleanup: fn() };
        });
    },
  };
  const exports = {};
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("require", "exports", "setTimeout", "clearTimeout", js)(
    (name) => {
      if (name === "react") return react;
      if (name === "react-dom") return { createPortal: (node, target) => ({ node, target }) };
      if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }) };
      return { Text: "Text" };
    },
    exports,
    (fn, ms) => {
      timer = { fn, ms };
      return timer;
    },
    () => {
      timer = null;
    }
  );
  return {
    render(patch = {}) {
      const props = {
        contestUid: "one",
        enabled: true,
        status: "team",
        voiceOpen: true,
        compact: true,
        toolbarTarget: "toolbar",
        ...patch,
      };
      cursor = 0;
      exports.useVoiceEndedNotice(props);
      pending.splice(0).forEach((fn) => fn());
      cursor = 0;
      const result = exports.useVoiceEndedNotice(props);
      pending.splice(0).forEach((fn) => fn());
      return result;
    },
    get timer() {
      return timer;
    },
    unmount() {
      effects.forEach((e) => e?.cleanup?.());
    },
  };
}
test("voice end announces for five seconds, not initial wait or transient polls", () => {
  const h = harness();
  assert.equal(h.render({ voiceOpen: false }), null);
  assert.equal(h.render(), null);
  assert.equal(h.render({ status: "error" }), null);
  const notice = h.render({ voiceOpen: false });
  assert.equal(notice.target, "toolbar");
  assert.equal(notice.node.props.children, "Voice has ended for this round");
  assert.equal(h.timer.ms, 5000);
  h.timer.fn();
  assert.equal(h.render({ voiceOpen: false }), null);
  assert.equal(h.timer, null);
});
test("voice end is tracked after switching between two open contests", () => {
  const h = harness();
  assert.equal(h.render({ contestUid: "one" }), null);
  assert.equal(h.render({ contestUid: "two" }), null);
  const notice = h.render({ contestUid: "two", voiceOpen: false });
  assert.equal(notice?.node.props.children, "Voice has ended for this round");
  assert.equal(h.timer?.ms, 5000);
  assert.equal(h.render({ contestUid: "three", voiceOpen: false }), null);
  assert.equal(h.timer, null);
});
test("local round end retains notice when disabled and cleans up on unmount", () => {
  const h = harness();
  h.render();
  assert.ok(h.render({ enabled: false }));
  h.unmount();
  assert.equal(h.timer, null);
});
test("phase boundary, actions, and hidden output names have explicit feedback", () => {
  const source = readFileSync(new URL("./components/TeamLobby.tsx", import.meta.url), "utf8");
  assert.match(source, /phase === "discussion" && remaining !== 0/);
  assert.match(source, /setPendingAction\(`Claiming part \$\{part.label\}…`\)/);
  assert.match(source, /setPendingAction\(`Releasing part \$\{part.label\}…`\)/);
  assert.match(source, /state.pending && <Text role="status">/);
  const voice = readFileSync(
    new URL("./components/TeamVoiceControls.tsx", import.meta.url),
    "utf8"
  );
  assert.doesNotMatch(voice, /Teams have not been published yet/);
  // Device names are blank until permission is granted; the copy covers both
  // the microphone and the speaker lists, which are now both selectable.
  assert.match(voice, /Device names appear once microphone access is granted/);
  assert.match(voice, /label="Microphone"/);
  assert.match(voice, /label="Speakers"/);
});
test("a part card names its part, its holder and its authored summary as text", () => {
  const source = readFileSync(new URL("./components/TeamLobby.tsx", import.meta.url), "utf8");
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  new Function(
    "require",
    "exports",
    "performance",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )(
    (name) => {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "react")
        return { useEffect() {}, useState: (v) => [typeof v === "function" ? v() : v, () => {}] };
      if (name === "@/lib/team-voice-members") return { voiceMemberRows };
      if (name === "@/lib/team-lobby")
        return { countdownMs: () => 60000, contestStartRemaining: () => 60000 };
      return Object.fromEntries(
        ["VStack", "HStack", "Heading", "Token", "Text", "List", "ListItem", "Button"].map((n) => [
          n,
          n,
        ])
      );
    },
    exports,
    { now: () => 0 }
  );
  const part = { label: "1", problem_label: "P1", holder: "Alice", holder_is_me: false };
  const render = (patch) => {
    const result = exports.TeamLobby({
      state: {
        status: "team",
        sampledAt: 0,
        pending: false,
        board: {
          team: { name: "Team" },
          members: [],
          parts: [{ ...part, ...patch }],
          phase: { name: "discussion", starts_at: "2026-01-01T00:00:00Z" },
          allocation: { locked: false },
        },
      },
      contestUid: "contest",
    });
    const picker = result.props.children.find(
      (n) => n?.type === "VStack" && n.props.children?.[0]?.props?.children === "Parts"
    );
    // VStack > [Heading, comment, <div class="team-lobby-parts">]
    const grid = picker.props.children.find((n) => n?.props?.className === "team-lobby-parts");
    return grid.props.children[0];
  };
  const flat = (node) =>
    node == null || node === false
      ? ""
      : Array.isArray(node)
        ? node.map(flat).join(" ")
        : typeof node !== "object"
          ? String(node)
          : [node.props?.label, node.props?.children].map(flat).join(" ");

  const old = render({});
  assert.equal(old.props["data-state"], "taken", "a teammate's part is not selectable");
  assert.match(old.props["aria-label"], /^Part 1, held by Alice$/);
  assert.match(flat(old), /P1/);
  assert.match(flat(old), /Alice/);

  // A long name ends inside its card: it is cut there, and has the whole name to show.
  const holder = "Venkatanarasimharajuvaripeta Subramaniam";
  const nameOf = (card) =>
    card.props.children[0].props.children.find((n) => n?.props?.variant).props;
  const badge = nameOf(render({ holder }));
  assert.equal(badge.style.minWidth, 0, "the badge may become narrower than the name");
  assert.equal(badge.label.props.title, holder);
  assert.equal(badge.label.props.children, holder);
  const { overflow, textOverflow, whiteSpace, minWidth } = badge.label.props.style;
  assert.deepEqual(
    [overflow, textOverflow, whiteSpace, minWidth],
    ["hidden", "ellipsis", "nowrap", 0]
  );

  const title = "VeryLongUnbrokenAuthoredTitle".repeat(8);
  const summary = "<b>Authored text, not HTML</b>";
  const next = render({ title, summary });
  const shown = flat(next);
  assert.match(shown, /VeryLongUnbrokenAuthoredTitle/);
  // The summary is on the card, not behind a disclosure, and is text.
  assert.ok(shown.includes(summary), "the authored summary is rendered as text");

  // An unheld part is the control that takes it.
  const open = render({ holder: null });
  assert.equal(open.props["data-state"], "open");
  assert.match(open.props["aria-label"], /^Claim part 1$/);
  assert.equal(nameOf(open).label, "Open");
  const own = render({ holder: "You", holder_is_me: true });
  assert.equal(nameOf(own).label, "Yours");
  assert.equal(own.props["data-state"], "mine");
  assert.match(own.props["aria-label"], /^Release part 1$/);
  assert.equal(own.props["aria-pressed"], true);
});

test("voice presentation moves between reserved lobby region and the workspace footer without a second owner", () => {
  const source = readFileSync(
    new URL("./components/TeamVoicePresentation.tsx", import.meta.url),
    "utf8"
  );
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  new Function(
    "require",
    "exports",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )((name) => {
    if (name === "react")
      return {
        useEffect() {},
        useRef: (value) => ({ current: value }),
        useState: () => [false, () => {}],
      };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "react-dom") return { createPortal: (node, target) => ({ node, target }) };
    if (name === "@/lib/team-voice-presentation")
      return {
        voiceStatusText: (status) => `Voice status: ${status}`,
        voiceErrorAdvice,
      };
    return Object.fromEntries(
      ["Button", "Popover", "HStack", "Text", "Mic", "MicOff"].map((n) => [n, n])
    );
  }, exports);
  const props = {
    compact: false,
    lobbyTarget: { id: "lobby" },
    toolbarTarget: { id: "footer" },
    suspended: false,
    snapshot: null,
    onToggleMute() {},
    onRequestJoin() {},
    onDismiss() {},
    canJoin: true,
    children: { id: "settings" },
  };
  const lobby = exports.TeamVoicePresentation(props);
  assert.equal(lobby.target, props.lobbyTarget);
  assert.equal(lobby.node, props.children);
  const cameraTarget = { id: "camera" };
  for (const [status, muted, color, mutePending = false] of [
    ["connected", false, "green"],
    ["connected", true, "red"],
    ["connected", true, "red", true],
    ["reconnecting", false, "yellow"],
    ["unavailable", false, "yellow"],
  ]) {
    let toggles = 0;
    const view = exports.TeamVoicePresentation({
      ...props,
      compact: true,
      cameraTarget,
      snapshot: { status, muted, mutePending, peers: [] },
      onToggleMute() {
        toggles += 1;
      },
    });
    const portal = view.props.children[1];
    assert.equal(portal.target, cameraTarget);
    const controls = portal.node.props.children;
    const mic = controls[0];
    assert.equal(mic.props.isIconOnly, true);
    assert.equal(mic.props.icon.props.style.color, `var(--color-text-${color})`);
    if (mutePending) {
      assert.equal(mic.props.isDisabled, true);
      assert.equal(mic.props.isLoading, true);
      assert.equal(mic.props.label, "Updating microphone");
      continue;
    }
    mic.props.onClick();
    assert.equal(toggles, ["connected", "reconnecting"].includes(status) ? 1 : 0);
    assert.equal(controls[1].props.children.props.label, "Team voice settings");
    assert.equal(view.props.children[0].target, props.toolbarTarget);
  }
});

function renderVoiceSettings({
  compact = false,
  connected = false,
  muted = true,
  mutePending = false,
  status = "connected",
  enabled = true,
  membersTarget = null,
  renderMembers,
  suspended = false,
  error = null,
  outputPaused = false,
  inputLevel = 0,
} = {}) {
  const source = readFileSync(
    new URL("./components/TeamVoiceControls.tsx", import.meta.url),
    "utf8"
  );
  const exports = {};
  let snapshotUsed = false;
  const snapshot = connected
    ? { status, muted, mutePending, inputLevel, peers: [], error, outputPaused }
    : null;
  const jsx = (type, props) => ({ type, props });
  new Function(
    "require",
    "exports",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )((name) => {
    if (name === "react")
      return {
        useEffect() {},
        useRef: (v) => ({ current: v }),
        useState: (v) => {
          if (v === null && !snapshotUsed) {
            snapshotUsed = true;
            return [snapshot, () => {}];
          }
          return [v, () => {}];
        },
      };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "react-dom")
      return {
        createPortal: (children, target) => ({ type: "portal", props: { children, target } }),
      };
    if (name === "@/lib/team-voice-input") return { createVoiceAutoJoinGate: () => ({}) };
    if (name === "./VoiceEndedNotice") return { useVoiceEndedNotice: () => null };
    if (name === "@/lib/team-voice-members")
      return {
        voiceMemberRows: () => [
          { key: "self", member: { display_name: "Candidate", is_me: true }, status: "muted" },
        ],
      };
    if (name === "@/lib/team-voice-presentation")
      return {
        voiceStatusText: () => "Connected",
        voiceErrorAdvice: (value) => value,
        voiceNoticeText: (value, message, projection) => value ?? message.text ?? projection,
        PLAYBACK_STILL_BLOCKED: "Playback is still blocked.",
        outputRetryFailure: () => "Audio output still did not respond.",
      };
    return Object.fromEntries(
      [
        "TeamVoicePresentation",
        "Button",
        "LeaveTeamVoice",
        "VStack",
        "HStack",
        "Text",
        "List",
        "ListItem",
        "Slider",
        "Selector",
      ].map((n) => [n, n])
    );
  }, exports);
  const tree = exports.TeamVoiceControls({
    contestUid: "contest",
    enabled,
    compact,
    membersTarget,
    renderMembers,
    suspended,
    projection: {
      status: "team",
      error: null,
      board: { team: { name: "Team" }, phase: { voice_open: true }, members: [] },
    },
  });
  const settings = tree.props.children.find((node) => node?.props?.onToggleMute)?.props.children;
  const roster = settings?.props.children.find((n) => n?.type === "VStack" && n.props.as);
  return { settings, roster, tree };
}

test("lobby has no duplicate audio roster and workspace retains member settings", () => {
  for (const connected of [false, true]) {
    const lobby = renderVoiceSettings({ connected });
    assert.equal(lobby.roster, undefined);
    assert.equal(lobby.settings.props.style.maxHeight, undefined);
    assert.doesNotMatch(JSON.stringify(lobby.settings), /Member audio settings/);
  }
  const workspace = renderVoiceSettings({ compact: true, connected: true });
  assert.equal(workspace.roster.props.as, "section");
  assert.equal(workspace.settings.props.style.maxHeight, "60vh");
});

test("connected voice uses the mic control for state and shortcut without redundant guidance", () => {
  for (const compact of [false, true]) {
    for (const muted of [true, false]) {
      const { settings } = renderVoiceSettings({ connected: true, compact, muted });
      const header = settings.props.children[0];
      const mic = header.props.children.find(
        (node) => node?.props?.label === (muted ? "Muted" : "Live")
      );
      if (compact) {
        assert.equal(mic, undefined, "workspace uses only the persistent footer microphone");
        continue;
      }
      assert.equal(mic.props["aria-pressed"], !muted);
      assert.equal(mic.props.variant, "secondary");
      assert.equal(mic.props["aria-keyshortcuts"], "Control+Shift+M");
      assert.match(mic.props.tooltip, /Ctrl\+Shift\+M/);
      assert.equal(
        header.props.children[1],
        false,
        "connected status is conveyed by the mic button"
      );
      if (!muted) {
        assert.equal(mic.props.style, undefined);
      }
      const rendered = JSON.stringify(settings);
      assert.doesNotMatch(
        rendered,
        /Microphone starts muted|microphone starts muted|controlled by the system audio settings|Mute shortcut:/
      );
    }
  }
  const pending = renderVoiceSettings({ connected: true, mutePending: true });
  const mic = pending.settings.props.children[0].props.children.find(
    (node) => node?.props?.label === "Updating microphone"
  );
  assert.equal(mic.props.isLoading, true);
  assert.equal(mic.props.isDisabled, true);
  const reconnecting = renderVoiceSettings({ connected: true, status: "reconnecting" });
  assert.equal(reconnecting.settings.props.children[0].props.children[1].props.role, "status");
});

test("leave confirmation keeps Stay primary and only confirms a deliberate leave", () => {
  const source = readFileSync(new URL("./components/LeaveTeamVoice.tsx", import.meta.url), "utf8");
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  let confirming = false;
  let leaves = 0;
  new Function(
    "require",
    "exports",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )((name) => {
    if (name === "react")
      return {
        useState: () => [
          confirming,
          (value) => {
            confirming = value;
          },
        ],
        useRef: () => ({ current: null }),
        useEffect: () => {},
      };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    return { Button: "Button", HStack: "HStack", Text: "Text" };
  }, exports);
  const render = () =>
    exports.LeaveTeamVoice({
      onLeave: () => {
        leaves++;
      },
    });
  assert.equal(render().props.variant, "secondary");
  render().props.onClick();
  assert.equal(leaves, 0, "opening confirmation never disconnects voice");
  const stay = render().props.children[1];
  assert.equal(stay.props.variant, "primary");
  stay.props.onClick();
  assert.equal(leaves, 0);
  assert.equal(render().props.label, "Leave voice");
  render().props.onClick();
  const leave = render().props.children[2];
  assert.equal(leave.props.variant, "destructive");
  leave.props.onClick();
  assert.equal(leaves, 1);
  assert.equal(render().props.label, "Leave voice");
});

test("recovery actions remain reachable when editing is locked, and locked entry precedes parts", () => {
  const source = readFileSync(new URL("./components/TeamLobby.tsx", import.meta.url), "utf8");
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  new Function(
    "require",
    "exports",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )((name) => {
    if (name === "react")
      return { useEffect() {}, useState: (v) => [typeof v === "function" ? v() : v, () => {}] };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "@/lib/team-voice-members") return { voiceMemberRows };
    if (name === "@/lib/team-lobby")
      return { countdownMs: () => 60000, contestStartRemaining: () => 0 };
    return Object.fromEntries(
      ["VStack", "HStack", "Heading", "Token", "Text", "List", "ListItem", "Button"].map((n) => [
        n,
        n,
      ])
    );
  }, exports);
  const actions = { type: "Help and Exit" };
  const board = {
    team: { name: "Team" },
    members: [],
    phase: { name: "choosing", starts_at: "2026-01-01T00:00:00Z" },
    allocation: { locked: false },
    parts: [{ label: "A", problem_label: "A", holder: null, holder_is_me: false }],
  };
  const render = (patch = {}) =>
    exports.TeamLobby({
      contestUid: "contest",
      state: { status: "team", sampledAt: 0, pending: false, board },
      actions,
      canEnter: false,
      ...patch,
    });
  const blocked = render();
  assert.equal(blocked.props.children[0].props.children[1], actions);
  const grid = blocked.props.children
    .find((n) => n?.type === "VStack" && n.props.children?.[0]?.props?.children === "Parts")
    .props.children.find((n) => n?.props?.className === "team-lobby-parts");
  assert.equal(
    grid.props.children[0].props.disabled,
    true,
    "editor lock disables claims without trapping recovery controls"
  );
  const locked = render({
    canEnter: true,
    state: {
      status: "team",
      sampledAt: 0,
      pending: false,
      board: {
        ...board,
        phase: { ...board.phase, name: "locked" },
        allocation: { locked: true },
        parts: [{ ...board.parts[0], holder_is_me: true }],
      },
    },
  });
  const entry = locked.props.children.findIndex(
    (n) =>
      n?.type === "VStack" &&
      n.props.children?.some?.(
        (child) => child?.type === "Button" && child.props.label === "Enter workspace"
      )
  );
  const partList = locked.props.children.findIndex(
    (n) => n?.type === "VStack" && n.props.children?.[0]?.props?.children === "Parts"
  );
  assert.ok(entry > 0 && entry < partList, "primary workspace entry is adjacent to phase guidance");

  const client = roomSource();
  const ast = ts.createSourceFile(
    "client.tsx",
    client,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  let lobby;
  function visit(node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "TeamLobby") lobby = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const inert = lobby.parent.openingElement.attributes.properties
    .find((prop) => ts.isJsxAttribute(prop) && prop.name.text === "inert")
    .initializer.getText(ast);
  assert.doesNotMatch(inert, /editorLocked/);
  for (const blocker of [
    "criticalOverlayActive",
    "networkOverlayActive",
    "leaveConfirm",
    "showSupportChat",
  ])
    assert.ok(inert.includes(blocker));
});

test("assignment roster renders once in its own rail with authoritative member assignments", () => {
  const source = readFileSync(new URL("./components/TeamLobby.tsx", import.meta.url), "utf8");
  const exports = {};
  const jsx = (type, props) => ({ type, props });
  new Function(
    "require",
    "exports",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )((name) => {
    if (name === "react")
      return { useEffect() {}, useState: (v) => [typeof v === "function" ? v() : v, () => {}] };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "@/lib/team-voice-members") return { voiceMemberRows };
    if (name === "@/lib/team-lobby")
      return { countdownMs: () => 60000, contestStartRemaining: () => 0 };
    return Object.fromEntries(
      ["VStack", "HStack", "Heading", "Token", "Text", "List", "ListItem", "Button"].map((n) => [
        n,
        n,
      ])
    );
  }, exports);
  assert.equal(exports.TeamLobbyMembers({ state: { board: null } }), null);
  const members = [
    {
      member_uid: "me",
      display_name: "Same name",
      is_me: true,
      part_label: "A",
      assigned_by: null,
    },
    {
      member_uid: "peer",
      display_name: "Same name",
      is_me: false,
      part_label: "B",
      assigned_by: "auto",
    },
    {
      member_uid: "waiting",
      display_name: "Waiting member",
      is_me: false,
      part_label: null,
      assigned_by: null,
    },
  ];
  const state = {
    status: "team",
    sampledAt: 0,
    pending: false,
    board: {
      team: { name: "Team" },
      phase: { name: "choosing", starts_at: "2026-01-01T00:00:00Z" },
      allocation: { locked: false },
      parts: [],
      members,
    },
  };
  const rail = exports.TeamLobbyMembers({ state });
  assert.equal(rail.props.as, "aside");
  assert.equal(rail.props.className, "team-lobby-members");
  assert.equal(rail.props.style.overflow, undefined, "members share page scrolling");
  const rows = rail.props.children.props.children;
  assert.equal(rows.length, 3);
  // A node label wraps; a plain string label would truncate long names.
  assert.equal(rows[0].props.label.type, "Text");
  assert.equal(rows[0].props.label.props.children, "Same name (you)");
  assert.equal(rows[0].props.description.props.children, "Part A");
  assert.equal(rows[1].props.description.props.children, "Part B");
  assert.equal(rows[1].props.endContent.props.children[2].props.label, "Auto-assigned");
  assert.equal(rows[2].props.description.props.children, "No part selected");
  const snapshot = {
    status: "connected",
    muted: true,
    peers: [{ memberUid: "peer", muted: false, speaking: true, volume: 0.6 }],
  };
  const changes = [];
  const liveRows = exports.TeamLobbyMembers({
    state,
    snapshot,
    onVolume: (...change) => changes.push(change),
  }).props.children.props.children;
  const presence = (row) => {
    const { name, status } = row.props.endContent.props.children[0].props;
    return `${name}: ${status}`;
  };
  assert.equal(presence(liveRows[0]), "Same name: muted");
  assert.equal(presence(liveRows[1]), "Same name: speaking");
  assert.equal(presence(liveRows[2]), "Waiting member: not in voice");
  liveRows[1].props.endContent.props.children[1].props.onChange(35);
  assert.deepEqual(changes, [["peer", 0.35]]);
  assert.equal(presence(rows[1]), "Same name: join voice to see");
  const main = exports.TeamLobby({
    state,
    contestUid: "contest",
    onClaim() {},
    onRelease() {},
    onEnter() {},
  });
  // The roster lives in its own rail; the main column holds the picker only.
  assert.equal(
    main.props.children.filter((node) => node?.type === "List").length,
    0,
    "the roster is not duplicated into the main column"
  );
  assert.equal(
    main.props.children.filter(
      (node) => node?.type === "VStack" && node.props.children?.[0]?.props?.children === "Parts"
    ).length,
    1,
    "main content carries exactly one part picker"
  );
});

test("lobby keeps action feedback mounted and readiness guidance stable", () => {
  const source = readFileSync(new URL("./components/TeamLobby.tsx", import.meta.url), "utf8");
  assert.match(source, /<VStack gap=\{0\} className="team-lobby-feedback">/);
  // The lock-in action keeps one label whatever the state: a label that
  // changes changes the button's width, above a list people are reading.
  assert.doesNotMatch(source, /board.readiness\?\.mine\s*\?/);
  assert.match(source, /label="Lock in my part"/);
  const styles = readFileSync(new URL("./components/workspace-styles.ts", import.meta.url), "utf8");
  assert.match(styles, /team-lobby-feedback \{ min-height:var\(--spacing-6\)/);
  // A card keeps its width whatever its state says, so claiming or releasing
  // does not shuffle the cards under the pointer.
  assert.match(styles, /team-lobby-part-card \{ min-width:0; \}/);
});

test("voice owner portals the rail even when disabled and suspends its controls", () => {
  const target = {};
  for (const enabled of [false, true]) {
    const seen = [];
    const { tree } = renderVoiceSettings({
      enabled,
      connected: true,
      suspended: true,
      membersTarget: target,
      renderMembers: (snapshot, volume) => {
        seen.push(snapshot);
        assert.equal(typeof volume, "function");
        return { type: "roster" };
      },
    });
    const portal = tree.props.children.find((node) => node?.type === "portal");
    assert.equal(portal.props.target, target);
    assert.equal(portal.props.children.props.inert, true);
    assert.equal(portal.props.children.props.children.type, "roster");
    assert.equal(seen[0]?.status ?? null, enabled ? "connected" : null);
  }
});

test("the team activity live region is mounted even with nothing to announce", () => {
  const source = readFileSync(
    new URL("./components/TeamActivityNotices.tsx", import.meta.url),
    "utf8"
  );
  const exports = {};
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function("require", "exports", js)((name) => {
    if (name === "react")
      return { useState: (v) => [v, () => {}], useRef: (v) => ({ current: v }), useEffect() {} };
    if (name === "react/jsx-runtime") return { jsx: (type, props) => ({ type, props }) };
    return { teamActivity: () => [] };
  }, exports);
  for (const suspended of [false, true]) {
    const tree = exports.TeamActivityNotices({ board: null, suspended });
    assert.equal(tree.props.role, "status");
    assert.deepEqual(tree.props.children, []);
  }
});

function asWebView(t) {
  // Output routing and the meter are WebView controls; this runner reports Linux.
  const platform = Object.getOwnPropertyDescriptor(globalThis.navigator, "platform");
  Object.defineProperty(globalThis.navigator, "platform", {
    value: "MacIntel",
    configurable: true,
  });
  t.after(() => {
    if (platform) Object.defineProperty(globalThis.navigator, "platform", platform);
    else delete globalThis.navigator.platform;
  });
}
function findLabel(node, label) {
  if (!node || typeof node !== "object") return null;
  if (node.props?.label === label) return node;
  for (const child of [node.props?.children].flat())
    if (child && typeof child === "object") {
      const hit = findLabel(child, label);
      if (hit) return hit;
    }
  return null;
}

test("the microphone meter button never touches routing or playback", (t) => {
  asWebView(t);
  const metered = renderVoiceSettings({ connected: true, inputLevel: null });
  assert.ok(findLabel(metered.settings, "Enable microphone meter"));
  const source = readFileSync(
    new URL("./components/TeamVoiceControls.tsx", import.meta.url),
    "utf8"
  );
  const meter = source.match(/label="Enable microphone meter"[\s\S]*?onClick=\{([^\n]*)\}/);
  assert.ok(meter);
  assert.match(meter[1], /resumeInputMeter\(\)/);
  assert.doesNotMatch(meter[1], /retryPlayback|setOutputDevice/);
});

test("a paused output offers Retry audio output through the session-guarded report()", (t) => {
  asWebView(t);
  const paused = renderVoiceSettings({
    connected: true,
    error: "Audio output did not respond. Playback is paused; choose Retry audio output.",
    outputPaused: true,
  });
  assert.ok(
    findLabel(paused.settings, "Retry audio output"),
    "no working retry for a paused output"
  );
  assert.equal(
    findLabel(renderVoiceSettings({ connected: true }).settings, "Retry audio output"),
    null
  );
  const source = readFileSync(
    new URL("./components/TeamVoiceControls.tsx", import.meta.url),
    "utf8"
  );
  const retry = source.match(/label="Retry audio output"[\s\S]*?report\(([\s\S]*?)\n\s*\)/);
  assert.ok(retry, "Retry audio output reports through the session-guarded report()");
  assert.match(retry[1], /\(voice\) => voice\.retryPlayback\(\)/);
  // A refused play() is a playback problem, not an output one.
  assert.match(retry[1], /outputRetryFailure/);
  const playback = source.match(/label="Retry audio playback"[\s\S]*?report\(([\s\S]*?)\n\s*\)/);
  // Retry audio playback also routes a paused teammate: an output that still
  // does not respond is reported as output, not as blocked playback.
  assert.match(
    source,
    /label="Retry audio playback"\s*isDisabled=\{suspended\}\s*onClick=\{\(\) =>\s*report\(\s*\(voice\) => voice\.retryPlayback\(\),\s*outputRetryFailure\s*,?\s*\)\s*\}/,
    "Retry audio playback labels a paused output as blocked playback"
  );
});

test("Retry audio output follows the paused output, not the message that won the status line", (t) => {
  asWebView(t);
  // A microphone error outranks the paused output in the status line; the
  // paused teammate still needs its retry.
  const behindMicrophone = renderVoiceSettings({
    connected: true,
    error: "Native microphone could not be changed.",
    outputPaused: true,
  });
  assert.ok(
    findLabel(behindMicrophone.settings, "Retry audio output"),
    "a paused output lost its retry behind a microphone error"
  );
  assert.equal(
    findLabel(
      renderVoiceSettings({
        connected: true,
        error: "Native microphone could not be changed.",
      }).settings,
      "Retry audio output"
    ),
    null,
    "Retry audio output shown while output plays"
  );
});

test("the voice status line shows the newest relevant message", () => {
  const source = readFileSync(
    new URL("./components/TeamVoiceControls.tsx", import.meta.url),
    "utf8"
  );
  assert.match(
    source,
    /voiceNoticeText\(snapshot\?\.error \?\? null, messageState, projectionMessage\)/
  );
  assert.doesNotMatch(source, /voiceErrorAdvice\(snapshot\?\.error \?\? null\) \?\? message/);
});
