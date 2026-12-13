import { strict as assert } from "node:assert";
import { judgeWorkspaceAllowed } from "./team-workspace-entry.ts";

const state = (status, over = {}) => ({ status, sampledAt: 0, ...over });

// The round it is for.
assert.equal(judgeWorkspaceAllowed(state("solo"), true), true);

// An ordinary contest probes as solo too, so the server's flag is what tells
// them apart. Without it every contest would grow a Judge button whose
// endpoint answers 404.
assert.equal(judgeWorkspaceAllowed(state("solo"), false), false);

// A team round must never show it: the two panels would sit side by side.
assert.equal(judgeWorkspaceAllowed(state("team"), true), false);
assert.equal(judgeWorkspaceAllowed(state("team"), false), false);

// Before the probe settles, nothing is offered. "loading" is also what a
// team round looks like for its first second.
assert.equal(judgeWorkspaceAllowed(state("loading"), true), false);
assert.equal(judgeWorkspaceAllowed(state("error"), true), false);
assert.equal(judgeWorkspaceAllowed(state("wrong-contest"), true), false);

console.log("judge-workspace-entry ok");
