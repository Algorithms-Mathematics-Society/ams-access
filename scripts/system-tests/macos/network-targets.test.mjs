import assert from "node:assert/strict";
import test from "node:test";
import {
  chooseTargets,
  parseResolvers,
  parseRunnerPeers,
  probeServers,
} from "./network-targets.mjs";

const reach = (closed = () => false) => ({
  tcpAnswers: async (ip, port) => !closed(ip, port),
  dnsAnswers: async (ip) => !closed(ip, "dns"),
});

test("never tests with a server this Mac uses for DNS", async () => {
  const servers = await probeServers(["1.1.1.1", "8.8.8.8"], reach());
  const targets = chooseTargets(servers);
  const ips = Object.values(targets).map(({ ip }) => ip);
  assert.equal(new Set(ips).size, 4);
  assert.ok(!ips.includes("1.1.1.1") && !ips.includes("8.8.8.8"));
  const { allowed, blocked } = targets;
  assert.ok(![allowed, blocked].some(({ name }) => /quad9/.test(name)), "Quad9 hangs up");
});

test("blocks a server with another name than the allowed one", async () => {
  // The app allows every address of a name, so 8.8.4.4 would still answer.
  const { allowed, blocked } = chooseTargets(await probeServers(["1.1.1.1", "1.0.0.1"], reach()));
  assert.equal(allowed.name, "dns.google");
  assert.notEqual(blocked.name, "dns.google");
});

test("a closed port costs only the part that needs it", async () => {
  const noDns = chooseTargets(
    await probeServers(
      [],
      reach((_ip, port) => port === "dns")
    )
  );
  assert.equal(noDns.dnsOnly, undefined);
  assert.ok(noDns.allowed && noDns.blocked && noDns.relay);
  const no853 = chooseTargets(
    await probeServers(
      [],
      reach((_ip, port) => port === 853)
    )
  );
  assert.equal(no853.relay.otherPort, 53);
  const nothing = chooseTargets(
    await probeServers(
      [],
      reach(() => true)
    )
  );
  assert.deepEqual(Object.values(nothing).filter(Boolean), []);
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
    "p400",
    "chosted-co",
    "n192.168.64.2:50105->20.1.2.4:443",
    "n[fe80::1]:50104->[fe80::2]:443",
  ].join("\n");
  assert.deepEqual(parseRunnerPeers(text), ["140.82.112.21", "20.1.2.3", "20.1.2.4"]);
});
