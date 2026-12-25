import test from "node:test";
import assert from "node:assert/strict";
import {
  DISPLAY_NOTE_ONLY,
  createAllowances,
  permitPrograms,
  readAllowances,
  rememberAllowances,
} from "./contest-allowances.ts";

const store = (map = new Map()) => ({
  getItem: (key) => map.get(key) ?? null,
  setItem: (key, value) => void map.set(key, value),
});

test("what setup knew is known in the exam, for this contest only", () => {
  const disk = store();
  rememberAllowances(disk, "c1", ["external_display"]);
  assert.deepEqual(readAllowances(disk, "c1"), ["external_display"]);
  assert.deepEqual(readAllowances(disk, "c2"), []);
  // Entered again without the permission: it is gone.
  rememberAllowances(disk, "c1", []);
  assert.deepEqual(readAllowances(disk, "c1"), []);
});

test("a permission given during the exam is found, and kept for the next start", async () => {
  const disk = store();
  const grants = [];
  const allowances = createAllowances({ store: disk, contestId: "c1", fetch: async () => grants });
  await allowances.refresh();
  assert.equal(allowances.has("external_display"), false);
  grants.push({ check_kind: "external_display" });
  await allowances.refresh();
  assert.equal(allowances.has("external_display"), true);
  assert.deepEqual(readAllowances(disk, "c1"), ["external_display"]);
  // It ran out: the candidate was let in with it, and keeps it.
  grants.length = 0;
  await allowances.refresh();
  assert.equal(allowances.has("external_display"), true);
});

test("an unreadable disk, a refused request and a slow one allow nothing and stop nothing", async () => {
  const broken = {
    getItem: () => "{",
    setItem: () => {
      throw new Error("full");
    },
  };
  rememberAllowances(broken, "c1", ["camera"]);
  for (const fetch of [() => Promise.reject(new Error("offline")), () => new Promise(() => {})]) {
    const allowances = createAllowances({ store: broken, contestId: "c1", fetch });
    await allowances.refresh(20);
    assert.equal(allowances.has("external_display"), false);
  }
});

const waiver = (expires_at_ms, check_kind = "restricted_apps") => ({ check_kind, expires_at_ms });
function exam(disk, grants, more = {}) {
  const h = { now: 0, asked: 0, disk, grants };
  h.allowances = createAllowances({
    store: disk,
    contestId: "c1",
    fetch: async () => (h.asked++, h.grants),
    now: () => h.now,
    serverNow: () => h.now,
    random: () => 0.5,
    ...more,
  });
  /** A look every five seconds with these programs on the overlay. */
  h.looks = async (seconds, found) => {
    for (const until = h.now + seconds * 1000; h.now < until; h.now += 5_000) {
      h.still = h.allowances.stopped(found);
      await new Promise(setImmediate);
    }
  };
  return h;
}

test("a waiver from setup permits the programs that were there, and no other", async () => {
  const disk = store();
  const live = waiver(5_000_000);
  permitPrograms(disk, "c1", ["OBS", "Foo Helper"]);
  rememberAllowances(disk, "c1", ["restricted_apps"], [live]);
  const h = exam(disk, [live]);
  assert.equal(h.allowances.permits("obs"), true);
  assert.equal(h.allowances.permits("teamviewer"), false);
  // The same waiver, asked for again and again, does not cover the new one.
  await h.looks(600, ["obs", "teamviewer"]);
  assert.ok(h.asked > 5);
  assert.equal(h.allowances.permits("teamviewer"), false);
  // Staff give another one: that is for what is on the overlay now.
  h.grants = [live, waiver(6_000_000)];
  await h.looks(75, ["obs", "teamviewer"]);
  assert.equal(h.allowances.permits("teamviewer"), true);
  assert.equal(h.allowances.permits("anydesk"), false);
  // Closed and opened again, and after the page loads again.
  const again = exam(disk, h.grants);
  for (const name of ["obs", "foo helper", "TeamViewer"])
    assert.equal(again.allowances.permits(name), true);
  await again.looks(300, ["anydesk"]);
  assert.equal(again.allowances.permits("anydesk"), false);
  // Another contest knows none of it.
  assert.equal(createAllowances({ store: disk, contestId: "c2" }).permits("obs"), false);
});

