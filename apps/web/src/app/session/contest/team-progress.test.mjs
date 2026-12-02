import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { voteRemainingMs, shownIntegration } from "../../../lib/team-vote.ts";

function harness(file, exported, browser = { addEventListener() {}, removeEventListener() {} }) {
  const source = readFileSync(new URL(`./components/${file}.tsx`, import.meta.url), "utf8");
  const values = [],
    effects = [],
    pending = [];
  let cursor = 0;
  const jsx = (type, props) => ({ type, props });
  const exports = {};
  new Function(
    "require",
    "exports",
    "performance",
    "setInterval",
    "clearInterval",
    "window",
    ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText
  )(
    (name) => {
      if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (name === "react")
        return {
          useRef(initial) {
            const index = cursor++;
            return (values[index] ??= { current: initial });
          },
          useCallback(fn) {
            return fn;
          },
          useState(initial) {
            const index = cursor++;
            if (!(index in values))
              values[index] = typeof initial === "function" ? initial() : initial;
            return [
              values[index],
              (value) => {
                values[index] = typeof value === "function" ? value(values[index]) : value;
              },
            ];
          },
          useEffect(fn, deps) {
            const index = cursor++;
            if (!effects[index] || deps.some((v, i) => !Object.is(v, effects[index][i]))) {
              effects[index] = deps;
              pending.push(fn);
            }
          },
        };
      if (name === "../escape-ownership") return { acquireOrdinaryEscape: () => () => {} };
      if (name === "next/dynamic") return { default: () => "TeamResultsView" };
      if (name === "@/lib/team-vote")
        return {
          voteRemainingMs,
          shownIntegration,
          integrationStatus: () => "Completed",
          integrationPartStatus: () => "Verdict pending",
        };
      return new Proxy({}, { get: (_, key) => String(key) });
    },
    exports,
    { now: () => 0 },
    () => 1,
    () => {},
    browser
  );
  return (props) => {
    cursor = 0;
    exports[exported](props);
    pending.splice(0).forEach((fn) => fn());
    cursor = 0;
    return exports[exported](props);
  };
}
function nodes(tree) {
  if (!tree || typeof tree !== "object") return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.props?.children)];
}
function text(tree) {
  if (tree == null || tree === false) return "";
  if (Array.isArray(tree)) return tree.map(text).join(" ");
  if (typeof tree !== "object") return String(tree);
  return text(tree.props?.children);
}
const state = () => ({
  status: "team",
  sampledAt: 0,
  pending: false,
  error: null,
  board: {
    team: { uid: "team" },
    server_time: "2026-01-01T00:00:00Z",
    allocation: { locked: true },
    parts: [{ label: "A", problem_label: "A", holder_is_me: true, revision: 2 }],
    submission: {
      revision: 4,
      votes: 2,
      needed: 3,
      mine: false,
      deadline: "2026-01-01T00:01:00Z",
      submitted_revision: null,
      submitted_by: null,
      integration: null,
      last_result: null,
    },
  },
});

test("the team view opens full page, lists the parts, and keeps every section reachable", () => {
  const render = harness("TeamWorkspacePanel", "default");
  const props = { state: state(), contestUid: "contest", suspended: false };
  let tree = render(props);
  const toolbar = nodes(tree).find((n) => n.type === "Button");
  assert.equal(toolbar.props.label, "Team");
  toolbar.props.onClick();
  tree = render(props);
  // A view, not a centred prompt.
  const dialog = nodes(tree).find((n) => n.type === "AccessDialog");
  assert.match(dialog.props.width, /100vw/);
  assert.match(dialog.props.height, /100dvh/);
  const sections = nodes(tree).find((n) => n.props?.["aria-label"] === "Team sections");
  assert.deepEqual(
    sections.props.children.map((n) => n.props.label),
    ["Progress", "Integration", "Standings", "Benchmarks"]
  );
  assert.doesNotMatch(text(tree), /open Attempts below the editor/);
  for (const section of ["integration", "live", "benchmarks"]) {
    sections.props.onChange(section);
    tree = render(props);
    assert.equal(nodes(tree).find((n) => n.type === "TeamResultsView").props.section, section);
  }
  assert.equal(
    nodes(render({ ...props, suspended: true })).some((n) => n.type === "AccessDialog"),
    false
  );
});

