import test from "node:test";
import assert from "node:assert/strict";
import { teamRoundUnresolved, teamRoundWaitCopy } from "./team-entry-view.ts";
import { createTeamLobbyController } from "../../../lib/team-lobby.ts";

const state = (status, over = {}) => ({
  board: null,
  status,
  pending: false,
  error: null,
  sampledAt: 0,
  ...over,
});
const board = { team: { name: "Team 1" } };

test("until the server answers, the round type is unknown and no team lobby is named (D-01)", () => {
  // A solo contest looks exactly like this for its first moment, so the screen
  // must not say "Team lobby" or "Loading your team".
  assert.equal(teamRoundUnresolved(state("loading")), true);
  // A failed first answer proves nothing about the round either.
  assert.equal(teamRoundUnresolved(state("error", { error: "Internal Server Error" })), true);
  assert.equal(
    teamRoundUnresolved(state("error", { error: "Cannot reach the exam server." })),
    true
  );
});

test("once the server has proved a team round, the team lobby behaves as before", () => {
  assert.equal(teamRoundUnresolved(state("team", { board })), false);
  assert.equal(teamRoundUnresolved(state("unpublished")), false);
  assert.equal(teamRoundUnresolved(state("denied", { error: "x" })), false);
  // A poll that fails after a board arrived keeps the lobby and its stale board.
  assert.equal(teamRoundUnresolved(state("error", { board, error: "x" })), false);
  // A 200 that could not be read still proves a team round.
  assert.equal(teamRoundUnresolved(state("error", { teamConfirmed: true })), false);
  // Solo and wrong-contest are settled answers, handled elsewhere.
  assert.equal(teamRoundUnresolved(state("solo")), false);
  assert.equal(teamRoundUnresolved(state("wrong-contest")), false);
});

test("the waiting copy is neutral and never repeats raw server text", () => {
  const all = [
    teamRoundWaitCopy(state("loading")),
    teamRoundWaitCopy(state("error", { error: "Internal Server Error" })),
    teamRoundWaitCopy(state("error", { error: "Team service is restarting." })),
    teamRoundWaitCopy(state("error", { error: "Cannot reach the exam server." })),
  ];
  for (const copy of all) {
    const text = `${copy.label} ${copy.detail ?? ""}`;
    assert.doesNotMatch(text, /team|lobby|Internal Server Error|restarting/i, text);
    assert.equal(copy.label, "Opening your contest…");
  }
  assert.equal(all[0].detail, undefined);
  // True for every failure kind: a 500 or 503 is an answer, just not a usable one.
  for (const copy of [all[1], all[2]])
    assert.equal(copy.detail, "Still checking your contest with the exam server. Reconnecting…");
  assert.equal(all[3].detail, "Cannot reach the exam server. Reconnecting…");
});

const flush = () => new Promise((r) => setTimeout(r, 0));
function lobby(request) {
  const box = { state: null };
  const controller = createTeamLobbyController({
    apiBase: "https://api.test",
    contestUid: "c",
    headers: () => ({}),
    hidden: () => false,
    onState: (s) => (box.state = s),
    request,
  });
  return { box, controller };
}

test("the lobby controller marks a team round proven by any 200, even one it cannot read", async () => {
  const { box, controller } = lobby(async () => Response.json({ team: "not a board" }));
  try {
    await flush();
    await flush();
    assert.equal(box.state.status, "error");
    assert.equal(box.state.board, null);
    assert.equal(box.state.teamConfirmed, true);
    assert.equal(teamRoundUnresolved(box.state), false);
  } finally {
    controller.stop();
  }
});

test("a failing first answer does not mark the round as a team round", async () => {
  for (const fail of [
    () => Response.json({ detail: "Internal Server Error" }, { status: 500 }),
    () => Promise.reject(new TypeError("Failed to fetch")),
  ]) {
    const { box, controller } = lobby(async () => fail());
    try {
      await flush();
      await flush();
      assert.equal(box.state.status, "error");
      assert.notEqual(box.state.teamConfirmed, true);
      assert.equal(teamRoundUnresolved(box.state), true);
    } finally {
      controller.stop();
    }
  }
});
