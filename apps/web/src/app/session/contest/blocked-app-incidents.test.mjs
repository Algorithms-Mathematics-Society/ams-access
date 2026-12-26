// V-16: programs seen before the room knows its session are recorded once that
// session exists, under it, and never under another. Staff are asked to look only
// when a program is still there after the candidate was asked to close it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  ASK_STAFF_AFTER_MS,
  createBlockedAppIncidents,
  keepSameList,
} from "./blocked-app-incidents.ts";
import { createStaffEvents } from "../../../lib/staff-events.ts";

function room({ fail = 0 } = {}) {
  const h = { now: 1_000_000, posts: [], rows: [], session: "session-A", permitted: [] };
  let failures = fail;
  const staff = createStaffEvents({
    record: ({ kind, severity, sentence }) => h.rows.push([kind, severity, sentence]),
    now: () => ({ ms: h.now, clock: "server" }),
    ready: () => h.session !== null,
    checks: {},
  });
  const sync = createBlockedAppIncidents(staff, () => h.now);
  h.post = async (session, category, message) => {
    if (failures-- > 0) throw Error("offline");
    h.posts.push([session, category, message]);
    return true;
  };
  /** One scan every five seconds, as the room does. */
  h.scan = async (found, times = 1) => {
    for (let i = 0; i < times; i++) {
      await sync(
        h.session,
        { found, clean: !h.blind && found.length === 0, recorded: h.recorded },
        (name) => `The ${name}`,
        (name) => h.permitted.includes(name),
        (...args) => h.post(...args)
      );
      h.now += 5_000;
    }
  };
  return h;
}
const START = ["blocked_app_started", "warning", "The obs"];
const END = ["blocked_app_resolved", "info", "The obs"];

test("the first scan that sees it records it; open for an hour is one start and one end", async () => {
  const h = room();
  await h.scan(["obs"]);
  assert.deepEqual(h.rows, [START], "at once: the app can be killed at any time");
  await h.scan(["obs"], 720);
  await h.scan([], 14);
  assert.deepEqual(h.rows, [START, END]);
});

test("a helper that comes and goes is one program, not a row for each time", async () => {
  const h = room();
  for (let i = 0; i < 60; i++) {
    await h.scan(["obs"], 2);
    await h.scan([], 3);
  }
  assert.deepEqual(h.rows, [START]);
  assert.deepEqual(h.posts, [], "never there for long, so nobody is called");
});

test("staff are asked once, only when it is still there, and never when it is gone", async () => {
  const h = room();
  const looks = ASK_STAFF_AFTER_MS / 5_000;
  await h.scan(["obs"], looks);
  assert.deepEqual(h.posts, []);
  await h.scan(["obs"], 100);
  await h.scan([], 20);
  // Only the name: the server leaves out some programs by it.
  assert.deepEqual(h.posts, [["session-A", "blocked_app_started", "obs"]]);
  const closed = room();
  await closed.scan(["obs"], looks - 1);
  await closed.scan([], 20);
  assert.deepEqual(closed.posts, []);
});

test("a request that did not arrive goes again with the next scan", async () => {
  const h = room({ fail: 2 });
  await h.scan(["obs"], 8);
  assert.deepEqual(h.posts, []);
  await h.scan(["obs"], 3);
  assert.equal(h.posts.length, 1);
});

test("seen before there was a session: recorded with the first one, also when gone by then", async () => {
  const h = room();
  h.session = null;
  await h.scan(["obs"], 10);
  await h.scan([]);
  assert.deepEqual([h.rows, h.posts], [[], []]);
  h.session = "session-A";
  await h.scan([], 14);
  assert.deepEqual(h.rows, [START, END]);
  assert.deepEqual(h.posts, []);
});

test("another session starts from nothing", async () => {
  const h = room();
  await h.scan(["obs"], 6);
  h.session = "session-B";
  await h.scan(["obs"], 6);
  assert.deepEqual(h.posts, [], "the time under the other session does not count");
  await h.scan(["obs"]);
  assert.deepEqual(h.posts, [["session-B", "blocked_app_started", "obs"]]);
});

test("what staff permitted is a note, and nobody is called", async () => {
  const h = room();
  h.permitted = ["obs"];
  await h.scan(["obs"], 100);
  assert.deepEqual(h.rows, [["blocked_app_started", "info", "The obs"]]);
  assert.deepEqual(h.posts, []);
  // One that is started later has no permission.
  await h.scan(["obs", "teamviewer"], 100);
  assert.deepEqual(h.rows.slice(1), [["blocked_app_started", "warning", "The teamviewer"]]);
  assert.deepEqual(h.posts, [["session-A", "blocked_app_started", "teamviewer"]]);
});

test("only a program the desktop side told staff about is left to it, one by one", async () => {
  const h = room();
  h.recorded = ["obs"];
  await h.scan(["obs", "zoom"], 100);
  assert.deepEqual(h.rows, [["blocked_app_started", "warning", "The zoom"]]);
  assert.equal(h.posts.length, 2, "the request to look is the page's for both");
  // The desktop side cannot say it any more: the page does, at the next scan.
  h.recorded = null;
  await h.scan(["obs", "zoom"]);
  assert.deepEqual(h.rows.at(-1), START);
  // What the page began it also ends, whoever sees it now.
  h.recorded = ["obs", "zoom"];
  await h.scan(["obs", "zoom"], 20);
  assert.equal(h.rows.length, 2);
  await h.scan([], 20);
  assert.deepEqual(h.rows.slice(2).sort(), [END, ["blocked_app_resolved", "info", "The zoom"]]);
});

test("a scan that failed ends nothing, and its time asks nobody", async () => {
  const h = room();
  await h.scan(["obs"], 2);
  h.blind = true;
  await h.scan([], 60);
  assert.deepEqual([h.rows, h.posts], [[START], []], "nobody knows whether it is gone");
  h.blind = false;
  await h.scan([], 1);
  assert.deepEqual(h.rows, [START, END]);
});

test("one request at a time", async () => {
  const h = room();
  await h.scan(["obs"], 6);
  const releases = [];
  h.post = (...args) => (h.posts.push(args), new Promise((done) => releases.push(done)));
  const [first, second] = [h.scan(["obs"]), h.scan(["obs"])];
  releases.forEach((release) => release(true));
  await Promise.all([first, second]);
  await h.scan(["obs"]);
  assert.equal(h.posts.length, 1);
});

test("the room never posts to a session it does not have", () => {
  const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(client, /sessionId \?\? "unregistered"\}\/incidents/);
  assert.match(client, /void blockedAppIncidentsRef\.current\?\.\(\s*sessionId,/);
});

test("a scan that finds the same programs keeps the same list, so that the room is not drawn again", () => {
  const none = [];
  assert.equal(keepSameList([])(none), none);
  const two = ["OBS Studio", "Zoom"];
  assert.equal(keepSameList(["OBS Studio", "Zoom"])(two), two);
  for (const next of [[], ["Zoom"], ["Zoom", "OBS Studio"], ["OBS Studio", "Zoom", "Discord"]])
    assert.equal(keepSameList(next)(two), next);
  const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  assert.match(client, /putBlockedApps\(keepSameList\(next\)\)/);
  assert.match(client, /diagnostics: \{ \.\.\.supportTelemetry, timestamp: new Date\(\)/);
});
