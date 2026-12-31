import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { describeUnreachable } from "../../../lib/network-error.ts";
import {
  ProctorApiError,
  clockIsSynchronised,
  listContests,
  serverNow,
} from "../../../lib/proctor-api.ts";
const source = readFileSync(new URL("./ContestsPanel.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, {
  compilerOptions: {
    jsx: ts.JsxEmit.ReactJSX,
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;
const jsx = (type, props) => ({ type, props });
let orderedAt;
let serverTime = 1_000;
let effects = [];
let stateUpdates = [];
const context = {
  exports: {},
  require(name) {
    if (name === "react")
      return {
        memo: (fn) => fn,
        useState: (initial) => [initial(), (value) => stateUpdates.push(value)],
        useEffect: (effect) => effects.push(effect),
        useMemo: (fn) => fn(),
      };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx };
    if (name === "@/lib/proctor-api") return { serverNow: () => serverTime };
    if (name === "./utils")
      return {
        getContestEntryState: (_contest, now) => {
          orderedAt = now;
          return { phase: "upcoming" };
        },
      };
    if (name === "./home-contest-presentation")
      return {
        sortHomeContests: (contests, phase) => {
          contests.forEach(phase);
          return contests;
        },
      };
    return new Proxy({}, { get: (_, key) => key });
  },
};
vm.runInNewContext(code, context);
function all(node) {
  return !node || typeof node !== "object"
    ? []
    : [node, ...[node.props?.children].flat(Infinity).flatMap(all)];
}
function render(props) {
  return all(
    context.exports.ContestsPanel({
      contests: [],
      loading: false,
      theme: "light",
      onPreflight() {},
      onSearchChange() {},
      ...props,
    })
  );
}
const contests = [{ id: "one", title: "Algorithms" }];

test("contest ordering uses the same server time as its entry card", () => {
  serverTime = 1_000;
  effects = [];
  stateUpdates = [];
  render({ contests });
  assert.equal(orderedAt, 1_000);
  // The first contest response can establish server time after the panel mounts.
  serverTime = 2_000;
  effects[0]();
  assert.deepEqual(stateUpdates, [2_000]);
});

test("contest list HTTP Date anchors Home timing despite a wrong device clock", async (t) => {
  const serverTime = Date.parse("2026-10-25T12:00:00Z");
  t.mock.method(Date, "now", () => serverTime + 24 * 60 * 60 * 1000);
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("[]", { headers: { Date: new Date(serverTime).toUTCString() } })
  );

  assert.deepEqual(await listContests(), []);
  assert.equal(clockIsSynchronised(), true);
  assert.ok(Math.abs(serverNow() - serverTime) < 1_000);
});

test("cached data plus failed refresh and search miss keeps stale notice and Clear search", () => {
  let search;
  const nodes = render({
    contests,
    error: "Refresh failed",
    searchQuery: "nothing",
    onSearchChange: (value) => {
      search = value;
    },
  });
  assert.equal(nodes.find((n) => n.type === "Banner").props.title, "Refresh failed");
  assert.match(nodes.find((n) => n.type === "Banner").props.description, /last available/);
  const empty = nodes.find((n) => n.type === "ListEmpty");
  assert.equal(empty.props.title, "No matching contests");
  empty.props.actions.props.onClick();
  assert.equal(search, "");
  assert.ok(nodes.some((n) => n.props?.children === "0 of 1"));
});
test("cached matches remain visible with stale notice", () => {
  const nodes = render({ contests, error: "Refresh failed", searchQuery: "algo" });
  assert.ok(nodes.some((n) => n.type === "ActiveContestCard"));
  assert.ok(nodes.some((n) => n.type === "Banner"));
  assert.equal(
    nodes.some((n) => n.type === "ListEmpty"),
    false
  );
});
test("source without data plus error shows unavailable, not a search miss", () => {
  const nodes = render({ error: "Refresh failed", searchQuery: "nothing" });
  assert.equal(nodes.find((n) => n.type === "Banner").props.title, "Contests unavailable");
  assert.equal(
    nodes.some((n) => n.type === "ListEmpty"),
    false
  );
});
test("a list that did not come says why, with or without older contests", () => {
  const errorReason = "The answer did not come from the exam server.";
  const banner = (props) => render(props).find((n) => n.type === "Banner").props;
  const empty = banner({ error: "Could not load your contests.", errorReason });
  assert.equal(empty.title, "Contests unavailable");
  assert.equal(empty.description, errorReason);
  const stale = banner({ contests, error: "Could not refresh sessions.", errorReason });
  assert.equal(stale.title, "Could not refresh sessions.");
  assert.ok(stale.description.startsWith(`${errorReason} Showing the last available contests.`));
  // Nothing known about it: the sentences as before.
  assert.equal(banner({ error: "Failed" }).description, "Use Refresh above to try again.");
  assert.match(banner({ contests, error: "Failed" }).description, /^Showing the last available/);
});

test("Home hands on the reason when there was no answer of the server", () => {
  const page = readFileSync(new URL("../page.tsx", import.meta.url), "utf8");
  const start = page.indexOf("  const listErrorReason =");
  assert.ok(start > 0, "Home has a reason");
  const code = ts.transpileModule(page.slice(start, page.indexOf(";\n", start) + 1), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const reason = (error) =>
    new Function(
      "invitedContestsQuery",
      "ProctorApiError",
      "describeUnreachable",
      `${code}; return listErrorReason;`
    )({ error }, ProctorApiError, describeUnreachable);
  assert.match(reason(new ProctorApiError("", 0, "BAD_RESPONSE")), /fully connected/);
  assert.match(reason(new ProctorApiError("", 0, "UNREACHABLE")), /Cannot reach the exam server/);
  for (const error of [undefined, new Error("x"), new ProctorApiError("Busy", 503)])
    assert.equal(reason(error), null);
  assert.match(page, /<ContestsPanel[^>]*?\serrorReason=\{listErrorReason\}/);
});

test("successful empty source and ordinary search miss retain distinct empty states", () => {
  assert.equal(render().find((n) => n.type === "ListEmpty").props.title, "No contests yet");
  assert.equal(
    render({ contests, searchQuery: "nothing" }).find((n) => n.type === "ListEmpty").props.title,
    "No matching contests"
  );
});
test("a list that failed to load neither shows nor announces a count (D-08)", () => {
  const status = (nodes) => nodes.find((n) => n.props?.role === "status" && n.type === "Text");
  for (const searchQuery of ["", "algo"]) {
    const nodes = render({ error: "Refresh failed", searchQuery });
    // The live region stays mounted (so a later count is announced) but says nothing.
    assert.equal(status(nodes).props.children, "", searchQuery);
    assert.equal(nodes.find((n) => n.type === "Banner").props.title, "Contests unavailable");
  }
  // A loaded list, even an empty one, still says how many.
  assert.equal(status(render()).props.children, "0 assigned");
  assert.equal(status(render({ contests })).props.children, "1 assigned");
  // Stale contests after a failed refresh are real and still counted.
  assert.equal(status(render({ contests, error: "Refresh failed" })).props.children, "1 assigned");
});
test("only the card of the contest that Resume leads to is told so", () => {
  const two = [...contests, { id: "two", title: "Practice" }];
  const told = (resumeContestId) =>
    render({ contests: two, resumeContestId })
      .filter((n) => n.type === "ActiveContestCard")
      .map((n) => n.props.isResumable);
  assert.deepEqual(told("one"), [true, false]);
  assert.deepEqual(told(null), [false, false]);
});

test("the list loads in the frame of a contest, and only its words are read out", () => {
  const nodes = render({ loading: true });
  const list = render({ contests }).find((n) => n.type === "List");
  const frame = nodes.find((n) => n.props?.style && n.props.style === list.props.style);
  assert.ok(frame, "the frame is not the one of the contests");
  const inside = all(frame);
  assert.equal(
    inside.some((n) => n.type === "Button"),
    false
  );

  const words = inside.find((n) => n.props?.role === "status");
  assert.deepEqual(
    all(words)
      .filter((n) => n.type === "Text")
      .map((n) => n.props.children),
    ["Loading your contests", "Checking the latest schedule."]
  );

  const shapes = (some) => some.filter((n) => n.type === "Skeleton");
  const unread = inside.filter((n) => n.props?.["aria-hidden"] === "true").flatMap(all);
  assert.equal(shapes(unread).length, shapes(nodes).length, "a gray shape is read out");
  // Three columns, the line of the details, the button: together as high as the card.
  assert.deepEqual(
    shapes(unread).map((n) => [n.props.width, n.props.height]),
    [
      [undefined, "var(--spacing-10)"],
      [undefined, "var(--spacing-10)"],
      [undefined, "var(--spacing-10)"],
      ["30%", "var(--spacing-4)"],
      ["7rem", "var(--spacing-8)"],
    ]
  );
  assert.equal(unread.includes(words), false, "the words are not read out");
});