test("setup keeps what was permitted while the waiver lasts, and drops it with the waiver", () => {
  const disk = store();
  permitPrograms(disk, "c1", ["obs"]);
  rememberAllowances(disk, "c1", ["remote_server"], [waiver(1, "remote_server")]);
  permitPrograms(disk, "c1", ["zoom"]);
  rememberAllowances(disk, "c1", ["remote_server"], [waiver(1, "remote_server")]);
  const names = () => {
    const { permits } = createAllowances({ store: disk, contestId: "c1" });
    return ["obs", "zoom"].map(permits);
  };
  assert.deepEqual(names(), [true, true]);
  rememberAllowances(disk, "c1", ["external_display"], [waiver(2, "external_display")]);
  assert.deepEqual(names(), [false, false]);
});

test("a waiver found while nothing is stopped waits for the program it is for", async () => {
  const h = exam(store(), [waiver(1)]);
  await h.allowances.refresh();
  await h.looks(60, ["obs"]);
  assert.equal(h.allowances.permits("obs"), true);
  await h.looks(300, ["zoom"]);
  assert.equal(h.allowances.permits("zoom"), false);
});

test("the server is asked about once a minute, only while something is stopped", async () => {
  const h = exam(store(), []);
  await h.looks(3600, []);
  assert.equal(h.asked, 0);
  await h.looks(3600, ["obs"]);
  assert.ok(h.asked >= 50 && h.asked <= 72, String(h.asked));
  // One that comes and goes asks no more often, and hardly less.
  const blinking = exam(store(), [], { random: Math.random });
  for (let i = 0; i < 180; i++) {
    await blinking.looks(10, ["obs"]);
    await blinking.looks(10, []);
  }
  assert.ok(blinking.asked >= 20 && blinking.asked <= 76, String(blinking.asked));
});

test("a program that shows up for a single look each time is still asked about", async () => {
  const h = exam(store(), [], { random: Math.random });
  for (let i = 0; i < 360; i++) {
    await h.looks(5, ["obs"]);
    await h.looks(5, []);
  }
  assert.ok(h.asked >= 15 && h.asked <= 76, String(h.asked));
});

test("5,000 candidates that are stopped at the same moment do not ask at the same moment", async () => {
  const perSecond = new Map();
  for (let i = 0; i < 5000; i++) {
    let now = 0;
    const { stopped } = createAllowances({
      store: store(),
      contestId: "c1",
      fetch: async () => {
        const second = Math.floor(now / 1000);
        perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
        return [];
      },
      now: () => now,
    });
    // Everybody's scan runs at its own moment.
    for (now = Math.random() * 5000; now < 300_000; now += 5_000) stopped(["obs"]);
  }
  const most = Math.max(...perSecond.values());
  assert.ok(most < 250, `${most} in one second`);
  assert.ok(perSecond.size > 290);
});

/** Setup: the program step with these open (`null`: nothing to permit), then the gate. */
function enter(disk, names, grants) {
  if (names) permitPrograms(disk, "c1", names);
  rememberAllowances(
    disk,
    "c1",
    grants.map((grant) => grant.check_kind),
    grants
  );
}

test("a waiver that setup had no program for is for the first one the exam stops", async () => {
  for (const kind of ["remote_server", "restricted_apps"]) {
    const live = waiver(5_000_000, kind);
    const disk = store();
    enter(disk, null, [live]);
    let h = exam(disk, [live]);
    // At once: nobody is stopped until the server is asked.
    assert.deepEqual(h.allowances.stopped(["Screen Sharing", "Remote Login"]), []);
    assert.equal(h.asked, 0);
    assert.equal(h.allowances.permits("screen sharing"), true);
    // That was the one waiver. It covers nothing that comes later.
    await h.looks(600, ["Screen Sharing", "TeamViewer"]);
    assert.deepEqual(h.still, ["TeamViewer"]);
    // Nor after the app starts again, nor after another setup with nothing open.
    h = exam(disk, [live]);
    await h.looks(600, ["Screen Sharing", "TeamViewer"]);
    assert.deepEqual(h.still, ["TeamViewer"]);
    enter(disk, null, [live]);
    h = exam(disk, [live]);
    await h.looks(600, ["Screen Sharing", "TeamViewer"]);
    assert.deepEqual(h.still, ["TeamViewer"]);
  }
});

test("a waiver that waits is kept over a new start, and ends when staff said", () => {
  const disk = store();
  enter(disk, null, [waiver(100_000)]);
  assert.deepEqual(exam(disk, []).allowances.stopped([]), []);
  const late = exam(disk, []);
  late.now = 100_000;
  assert.deepEqual(late.allowances.stopped(["obs"]), ["obs"]);
  assert.deepEqual(exam(disk, []).allowances.stopped(["obs"]), []);
});

