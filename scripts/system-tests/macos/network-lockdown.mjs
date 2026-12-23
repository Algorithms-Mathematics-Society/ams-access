/**
 * macOS network lockdown, for real: the shipped helper as a root LaunchDaemon,
 * pf, and real connections.
 *
 *   node scripts/system-tests/macos/network-lockdown.mjs <test build>.app
 *
 * Needs passwordless sudo and a machine that may lose its network for a minute.
 * Never run it on a computer someone is using.
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openProbeChannel } from "../lib/probe-channel.mjs";
import { alive, expect, run, sleep, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { askHelper, HELPER_SOCKET } from "./helper-client.mjs";
import { helperScript } from "./helper-script.mjs";
import { executableOf, INSTALLED_APP, installApp, startApp } from "./mac-app.mjs";
import { dnsAnswers, openConnection, tcpAnswers } from "./network-probe.mjs";
import { chooseTargets, parseResolvers, parseRunnerPeers } from "./network-targets.mjs";
import {
  APP_ANCHOR,
  appRules,
  evaluatesAppleAnchors,
  parseCountedRules,
  pfctl,
  pfDifferences,
  pfSnapshot,
} from "./pf.mjs";

const HELPER_LOG = "/var/log/ams-access-helper.log";
const HELPER_FILES = [
  "/Library/PrivilegedHelperTools/com.ams.access.networkhelper",
  "/Library/LaunchDaemons/com.ams.access.networkhelper.plist",
];
const HELPER_PROTOCOL = 5;
/** The network comes back by itself after this long, whatever happens here. */
const SAFETY_SECONDS = 480;
/** Longer than the 30 s after which an idle helper without a lockdown leaves. */
const HOLD_MS = 40_000;

const PLAN = {
  "safety.armed": "an independent root process will restore the network if this test fails",
  "helper.installs": "the app's own install script puts the helper in place as a LaunchDaemon",
  "helper.answers": "launchd starts the helper on demand and it speaks the protocol the app needs",
  "helper.refuses-strangers": "a program that is not the pinned client gets nothing",
  "before.reachable": "every test server answers before the lockdown",
  "lockdown.engages": "the helper accepts a short allow list",
  "lockdown.evaluated":
    "pf really sends packets through our anchor, and its block rule counts them",
  "lockdown.allowed-host": "a new connection to an allowed host is accepted",
  "lockdown.open-connection": "a connection to an allowed host opened before the lockdown survives",
  "lockdown.blocked-host": "a new connection to another host is not accepted",
  "lockdown.blocked-open-connection": "an open connection to another host stops answering",
  "lockdown.dns": "names still resolve through this Mac's own name servers",
  "lockdown.dns-ports-only": "a name server may answer DNS and nothing else",
  "lockdown.relay-ports-only": "the voice relay is held to its TURN ports",
  "lockdown.ipv6-dns": "pf holds the IPv6 name servers too, a link-local one included",
  "lockdown.failed-change": "a change that is refused leaves the lockdown as it was",
  "lockdown.foreign-token": "a request without this lockdown's token cannot lift it",
  "release.lifts": "release gives the network back",
  "release.as-before": "pf holds exactly the rules it held before",
  "crash.held-while-alive": "the rules stay for as long as the process that armed them lives",
  "crash.lifted": "about 30 s after that process is killed the helper lifts the rules",
  "crash.as-before": "pf holds exactly the rules it held before",
  "app.engages": "the real app engages the lockdown through its own command",
  "app.enforced": "with the app's own allow list one host answers and another does not",
  "app.releases": "the app's release command gives the network back",
  "helper.uninstalls": "the app's own uninstall script removes helper, plist and client record",
  "safety.unused": "the independent restore was never needed",
};

const testBuild = process.argv[2];

