import assert from "node:assert/strict";
import { test } from "node:test";
import { UNAVAILABLE } from "./app-update.ts";
import { installSentence, reasonSentence, updateView } from "./app-update-copy.ts";

const REASONS = [
  "not_configured",
  "unsupported_package",
  "up_to_date",
  "not_published",
  "busy_setup",
  "busy_contest",
  "busy_restoring",
  "busy_other",
  "not_writable",
  "system_too_old",
  "no_space",
  "network",
  "timeout",
  "bad_file",
  "cancelled",
  "refused",
  "install_failed",
];
const status = (over) => ({
  ...UNAVAILABLE,
  current: "6.0.1",
  version: "6.1.0",
  kind: "nsis",
  size_bytes: 24_300_000,
  ...over,
});

function plain(text) {
  assert.match(text, /^[A-Z].*\.$/, text);
  assert.equal(text.match(/[.!?](\s|$)/g).length, 1, `one sentence: ${text}`);
  assert.doesNotMatch(text, /[\u2013\u2014_]|undefined|null|error/i, text);
}

test("every reason is one plain sentence", () => {
  const seen = new Set();
  for (const reason of REASONS) {
    const text = reasonSentence(reason, "6.0.1");
    plain(text);
    seen.add(text);
    plain(reasonSentence(reason, ""));
  }
  assert.equal(seen.size, REASONS.length - 1); // Two kinds of copy share one sentence.
});

test("a reason this page does not know still gets a sentence", () => {
  for (const reason of [null, "something_new", "toString"]) {
    assert.equal(
      reasonSentence(reason, "6.0.1"),
      "The update could not be finished, so you are still on version 6.0.1."
    );
  }
});

test("each system is told what it will ask, in one sentence", () => {
  assert.match(installSentence("nsis"), /Windows asks for permission/);
  assert.match(installSentence("msi"), /closes first.*if you choose No, open AMS Access again/);
  assert.equal(installSentence("app"), "AMS Access closes and opens again.");
  assert.match(installSentence("appimage"), /nothing else is asked/);
  for (const kind of ["nsis", "msi", "app", "appimage", null, "other"])
    plain(installSentence(kind));
});

test("the offer names the version and the size", () => {
  const view = updateView(status({ state: "available" }));
  assert.equal(`${view.title}. ${view.text}`, "Version 6.1.0 is available. About 24 MB.");
  assert.deepEqual(view.actions, ["start", "later"]);
  assert.equal(updateView(status({ state: "available", size_bytes: null })).text, "");
});

test("progress is shown all the time and spoken at quarters", () => {
  const at = (part) =>
    updateView(status({ state: "downloading", downloaded_bytes: 24_300_000 * part }));
  assert.equal(at(0.5).text, "12 of 24 MB");
  assert.equal(at(0.5).progress, 0.5);
  assert.deepEqual(at(0.5).actions, ["cancel"]);
  const spoken = new Set();
  for (let i = 0; i <= 200; i++) spoken.add(at(i / 200).spoken);
  assert.deepEqual(
    [...spoken],
    [
      "Downloading the update",
      "25 percent downloaded",
      "50 percent downloaded",
      "75 percent downloaded",
    ]
  );
  assert.equal(at(3).progress, 1);
  const unknown = updateView(status({ state: "downloading", size_bytes: null }));
  assert.equal(unknown.progress, null);
  assert.equal(unknown.text, "");
});

test("every failure offers the download page and a way to leave it", () => {
  for (const reason of [...REASONS, null, "something_new"]) {
    const view = updateView(status({ state: "failed", reason }));
    assert.ok(view.actions.includes("page"), String(reason));
    assert.equal(view.actions.at(-1), "later");
  }
  const again = (reason) =>
    updateView(status({ state: "failed", reason })).actions.includes("retry");
  for (const reason of ["network", "timeout", "no_space", "refused", "busy_other", null])
    assert.equal(again(reason), true, String(reason));
  for (const reason of ["not_writable", "system_too_old", "bad_file", "unsupported_package"])
    assert.equal(again(reason), false, reason);
});

test("ready, installing and cancelled", () => {
  const ready = updateView(status({ state: "ready" }));
  assert.equal(ready.title, "Ready to install");
  assert.deepEqual(ready.actions, ["install", "later"]);
  assert.deepEqual(updateView(status({ state: "installing" })).actions, []);
  assert.deepEqual(updateView(status({ state: "installing" }), true).actions, ["page"]);
  const cancelled = updateView(status({ state: "idle", reason: "cancelled" }));
  assert.equal(cancelled.text, "Nothing was installed, and you are still on version 6.0.1.");
  assert.deepEqual(cancelled.actions, ["start", "later"]);
});

test("nothing to say while unavailable, idle, checking or up to date", () => {
  for (const state of ["unavailable", "idle", "checking"])
    assert.equal(updateView(status({ state })), null);
  assert.equal(updateView(status({ state: "idle", reason: "up_to_date" })), null);
});
