import assert from "node:assert/strict";
import test from "node:test";
import { chooseTargets, parseResolvers, parseRunnerPeers } from "./network-targets.mjs";

test("never tests with a server this Mac uses for DNS", () => {
  const targets = Object.values(chooseTargets(["1.1.1.1", "8.8.8.8"])).map(({ ip }) => ip);
  assert.equal(new Set(targets).size, 4);
  assert.ok(!targets.includes("1.1.1.1") && !targets.includes("8.8.8.8"));
  const { allowed, blocked } = chooseTargets(["1.1.1.1", "8.8.8.8"]);
  assert.ok(![allowed, blocked].some(({ name }) => /quad9/.test(name)), "Quad9 hangs up");
  const three = ["1.1.1.1", "8.8.8.8", "9.9.9.9"];
  assert.throws(() => chooseTargets(three), /too few/);
});

test("reads the IPv4 name servers once each", () => {
  const text = [
    "resolver #1",
    "  nameserver[0] : 192.168.64.1",
    "  nameserver[1] : fe80::1%en0",
    "resolver #2",
    "  nameserver[0] : 192.168.64.1",
    "  nameserver[1] : 10.0.0.2",
  ].join("\n");
  assert.deepEqual(parseResolvers(text), ["192.168.64.1", "10.0.0.2"]);
});

test("keeps only the runner's own remote connections", () => {
  const text = [
    "p100",
    "cRunner.Listener",
    "n192.168.64.2:50100->140.82.112.21:443",
    "n127.0.0.1:50101->127.0.0.1:443",
    "p200",
    "cSafari",
    "n192.168.64.2:50102->93.184.215.14:443",
    "p300",
    "chosted-compute-a",
    "n192.168.64.2:50103->20.1.2.3:443",
    "n[fe80::1]:50104->[fe80::2]:443",
  ].join("\n");
  assert.deepEqual(parseRunnerPeers(text), ["140.82.112.21", "20.1.2.3"]);
});
