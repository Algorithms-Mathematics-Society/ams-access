import assert from "node:assert/strict";
import { test } from "node:test";
import { createAppUpdater, readStatus } from "./app-update.ts";
import { cancelWaitingUpdate } from "./setup-open.ts";

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
};
const NEVER = () => new Promise(() => {});
const status = (state, over = {}) => ({
  state,
  reason: null,
  current: "6.0.1",
  version: "6.1.0",
  kind: "appimage",
  size_bytes: 24_000_000,
  downloaded_bytes: null,
  ...over,
});

/** A stand-in for the native side: `answers` holds a value or a function per command. */
function setup(answers = {}) {
  const calls = [];
  let emit = () => {};
  let listens = 0;
  const all = {
    update_status: () => status("idle", { version: null, size_bytes: null }),
    update_check: () => status("available"),
    update_download: () => status("downloading", { downloaded_bytes: 0 }),
    update_cancel: () => status("idle", { version: null }),
    update_install: NEVER,
    ...answers,
  };
  const updater = createAppUpdater({
    invoke: async (command, args) => {
      calls.push(command);
      assert.equal(args, undefined, "no command takes an argument");
      const answer = all[command];
      return typeof answer === "function" ? answer() : answer;
    },
    listen: async (event, handler) => {
      assert.equal(event, "update-status");
      listens++;
      emit = handler;
    },
  });
  return {
    updater,
    calls,
    all,
    emit: (...args) => emit(status(...args)),
    listens: () => listens,
    state: () => updater.status()?.state,
  };
}
async function offered(answers) {
  const h = setup(answers);
  h.stop = h.updater.subscribe(() => {});
  await h.updater.refresh();
  await h.updater.check();
  assert.equal(h.state(), "available");
  return h;
}

test("offer, download, ready and install, each with one command", async () => {
  const h = await offered();
  assert.equal(h.updater.asked(), false);
  await h.updater.start();
  assert.equal(h.updater.asked(), true);
  assert.equal(h.state(), "downloading");
  h.emit("downloading", { downloaded_bytes: 6_000_000 });
  assert.equal(h.updater.status().downloaded_bytes, 6_000_000);
  h.emit("ready");
  assert.equal(h.state(), "ready");
  void h.updater.install();
  assert.equal(h.state(), "installing");
  await flush();
  assert.deepEqual(h.calls, ["update_status", "update_check", "update_download", "update_install"]);
  h.stop();
});

test("a double click on Update now or Install now starts it once", async () => {
  const h = await offered();
  await Promise.all([h.updater.start(), h.updater.start()]);
  h.emit("ready");
  void h.updater.install();
  void h.updater.install();
  await flush();
  assert.equal(h.calls.filter((c) => c === "update_download").length, 1);
  assert.equal(h.calls.filter((c) => c === "update_install").length, 1);
  h.stop();
});

test("an app without the commands counts as unavailable and hears no event", async () => {
  for (const answer of [
    () => Promise.reject(new Error("Command update_status not found")),
    () => undefined,
    () => ({ state: "something else" }),
  ]) {
    const h = setup({ update_status: answer });
    await h.updater.refresh();
    assert.equal(h.state(), "unavailable");
    assert.equal(h.listens(), 0);
  }
});

test("every reason for being unavailable is passed on", async () => {
  for (const reason of ["not_configured", "unsupported_package"]) {
    const h = setup({ update_status: status("unavailable", { reason }) });
    await h.updater.refresh();
    assert.equal(h.state(), "unavailable");
    assert.equal(h.updater.status().reason, reason);
  }
});

test("a status that never answers counts as unavailable after three seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = setup({ update_status: NEVER });
  void h.updater.refresh();
  await flush();
  assert.equal(h.updater.status(), null);
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(h.state(), "unavailable");
});

test("a check or a download that never answers ends as a failure, with nothing left waiting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const slow = setup({ update_check: NEVER });
  await slow.updater.refresh();
  void slow.updater.check();
  await flush();
  t.mock.timers.tick(45_000);
  await flush();
  assert.equal(slow.state(), "failed");
  assert.equal(slow.updater.status().reason, "timeout");

  const h = await offered({ update_download: NEVER });
  void h.updater.start();
  await flush();
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(h.state(), "failed");
  assert.equal(h.updater.status().reason, "timeout");
  assert.equal(h.calls.at(-1), "update_cancel");
  h.stop();
});

test("a download whose command is slow but whose events arrive goes on", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const h = await offered({ update_download: NEVER });
  void h.updater.start();
  await flush();
  h.emit("downloading", { downloaded_bytes: 5 });
  t.mock.timers.tick(15_000);
  await flush();
  assert.equal(h.state(), "downloading");
  h.stop();
});