test("approvals use the displayed revision and expose own state without individual teammate votes", () => {
  const render = harness("TeamVotePanel", "TeamVotePanel");
  const s = state(),
    calls = [];
  const props = {
    state: s,
    onApprove: (r) => calls.push(["approve", r]),
    onWithdraw: (r) => calls.push(["withdraw", r]),
  };
  let tree = render(props);
  const progress = nodes(tree).find((n) => n.type === "ProgressBar");
  assert.equal(progress.props.label, "2 of 3 done");
  assert.equal(progress.props.value, 2);
  assert.equal(progress.props.max, 3);
  assert.equal(nodes(tree).find((n) => n.type === "Button").props.label, "My part is done");
  assert.doesNotMatch(text(tree), /You have not approved this revision/);
  nodes(tree)
    .find((n) => n.type === "Button")
    .props.onClick();
  s.board.submission.mine = true;
  tree = render(props);
  assert.doesNotMatch(text(tree), /You approved this revision/);
  const withdraw = nodes(tree).find((n) => n.type === "Button");
  assert.equal(withdraw.props.label, "I'm not done");
  withdraw.props.onClick();
  assert.deepEqual(calls, [
    ["approve", 4],
    ["withdraw", 4],
  ]);
  // An approval now carries to the next revision, so a teammate's save must
  // not be announced as having thrown everyone's away.
  s.board.submission.revision = 5;
  assert.doesNotMatch(text(render(props)), /no longer count/);
});

test("unsafe vote states stay disabled and expiry waits for server confirmation", () => {
  const render = harness("TeamVotePanel", "TeamVotePanel");
  for (const patch of [
    (s) => {
      s.pending = true;
    },
    (s) => {
      s.status = "error";
      s.error = "Vote could not be saved";
    },
    (s) => {
      s.board.allocation.locked = false;
    },
    (s) => {
      s.board.submission.revision = 0;
    },
    (s) => {
      s.board.submission.submitted_revision = 4;
    },
    (s) => {
      s.board.submission.deadline = s.board.server_time;
    },
  ]) {
    const s = state();
    patch(s);
    const tree = render({ state: s });
    assert.equal(nodes(tree).find((n) => n.type === "Button").props.isDisabled, true);
    if (s.board.submission.revision === 0)
      assert.equal(
        nodes(tree).find((n) => n.type === "Button").props.label,
        "Submit your part first"
      );
    if (s.error)
      // Banner carries role="alert" itself for an error.
      assert.ok(
        nodes(tree).some(
          (n) => n.type === "Banner" && n.props.status === "error" && n.props.title === s.error
        )
      );
    if (s.board.submission.deadline === s.board.server_time)
      assert.match(text(tree), /Deadline reached. Waiting for the server/);
  }
  assert.equal(
    nodes(render({ state: state(), suspended: true })).find((n) => n.type === "Button").props
      .isDisabled,
    true
  );
  assert.match(text(render({ state: { board: null } })), /unavailable/);
});