test("two waivers of different kinds are two, two of one kind are one", async () => {
  const [apps, remote] = [waiver(5_000_000), waiver(5_000_000, "remote_server")];
  // One for what the program step found, the other for what only the exam sees.
  let disk = store();
  enter(disk, ["anydesk"], [remote, apps]);
  let h = exam(disk, [remote, apps]);
  assert.deepEqual(h.allowances.stopped(["AnyDesk", "Screen Sharing"]), []);
  assert.deepEqual(h.allowances.stopped(["AnyDesk", "Screen Sharing", "obs"]), ["obs"]);
  await h.looks(600, ["obs"]);
  assert.deepEqual(h.still, ["obs"]);
  // Both came during the exam.
  h = exam(store(), [remote, apps]);
  await h.looks(75, ["obs"]);
  assert.deepEqual(h.still, []);
  await h.looks(75, ["zoom"]);
  assert.deepEqual(h.still, []);
  await h.looks(600, ["anydesk"]);
  assert.deepEqual(h.still, ["anydesk"]);
  // For the whole contest and for this person: the same thing, permitted once.
  disk = store();
  enter(disk, null, [apps, waiver(6_000_000)]);
  h = exam(disk, [apps, waiver(6_000_000)]);
  assert.deepEqual(h.allowances.stopped(["obs"]), []);
  await h.looks(600, ["zoom"]);
  assert.deepEqual(h.still, ["zoom"]);
});

test("setup done twice, and its two steps in any order, use a waiver once", () => {
  const [apps, remote] = [waiver(5_000_000), waiver(5_000_000, "remote_server")];
  const left = (disk, grants) => exam(disk, grants).allowances.stopped(["AnyDesk", "zoom"]);
  // Blocked at the gate for the remote service, waived, and through the gate again.
  let disk = store();
  enter(disk, ["anydesk"], [apps]);
  enter(disk, null, [apps, remote]);
  assert.deepEqual(left(disk, [apps, remote]), [], "the second waiver is for zoom");
  assert.deepEqual(exam(disk, [apps, remote]).allowances.stopped(["obs"]), ["obs"]);
  // The same program found again uses nothing more.
  disk = store();
  enter(disk, ["anydesk"], [apps]);
  enter(disk, ["anydesk"], [apps, remote]);
  assert.deepEqual(left(disk, [apps, remote]), []);
  // The gate first, then back to the program step, and no gate after it.
  disk = store();
  rememberAllowances(disk, "c1", ["restricted_apps"], [apps]);
  permitPrograms(disk, "c1", ["anydesk"]);
  assert.deepEqual(left(disk, [apps]), ["zoom"]);
  assert.deepEqual(left(disk, [apps]), ["zoom"]);
});

test("what an earlier version kept", () => {
  const disk = store();
  const kept = (value) =>
    disk.setItem("ams_contest_allowances", JSON.stringify({ contestId: "c1", ...value }));
  const live = waiver(5_000_000);
  const id = "restricted_apps 5000000";
  // It took the waiver for used although it was for nothing.
  kept({ checks: ["restricted_apps"], programs: [], grants: [id] });
  enter(disk, null, [live]);
  assert.deepEqual(exam(disk, []).allowances.stopped(["obs"]), []);
  // With names it was used.
  kept({ checks: ["restricted_apps"], programs: ["obs"], grants: [id] });
  enter(disk, null, [live]);
  assert.deepEqual(exam(disk, []).allowances.stopped(["obs", "zoom"]), ["zoom"]);
  // Before there were names at all.
  kept({ checks: ["restricted_apps"] });
  assert.deepEqual(exam(disk, []).allowances.stopped(["obs"]), ["obs"]);
});

test("an entry without an answer from the server keeps what an earlier setup was told", async () => {
  const disk = store();
  const waiver = { check_kind: "restricted_apps", expires_at_ms: 9_000 };
  rememberAllowances(disk, "c1", ["restricted_apps", "camera"], [waiver]);
  permitPrograms(disk, "c1", ["Notes"]);
  rememberAllowances(disk, "c1", ["restricted_apps", "camera"], [waiver]);

  rememberAllowances(disk, "c1", [DISPLAY_NOTE_ONLY], null);
  assert.deepEqual(readAllowances(disk, "c1"), ["restricted_apps", "camera", DISPLAY_NOTE_ONLY]);
  const allowances = createAllowances({ store: disk, contestId: "c1", fetch: async () => null });
  assert.equal(allowances.permits("notes"), true);
  await allowances.refresh();
  assert.equal(allowances.has("camera"), true);
  assert.equal(allowances.has("external_display"), false, "nothing is permitted by it");

  rememberAllowances(disk, "c2", [], null);
  assert.deepEqual(readAllowances(disk, "c2"), [], "nor for another contest");
});