test("Cancel works at once, even when its command never answers", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const h = await offered({ update_cancel: NEVER });
  await h.updater.start();
  h.updater.cancel();
  assert.equal(h.state(), "idle");
  assert.equal(h.updater.status().reason, "cancelled");
  assert.equal(h.updater.status().version, "6.1.0");
  // One that was on its way when Cancel was pressed.
  h.emit("downloading", { downloaded_bytes: 9 });
  h.emit("ready");
  assert.equal(h.state(), "idle");
  h.stop();
});

test("Cancel during the check of a second try sends no download", async () => {
  const h = await offered();
  await h.updater.start();
  h.updater.cancel();
  let answer;
  h.all.update_check = () => new Promise((resolve) => (answer = resolve));
  void h.updater.start();
  await flush();
  assert.equal(h.state(), "downloading");
  h.updater.cancel();
  answer(status("available"));
  await flush();
  assert.equal(h.state(), "idle");
  assert.equal(h.calls.filter((c) => c === "update_download").length, 1);
  h.stop();
});

test("after Cancel the same update can be started again, checked first", async () => {
  const h = await offered();
  await h.updater.start();
  h.updater.cancel();
  await h.updater.start();
  assert.deepEqual(h.calls.slice(-3), ["update_cancel", "update_check", "update_download"]);
  assert.equal(h.state(), "downloading");
  h.stop();
});

test("a ready update can be cancelled, one being installed cannot", async () => {
  const h = await offered();
  await h.updater.start();
  h.emit("ready");
  void h.updater.install();
  h.updater.cancel();
  assert.equal(h.state(), "installing");
  assert.ok(!h.calls.includes("update_cancel"));
  h.stop();
});

test("setup opening during a download drops it, and no later step runs", async () => {
  const h = await offered();
  await h.updater.start();
  cancelWaitingUpdate(undefined);
  assert.equal(h.updater.status(), null);
  h.emit("ready");
  assert.equal(h.updater.status(), null);

  // The same while "Update now" is still checking.
  let answer;
  const second = setup({ update_check: () => new Promise((resolve) => (answer = resolve)) });
  await second.updater.refresh();
  void second.updater.start();
  await flush();
  cancelWaitingUpdate(undefined);
  answer(status("available"));
  await flush();
  assert.ok(!second.calls.includes("update_download"));
  assert.equal(second.updater.status(), null);
  h.stop();
});

for (const reason of ["network", "timeout", "bad_file", "no_space", "busy_contest"])
  test(`a download that fails with ${reason} says so and can be tried again`, async () => {
    const h = await offered();
    await h.updater.start();
    h.emit("failed", { reason, version: null, size_bytes: null });
    assert.equal(h.state(), "failed");
    assert.equal(h.updater.status().reason, reason);
    assert.equal(h.updater.status().version, "6.1.0");
    await h.updater.start();
    assert.equal(h.state(), "downloading");
    h.stop();
  });

test("an install that is refused, fails or throws comes back with a reason", async () => {
  for (const [answer, reason] of [
    [status("failed", { reason: "refused" }), "refused"],
    [status("failed", { reason: "busy_setup" }), "busy_setup"],
    [() => Promise.reject(new Error("no")), "install_failed"],
    [undefined, "install_failed"],
  ]) {
    const h = await offered({ update_install: answer });
    await h.updater.start();
    h.emit("ready");
    await h.updater.install();
    assert.equal(h.state(), "failed");
    assert.equal(h.updater.status().reason, reason);
    h.stop();
  }
});

test("a missed event is made up by asking, only while someone is looking", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const h = await offered();
  await h.updater.start();
  h.all.update_status = status("ready");
  t.mock.timers.tick(3_000);
  await flush();
  assert.equal(h.state(), "ready");
  h.stop();
  const asked = h.calls.length;
  t.mock.timers.tick(30_000);
  await flush();
  assert.equal(h.calls.length, asked);
});

test("an answer older than the last event does not undo it", async () => {
  const h = await offered();
  await h.updater.start();
  let answer;
  h.all.update_status = () => new Promise((resolve) => (answer = resolve));
  const asked = h.updater.refresh();
  await flush();
  h.emit("ready");
  answer(status("downloading", { downloaded_bytes: 1 }));
  await asked;
  assert.equal(h.state(), "ready");
  h.stop();
});

test("a page that opens during a download follows it", async () => {
  const h = setup({ update_status: status("downloading", { downloaded_bytes: 7 }) });
  await h.updater.refresh();
  assert.equal(h.state(), "downloading");
  h.emit("ready");
  assert.equal(h.state(), "ready");
});

test("only a real status is read", () => {
  for (const raw of [null, undefined, "ready", 3, {}, { state: "toString" }])
    assert.equal(readStatus(raw), null);
  assert.deepEqual(readStatus({ state: "ready", size_bytes: -1, version: 6 }), {
    state: "ready",
    reason: null,
    current: "",
    version: null,
    kind: null,
    size_bytes: null,
    downloaded_bytes: null,
  });
});