test("team progress handles Escape without restoring focus into a suspended workspace", () => {
  let key;
  const browser = {
    addEventListener: (name, fn) => {
      key = fn;
    },
    removeEventListener() {},
  };
  const render = harness("TeamWorkspacePanel", "default", browser);
  const props = { state: state(), contestUid: "contest", suspended: false };
  nodes(render(props))
    .find((n) => n.type === "Button")
    .props.onClick();
  const dialog = nodes(render(props)).find((n) => n.type === "AccessDialog");
  let prevented = false;
  key({
    key: "Escape",
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(
    nodes(render(props)).some((n) => n.type === "AccessDialog"),
    false
  );
  assert.equal(dialog.props.shouldRestoreFocus(), true);
  render({ ...props, suspended: true });
  assert.equal(dialog.props.shouldRestoreFocus(), false);
});

test("approval deadlines distinguish hours from minutes at the hour boundary", () => {
  for (const [seconds, expected] of [
    [59, "0:59"],
    [3599, "59:59"],
    [3600, "1:00:00"],
    [7800, "2:10:00"],
  ]) {
    const s = state();
    s.board.submission.deadline = new Date(
      Date.parse(s.board.server_time) + seconds * 1000
    ).toISOString();
    const render = harness("TeamVotePanel", "TeamVotePanel");
    assert.ok(text(render({ state: s })).includes(`or in ${expected}`));
  }
});

test("a sent revision names the deadline only when the deadline sent it", () => {
  for (const [reason, expected] of [
    [null, "Revision 4 sent"],
    ["vote", "Revision 4 sent"],
    ["deadline", "Revision 4 sent at the deadline"],
  ]) {
    const s = state();
    s.board.submission.submitted_revision = 4;
    s.board.submission.submitted_by = reason;
    const render = harness("TeamVotePanel", "TeamVotePanel");
    const badge = nodes(render({ state: s })).find(
      (n) => n.type === "Badge" && String(n.props.label).includes("sent")
    );
    assert.equal(badge.props.label, expected);
  }
});

test("server-confirmed current submission stops showing a pending deadline", () => {
  const s = state();
  s.board.submission.deadline = s.board.server_time;
  s.board.submission.submitted_revision = 4;
  s.board.submission.submitted_by = "deadline";
  const render = harness("TeamVotePanel", "TeamVotePanel");
  assert.doesNotMatch(text(render({ state: s })), /Waiting for the server|or in /);
  s.board.submission.revision = 5;
  assert.match(text(render({ state: s })), /Waiting for the server/);
});

test("the roster names the holder, the verdict and who is still not done", () => {
  const render = harness("TeamWorkspacePanel", "Roster");
  const board = {
    parts: [
      {
        label: "A",
        problem_label: "P1",
        title: "parse",
        holder_is_me: true,
        holder: "Me",
        submission_status: "completed",
        verdict: "AC",
      },
      {
        label: "B",
        problem_label: "P2",
        title: "clamp",
        holder_is_me: false,
        holder: "Asha",
        submission_status: null,
        verdict: null,
      },
    ],
    members: [
      { part_label: "A", is_me: true, display_name: "Me", approved: true },
      { part_label: "B", is_me: false, display_name: "Asha", approved: false },
    ],
  };
  const tree = render({ board });
  const flat = text(tree).replaceAll(/\s+/g, " ");
  assert.match(flat, /P1 parse You/);
  assert.match(flat, /P2 clamp Asha/);
  const labels = nodes(tree)
    .filter((n) => n.type === "Badge")
    .map((n) => n.props.label);
  // A verdict carries a word, never colour alone.
  assert.deepEqual(labels, ["Accepted", "Not submitted"]);
  const ticks = nodes(tree)
    .filter(
      (n) => typeof n.props?.["aria-label"] === "string" && /done/i.test(n.props["aria-label"])
    )
    .map((n) => n.props["aria-label"]);
  assert.deepEqual(ticks, ["Done", "Not done yet"]);
  // A server without per-member approvals shows no tick at all rather than a wrong one.
  const older = { ...board, members: board.members.map(({ approved, ...m }) => m) };
  assert.equal(
    nodes(render({ board: older })).some(
      (n) => typeof n.props?.["aria-label"] === "string" && /done/i.test(n.props["aria-label"])
    ),
    false
  );
});

test("a team short a member is told how the count can ever complete", () => {
  const render = harness("TeamVotePanel", "TeamVotePanel");
  const s = state();
  // Two of four locked in: the count cannot complete on its own.
  s.board.submission.votes = 2;
  s.board.submission.needed = 4;
  const waiting = text(render({ state: s })).replaceAll(/\s+/g, " ");
  assert.match(waiting, /Waiting on 2 teammates/);
  assert.match(waiting, /mark them absent/);

  // One left to come reads as one, not "1 teammates".
  const nearly = state();
  nearly.board.submission.votes = 3;
  nearly.board.submission.needed = 4;
  assert.match(text(render({ state: nearly })).replaceAll(/\s+/g, " "), /Waiting on 1 teammate\./);

  // Nobody waiting on anybody yet: no nagging.
  const fresh = state();
  fresh.board.submission.votes = 0;
  fresh.board.submission.needed = 4;
  assert.doesNotMatch(text(render({ state: fresh })), /Waiting on/);

  // Already handled: the absent line says it instead.
  const handled = state();
  handled.board.submission.votes = 2;
  handled.board.submission.needed = 3;
  handled.board.members = [
    { display_name: "Asha", is_me: false, part_label: "1", assigned_by: "claim", absent: true },
    { display_name: "Me", is_me: true, part_label: "2", assigned_by: "claim" },
  ];
  const marked = text(render({ state: handled })).replaceAll(/\s+/g, " ");
  assert.doesNotMatch(marked, /Waiting on/);
  assert.match(marked, /Marked absent: Asha/);

  // And nothing once the revision has gone.
  const sent = state();
  sent.board.submission.votes = 2;
  sent.board.submission.needed = 4;
  sent.board.submission.submitted_revision = sent.board.submission.revision;
  assert.doesNotMatch(text(render({ state: sent })), /Waiting on/);
});
