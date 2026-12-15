// V-16: a blocked-app incident seen before the room knows its session is
// delivered once that session exists, under it, and never under another.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createBlockedAppIncidents } from "./blocked-app-incidents.ts";

function server({ fail = 0 } = {}) {
  const posts = [];
  let failures = fail;
  return {
    posts,
    post: async (session, category, message) => {
      if (failures > 0) {
        failures--;
        return false;
      }
      posts.push([session, category, message]);
      return true;
    },
  };
}

test("a scan before the session exists posts nothing, then delivers once under the session", async () => {
  const sync = createBlockedAppIncidents();
  const s = server();
  await sync(null, "discord", "Discord", s.post);
  await sync(null, "discord", "Discord", s.post);
  assert.deepEqual(s.posts, [], "never /sessions/unregistered/incidents");
  await sync("session-A", "discord", "Discord", s.post);
  await sync("session-A", "discord", "Discord", s.post); // repeated identical scans
  assert.deepEqual(s.posts, [["session-A", "blocked_app_started", "Discord"]]);
  await sync("session-A", "", "", s.post);
  assert.deepEqual(s.posts.at(-1), ["session-A", "blocked_app_resolved", "discord"]);
  assert.equal(s.posts.length, 2);
});

test("an application closed again before the session exists is still delivered, as started then resolved", async () => {
  const sync = createBlockedAppIncidents();
  const s = server();
  await sync(null, "obs", "OBS", s.post);
  await sync(null, "", "", s.post);
  await sync("session-A", "", "", s.post);
  assert.deepEqual(s.posts, [
    ["session-A", "blocked_app_started", "OBS"],
    ["session-A", "blocked_app_resolved", "obs"],
  ]);
});

test("a failed delivery is not marked reported and goes again with the next scan", async () => {
  const sync = createBlockedAppIncidents();
  const s = server({ fail: 1 });
  await sync("session-A", "discord", "Discord", s.post);
  assert.deepEqual(s.posts, []);
  await sync("session-A", "discord", "Discord", s.post);
  assert.deepEqual(s.posts, [["session-A", "blocked_app_started", "Discord"]]);
  // A rejected request (network error) counts as not delivered too.
  const flaky = createBlockedAppIncidents();
  const sent = [];
  let first = true;
  const post = async (...args) => {
    if (first) {
      first = false;
      throw Error("offline");
    }
    sent.push(args);
    return true;
  };
  await flaky("session-A", "zoom", "Zoom", post);
  await flaky("session-A", "zoom", "Zoom", post);
  assert.deepEqual(sent, [["session-A", "blocked_app_started", "Zoom"]]);
});

test("a replaced session starts clean: nothing of the old session is sent under the new one", async () => {
  const sync = createBlockedAppIncidents();
  const s = server();
  await sync("session-A", "discord", "Discord", s.post);
  await sync("session-B", "", "", s.post);
  assert.deepEqual(s.posts, [["session-A", "blocked_app_started", "Discord"]]);
  // Seen held before A, never delivered to A, then the session is replaced:
  // B's own deliveries work, and A's held incident is not one of them.
  const held = createBlockedAppIncidents();
  const posted = [];
  const onlyB = async (session, ...rest) =>
    session === "session-B" && (posted.push([session, ...rest]), true);
  await held(null, "obs", "OBS", onlyB);
  await held("session-A", "", "", onlyB); // delivery to A fails
  await held("session-B", "", "", onlyB);
  assert.deepEqual(posted, []);
});

test("Finish before the session exists: what was held is never sent", async () => {
  const sync = createBlockedAppIncidents();
  const s = server();
  await sync(null, "discord", "Discord", s.post);
  // Finish: the scan stops (sitting-over guard), so sync is not called again.
  assert.deepEqual(s.posts, []);
  const client = readFileSync(new URL("./client.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(
    client,
    /sessions\/\$\{sessionId \?\? "unregistered"\}\/incidents`,\s*\{\s*category: "blocked_app/
  );
  assert.match(client, /void blockedAppIncidentsRef\.current\?\.\(\s*sessionId,/);
});

// Fails fast rather than hanging if single flight is lost (every pending
// post is released, and the test has a short timeout).
test(
  "one delivery at a time: a scan during an in-flight post does not post again",
  { timeout: 2000 },
  async () => {
    const sync = createBlockedAppIncidents();
    const posts = [];
    const releases = [];
    const post = (...args) => (posts.push(args), new Promise((done) => releases.push(done)));
    const first = sync("session-A", "discord", "Discord", post);
    const second = sync("session-A", "discord", "Discord", post);
    for (const release of releases.splice(0)) release(true);
    await Promise.all([first, second]);
    await sync("session-A", "discord", "Discord", post);
    for (const release of releases.splice(0)) release(true);
    assert.equal(posts.length, 1);
  }
);
