import assert from "node:assert/strict";
import test from "node:test";
import { expectOneEntryEach, leavingsRecorded } from "./leavings.mjs";

const entry = (kind, episode, state) => ({ kind, detail: "", payload: { episode, state } });
const short = (episode) => entry("focus_loss", episode, "single");

test("one leaving is one episode, whatever it is written as", () => {
  assert.equal(leavingsRecorded([]), 0);
  const entries = [
    short("a"),
    entry("focus_loss", "b", "start"),
    entry("focus_resumed", "b", "end"),
    entry("program_in_front", "c", "start"),
    entry("program_in_front", "c", "end"),
    entry("unknown_window_over_exam", "d", "start"),
    // Nothing about a leaving.
    entry("program_open", "e", "start"),
    { kind: "always_on_top_reasserted", detail: "" },
  ];
  assert.equal(leavingsRecorded(entries), 4);
});

test("a window that lies on top of the exam is no leaving, and is told once", () => {
  const onTop = (state) => ({
    kind: "unknown_window_over_exam",
    detail: "",
    payload: { episode: "w", state, place: "on_top" },
  });
  assert.equal(leavingsRecorded([short("a"), onTop("start")]), 1);
  assert.equal(leavingsRecorded([short("a"), onTop("start"), onTop("end")]), 1);
  assert.throws(() => leavingsRecorded([onTop("start"), onTop("start")]), /begun 2/);
  const front = { episode: "f", state: "start", place: "front" };
  const left = { kind: "unknown_window_over_exam", detail: "", payload: front };
  assert.equal(leavingsRecorded([left, onTop("start")]), 1);
});

test("an entry that was begun twice, never, or without an episode is a failure", () => {
  assert.throws(() => leavingsRecorded([short("a"), short("a")]), /begun 2/);
  assert.throws(() => leavingsRecorded([entry("focus_resumed", "a", "end")]), /begun 0/);
  assert.throws(() => leavingsRecorded([{ kind: "focus_loss", detail: "" }]), /no episode/);
});

test("too few and too many entries are failures, also when the last one comes late", async () => {
  const entries = [short("a"), short("b")];
  const read = async () => entries;
  assert.equal(await expectOneEntryEach(read, { least: 2 }, 0), 2);
  assert.equal(await expectOneEntryEach(read, { least: 1, most: 2 }, 0), 2);
  setTimeout(() => entries.push(short("c")), 5);
  await assert.rejects(expectOneEntryEach(read, { least: 2 }, 50), /left 2 times, recorded 3/);
});