await runSuite({
  suite: "macos-network-lockdown",
  plan: PLAN,
  timeoutMs: 11 * 60_000,
  async body({ checks, artefacts, defer }) {
    expect(process.platform === "darwin", "this test needs macOS");
    expect(testBuild, "usage: network-lockdown.mjs <test build>.app");
    const sudo = (...args) => run("sudo", ["-n", ...args]);

    const safety = armSafetyTimer(defer);
    const armed = await checks.run("safety.armed", safety.confirm);
    if (!armed) return; // Nothing below may run without it.
    defer("keep the helper's log", () => keepHelperLog(artefacts));

    await installApp(testBuild);
    const before = await pfSnapshot();
    writeFileSync(path.join(artefacts, "pf-before.json"), JSON.stringify(before, null, 2));
    const asBefore = async () => {
      const after = await pfSnapshot();
      const differences = pfDifferences(before, after);
      expect(differences.length === 0, differences.join("; "));
      return `filtering was ${before.enabled ? "on" : "off"}, is ${after.enabled ? "on" : "off"}`;
    };

    // Phase 1: this program is the pinned client.
    const self = realpathSync(process.execPath);
    await checks.run("helper.installs", async () => {
      await installHelper(self);
      const { stdout } = await sudo("/usr/bin/stat", "-f", "%Su:%Sg %Lp %N", ...HELPER_FILES);
      expect(/^root:wheel 755 .*\nroot:wheel 644 /.test(stdout), stdout);
      return stdout;
    });
    await checks.run("helper.answers", async () => {
      const answer = await askHelper({ cmd: "ping_protocol", protocol: HELPER_PROTOCOL });
      expect(answer.ok, JSON.stringify(answer));
    });
    await checks.run("helper.refuses-strangers", async () => {
      const ping = { input: '{"cmd":"ping"}\n', allowFailure: true, timeoutMs: 10_000 };
      const { stdout } = await run("/usr/bin/nc", ["-w", "3", "-U", HELPER_SOCKET], ping);
      expect(!stdout.includes('"ok":true'), `a stranger was answered: ${stdout}`);
    });

    const resolvers = parseResolvers((await run("scutil", ["--dns"])).stdout);
    const { allowed, blocked, dnsOnly, relay } = chooseTargets(resolvers);
    const open = {};
    const reachable = await checks.run("before.reachable", async () => {
      expect(resolvers.length > 0, "this Mac has no IPv4 name server");
      for (const { ip } of [allowed, blocked, dnsOnly, relay]) {
        expect(await tcpAnswers(ip, 443), `${ip} does not answer on port 443`);
      }
      expect(await tcpAnswers(relay.ip, 853), `${relay.ip} does not answer on port 853`);
      expect(await dnsAnswers(dnsOnly.ip), `${dnsOnly.ip} does not answer DNS`);
      open.allowed = await openConnection(allowed.ip, allowed.name);
      open.blocked = await openConnection(blocked.ip, blocked.name);
      expect(await open.allowed.answers(), "the allowed connection does not answer");
      expect(await open.blocked.answers(), "the other connection does not answer");
      return { allowed, blocked, dnsOnly, relay, resolvers };
    });
    if (!reachable) return; // Without a baseline "blocked" would prove nothing.

    const { stdout: sockets } = await sudo(
      ...["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:ESTABLISHED", "-Fcn"]
    );
    const testServers = [blocked, dnsOnly, relay].map(({ ip }) => ip);
    const runnerPeers = parseRunnerPeers(sockets).filter((ip) => !testServers.includes(ip));
    console.log(`the runner's own connections stay allowed: ${runnerPeers.length}`);
    // Runners have no IPv6, so these only show that pf takes them.
    const ipv6Resolvers = ["2620:fe::fe", "fe80::1"];
    const enable = (token) => ({
      cmd: "enable",
      ips: [allowed.ip, ...runnerPeers, ...resolvers, dnsOnly.ip, relay.ip],
      resolvers: [...resolvers, dnsOnly.ip, ...ipv6Resolvers],
      relays: [relay.ip],
      token,
    });

    const token = "system-test-phase-1";
    const engaged = await checks.run("lockdown.engages", async () => {
      const answer = await askHelper(enable(token));
      expect(answer.ok, JSON.stringify(answer));
    });
    if (!engaged) return;
    await checks.run("lockdown.allowed-host", async () =>
      expect(await tcpAnswers(allowed.ip, 443), `${allowed.ip} did not answer`)
    );
    await checks.run("lockdown.open-connection", async () =>
      expect(await open.allowed.answers(), "the open connection stopped answering")
    );
    await checks.run("lockdown.blocked-host", async () =>
      expect(!(await tcpAnswers(blocked.ip, 443)), `${blocked.ip} still answers`)
    );
    await checks.run("lockdown.blocked-open-connection", async () =>
      expect(!(await open.blocked.answers()), "the open connection still answers")
    );
    await checks.run("lockdown.dns", async () => {
      expect(await dnsAnswers(resolvers[0]), `${resolvers[0]} did not answer`);
      // Through mDNSResponder, the way the app looks names up.
      const { stdout } = await run("dscacheutil", ["-q", "host", "-a", "name", "example.com"]);
      expect(/ip_address: /.test(stdout), "the system could not resolve example.com");
    });
    await checks.run("lockdown.dns-ports-only", async () => {
      expect(await dnsAnswers(dnsOnly.ip), `${dnsOnly.ip} did not answer DNS`);
      expect(!(await tcpAnswers(dnsOnly.ip, 443)), `${dnsOnly.ip} still answers on port 443`);
    });
    await checks.run("lockdown.relay-ports-only", async () => {
      expect(await tcpAnswers(relay.ip, 443), `${relay.ip} did not answer on port 443`);
      expect(!(await tcpAnswers(relay.ip, 853)), `${relay.ip} still answers on port 853`);
    });
    await checks.run("lockdown.ipv6-dns", async () => {
      const table = await pfctl("-a", APP_ANCHOR, "-t", "ams_dns", "-T", "show");
      for (const entry of ["2620:fe::fe", "fe80::/10"]) {
        expect(table.includes(entry), `${entry} is not in the table: ${table}`);
      }
    });
    await checks.run("lockdown.failed-change", async () => {
      const held = await appRules();
      const answer = await askHelper({ ...enable(token), ips: ["not an address"] });
      expect(!answer.ok, "the helper took a list it cannot read");
      expect((await appRules()) === held, "the rules changed");
      expect(!(await tcpAnswers(blocked.ip, 443)), `${blocked.ip} answers`);
      return answer.error;
    });
    await checks.run("lockdown.evaluated", async () => {
      const main = await pfctl("-s", "rules");
      writeFileSync(path.join(artefacts, "pf-main-rules.txt"), main);
      expect(evaluatesAppleAnchors(main), `the main rules do not use com.apple/*: ${main}`);
      const rules = parseCountedRules(await pfctl("-a", APP_ANCHOR, "-v", "-s", "rules"));
      writeFileSync(path.join(artefacts, "pf-locked.json"), JSON.stringify(rules, null, 2));
      const block = rules.find(({ rule }) => /^block .*out quick inet all/.test(rule));
      expect(block?.packets > 0, `the block rule stopped nothing: ${JSON.stringify(rules)}`);
      return block;
    });
    await checks.run("lockdown.foreign-token", async () => {
      const answer = await askHelper({ cmd: "disable", token: "someone-else" });
      expect(!answer.ok, "the lockdown was lifted with a wrong token");
      expect(await appRules(), "the rules are gone");
      return answer.error;
    });

    const networkIsBack = async () => {
      expect((await appRules()) === "", "rules are left");
      expect(await tcpAnswers(blocked.ip, 443), `${blocked.ip} is still blocked`);
    };
    await checks.run("release.lifts", async () => {
      const answer = await askHelper({ cmd: "disable", token });
      expect(answer.ok, JSON.stringify(answer));
      await networkIsBack();
    });
    await checks.run("release.as-before", asBefore);
    await sleep(10_000); // Let the runner catch up with GitHub between lockdowns.

    // Phase 2: the armed process is killed, with nobody left to clean up.
    const client = path.join(import.meta.dirname, "helper-client.mjs");
    const holder = spawn(self, [client, JSON.stringify(enable("system-test-phase-2"))]);
    defer("stop the process that holds the lockdown", () => holder.kill("SIGKILL"));
    const held = await checks.run("crash.held-while-alive", async () => {
      await until("the lockdown is on", async () => (await appRules()) !== "");
      await sleep(HOLD_MS);
      expect(alive(holder.pid), "the arming process ended early");
      expect(await appRules(), "the rules were lifted while the process was alive");
    });
    if (held) {
      await checks.run("crash.lifted", async () => {
        const killed = Date.now();
        holder.kill("SIGKILL");
        await until("the rules are lifted", async () => (await appRules()) === "", {
          timeoutMs: 60_000,
          everyMs: 1_000,
        });
        const seconds = Math.round((Date.now() - killed) / 1000);
        expect(seconds >= 20, `lifted after ${seconds} s, before a restarted app could take over`);
        await networkIsBack();
        return `${seconds} s after the kill`;
      });
      await checks.run("crash.as-before", asBefore);
    }

    // Phase 3: the app itself, with the client record an installation writes.
    const channel = await openProbeChannel();
    defer("close the channel to the app", channel.close);
    const appEngaged = await checks.run("app.engages", async () => {
      await installHelper(executableOf(INSTALLED_APP));
      const app = startApp();
      defer("stop the app", () => alive(app.pid) && process.kill(app.pid, "SIGKILL"));
      await channel.nextPage(0);
      expect(await channel.invoke("network_helper_running"), "the app cannot use the helper");
      const allowedDomains = [allowed.name];
      expect(
        await channel.invoke("enable_network_lockdown", { allowedDomains }),
        "the app reports no lockdown"
      );
    });
    if (appEngaged) {
      await checks.run("app.enforced", async () => {
        expect(await tcpAnswers(allowed.ip, 443), `${allowed.ip} did not answer`);
        expect(!(await tcpAnswers(blocked.ip, 443)), `${blocked.ip} still answers`);
      });
      await checks.run("app.releases", async () => {
        expect(await channel.invoke("disable_network_lockdown"), "the app reports no release");
        await networkIsBack();
      });
    }

    await checks.run("helper.uninstalls", async () => {
      await sudo("/usr/bin/osascript", "-e", helperScript("uninstall_network_helper"));
      const left = HELPER_FILES.filter((file) => existsSync(file));
      expect(left.length === 0, `left behind: ${left}`);
      const { code } = await run(
        ...["launchctl", ["print", "system/com.ams.access.networkhelper"], { allowFailure: true }]
      );
      expect(code !== 0, "launchd still knows the helper");
    });
    await checks.run("safety.unused", async () =>
      expect(!safety.fired(), "the safety timer had to restore the network")
    );
  },
});

/** Install the helper from the app's bundle with the app's own script. */
async function installHelper(clientBinary) {
  const bundled = path.join(INSTALLED_APP, "Contents/Resources/helpers");
  const helper = path.join(bundled, "com.ams.access.networkhelper");
  const script = helperScript("install_network_helper", {
    helper_binary: helper,
    plist_source: `${helper}.plist`,
    client_binary: clientBinary,
  });
  await run("sudo", ["-n", "/usr/bin/osascript", "-e", script], { timeoutMs: 60_000 });
}

/**
 * Start the independent restore in its own session, so that neither this
 * program's end nor a cancelled step takes it down before it has done its work.
 */
function armSafetyTimer(defer) {
  const state = mkdtempSync(path.join(tmpdir(), "ams-network-safety-"));
  const script = path.join(import.meta.dirname, "restore-network.sh");
  const has = (name) => existsSync(path.join(state, name));
  spawn("sudo", ["-n", "/bin/sh", script, "after", String(SAFETY_SECONDS), state], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, RUNNER_TRACKING_ID: "" },
  }).unref();
  defer("restore the network", async () => {
    writeFileSync(path.join(state, "done"), "");
    await run("sudo", ["-n", "/bin/sh", script, "now"]);
  });
  return {
    confirm: () => until("the safety timer runs", () => has("pid"), { timeoutMs: 10_000 }),
    fired: () => has("fired"),
  };
}

async function keepHelperLog(artefacts) {
  if (existsSync(HELPER_LOG)) copyFileSync(HELPER_LOG, path.join(artefacts, "helper.log"));
}
