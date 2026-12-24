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
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openProbeChannel } from "../lib/probe-channel.mjs";
import { alive, expect, run, sleep, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { keepCrashReports, keepLogs, keepMoment } from "./evidence.mjs";
import { factBook, stopwatch } from "./facts.mjs";
import { askHelper, HELPER_SOCKET } from "./helper-client.mjs";
import { helperScript } from "./helper-script.mjs";
import {
  executableOf,
  INSTALLED_APP,
  installApp,
  prepareScreenState,
  runningApp,
  startApp,
} from "./mac-app.mjs";
import { dnsAnswers, openConnection, openLoopback, tcpAnswers } from "./network-probe.mjs";
import {
  chooseTargets,
  parseResolvers,
  parseRunnerPeers,
  probeServers,
} from "./network-targets.mjs";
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
const CLIENT_RECORD = "/Library/Application Support/AMS Access/network-helper-client.conf";
const RESTORE = path.join(import.meta.dirname, "restore-network.sh");
/** Runners have no IPv6, so these only show that pf takes them. */
const IPV6_RESOLVERS = ["2620:fe::fe", "fe80::1"];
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
  "lockdown.local-connection":
    "an open connection between two programs on this Mac still gets answers",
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

const idsOf = (...groups) =>
  Object.keys(PLAN).filter((id) => groups.some((group) => id.startsWith(`${group}.`)));

const testBuild = process.argv[2];

await runSuite({
  suite: "macos-network-lockdown",
  plan: PLAN,
  timeoutMs: 11 * 60_000,
  async body({ checks, artefacts, attempt, defer }) {
    expect(process.platform === "darwin", "this test needs macOS");
    expect(testBuild, "usage: network-lockdown.mjs <test build>.app");
    const began = Date.now();
    const sudo = (...args) => run("sudo", ["-n", ...args]);

    // Before the timer: a new machine can take a minute for it.
    await attempt("compile the program that lists the windows", prepareScreenState);
    defer("keep the logs", () => checks.report().ok || keepLogs(artefacts, began));
    defer("keep the crash reports", () => keepCrashReports(artefacts, began));
    const safety = armSafetyTimer(defer);
    const armed = await checks.run("safety.armed", safety.confirm);
    if (!armed) return; // Nothing below may run without it.
    defer("keep the helper's log", () => keepHelperLog(artefacts));
    checks.onFailure = async (id) => {
      const folder = path.join(artefacts, `failed-${id}`);
      await keepMoment(folder);
      if (idsOf("app").includes(id)) await sampleApp(folder).catch(() => {});
      writeFileSync(path.join(folder, "pf.json"), JSON.stringify(await pfSnapshot(), null, 2));
    };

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
    const ping = async () => {
      const answer = await askHelper({ cmd: "ping_protocol", protocol: HELPER_PROTOCOL });
      expect(answer.ok, JSON.stringify(answer));
    };
    const answers = await checks.run("helper.answers", ping);
    if (answers) {
      await checks.run("helper.refuses-strangers", async () => {
        const question = { input: '{"cmd":"ping"}\n', allowFailure: true, timeoutMs: 10_000 };
        const { stdout } = await run("/usr/bin/nc", ["-w", "3", "-U", HELPER_SOCKET], question);
        expect(!stdout.includes('"ok":true'), `a stranger was answered: ${stdout}`);
        await ping(); // The silence was for the stranger: the helper still answers us.
      });
    } else checks.block(["helper.refuses-strangers"], "the helper answers nobody");

    const resolvers = parseResolvers((await run("scutil", ["--dns"])).stdout);
    const { allowed, blocked, dnsOnly, relay } = await findTargets(resolvers, artefacts);
    const open = {};
    await checks.run("before.reachable", async () => {
      const problems = [];
      if (resolvers.length === 0) problems.push("this Mac has no IPv4 name server");
      for (const [part, server] of Object.entries({ allowed, blocked, dnsOnly, relay })) {
        if (!server) problems.push(`no public server fits as "${part}", see servers.json`);
      }
      for (const [part, server] of Object.entries({ allowed, blocked })) {
        if (!server) continue;
        try {
          const connection = await openConnection(server.ip, server.name);
          expect(await connection.answers(), `the connection to ${server.ip} does not answer`);
          open[part] = connection;
        } catch (error) {
          problems.push(error.message);
        }
      }
      expect(problems.length === 0, problems.join("; "));
      return { allowed, blocked, dnsOnly, relay, resolvers };
    });
    const network = idsOf("lockdown", "release", "crash", "app");
    if (!allowed || !blocked) {
      // Without a baseline "blocked" would prove nothing.
      checks.block(network, "too few public servers answered before the lockdown");
    }

    const lastingRules = async () => (await appRules()) !== "";
    const record = factBook(path.join(artefacts, "facts.json"));
    const words = async (...command) => (await run(...command)).stdout.trim();
    await record("mac.start", () => words("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]));
    await record("mac.engine", () =>
      words("/usr/bin/defaults", [
        "read",
        "/System/Library/Frameworks/WebKit.framework/Resources/Info",
        "CFBundleVersion",
      ])
    );
    /** What the helper says, and what a blocked server does, at this moment. */
    const protection = async () => ({
      check: await askHelper({ cmd: "check" }),
      blockedAnswers: await tcpAnswers(blocked.ip, 443),
      info: (await pfctl("-s", "info")).split("\n")[0],
    });
    /** No phase may inherit the rules of the one before it, whatever went wrong there. */
    const clear = async () => {
      if (!(await lastingRules())) return;
      console.log("rules were left: restoring the network by force");
      await sudo("/bin/sh", RESTORE, "now");
    };
    const networkIsBack = async () => {
      expect(!(await lastingRules()), "rules are left");
      expect(await tcpAnswers(blocked.ip, 443), `${blocked.ip} is still blocked`);
    };
    const enable = (token, runnerPeers) => ({
      cmd: "enable",
      ips: [allowed, dnsOnly, relay]
        .flatMap((server) => server?.ip ?? [])
        .concat(runnerPeers, resolvers),
      resolvers: [...resolvers, ...(dnsOnly ? [dnsOnly.ip] : []), ...IPV6_RESOLVERS],
      relays: relay ? [relay.ip] : [],
      token,
    });
    const peers = async () => {
      const { stdout } = await sudo(
        ...["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:ESTABLISHED", "-Fcn"]
      );
      const testServers = [blocked, dnsOnly, relay].map((server) => server?.ip);
      const found = parseRunnerPeers(stdout).filter((ip) => !testServers.includes(ip));
      console.log(`the runner's own connections stay allowed: ${found.length}`);
      return found;
    };

    const whileLocked = async () => {
      const token = "system-test-phase-1";
      const request = enable(token, await peers());
      const loopback = await openLoopback();
      defer("close the connection on this Mac", loopback.close);
      expect(await loopback.answers(), "a connection on this Mac itself does not answer");
      const engaged = await checks.run("lockdown.engages", async () => {
        const answer = await askHelper(request);
        expect(answer.ok, JSON.stringify(answer));
      });
      if (!engaged) {
        return checks.block(idsOf("lockdown", "release"), "the lockdown did not engage");
      }
      await checks.run("lockdown.allowed-host", async () =>
        expect(await tcpAnswers(allowed.ip, 443), `${allowed.ip} did not answer`)
      );
      if (open.allowed) {
        await checks.run("lockdown.open-connection", async () =>
          expect(await open.allowed.answers(), "the open connection stopped answering")
        );
      } else checks.block(["lockdown.open-connection"], "no connection was open before");
      await checks.run("lockdown.local-connection", async () =>
        expect(await loopback.answers(), "the open connection on this Mac stopped answering")
      );
      await checks.run("lockdown.blocked-host", async () =>
        expect(!(await tcpAnswers(blocked.ip, 443)), `${blocked.ip} still answers`)
      );
      if (open.blocked) {
        await checks.run("lockdown.blocked-open-connection", async () =>
          expect(!(await open.blocked.answers()), "the open connection still answers")
        );
      } else checks.block(["lockdown.blocked-open-connection"], "no connection was open before");
      await checks.run("lockdown.dns", async () => {
        expect(resolvers.length > 0, "this Mac has no IPv4 name server");
        const seen = await Promise.all(resolvers.map((ip) => dnsAnswers(ip)));
        expect(seen.some(Boolean), `none of ${resolvers} answered`);
        // Through mDNSResponder, the way the app looks names up, and not from its memory.
        await sudo("/usr/bin/dscacheutil", "-flushcache");
        await sudo("/usr/bin/killall", "-HUP", "mDNSResponder");
        const { stdout } = await run("dscacheutil", ["-q", "host", "-a", "name", "example.com"]);
        expect(/ip_address: /.test(stdout), "the system could not resolve example.com");
      });
      if (dnsOnly) {
        await checks.run("lockdown.dns-ports-only", async () => {
          expect(await dnsAnswers(dnsOnly.ip), `${dnsOnly.ip} did not answer DNS`);
          expect(!(await tcpAnswers(dnsOnly.ip, 443)), `${dnsOnly.ip} still answers on port 443`);
        });
      } else checks.block(["lockdown.dns-ports-only"], "no server for it answered before");
      if (relay) {
        await checks.run("lockdown.relay-ports-only", async () => {
          const { ip, otherPort } = relay;
          expect(await tcpAnswers(ip, 443), `${ip} did not answer on port 443`);
          expect(!(await tcpAnswers(ip, otherPort)), `${ip} still answers on port ${otherPort}`);
          return `443 answers, ${otherPort} no longer does`;
        });
      } else checks.block(["lockdown.relay-ports-only"], "no server for it answered before");
      await checks.run("lockdown.ipv6-dns", async () => {
        const table = await pfctl("-a", APP_ANCHOR, "-t", "ams_dns", "-T", "show");
        for (const entry of ["2620:fe::fe", "fe80::/10"]) {
          expect(table.includes(entry), `${entry} is not in the table: ${table}`);
        }
      });
      await checks.run("lockdown.failed-change", async () => {
        const held = await appRules();
        const answer = await askHelper({ ...request, ips: ["not an address"] });
        expect(!answer.ok, "the helper took a list it cannot read");
        expect((await appRules()) === held, "the rules changed");
        expect(!(await tcpAnswers(blocked.ip, 443)), `${blocked.ip} answers`);
        return answer.error;
      });
      await checks.run("lockdown.evaluated", async () => {
        const main = await pfctl("-s", "rules");
        writeFileSync(path.join(artefacts, "pf-main-rules.txt"), main);
        const rules = parseCountedRules(await pfctl("-a", APP_ANCHOR, "-v", "-s", "rules"));
        writeFileSync(path.join(artefacts, "pf-locked.json"), JSON.stringify(rules, null, 2));
        expect(evaluatesAppleAnchors(main), `the main rules do not use com.apple/*: ${main}`);
        const block = rules.find(({ rule }) => /^block .*out quick inet all/.test(rule));
        expect(block?.packets > 0, `the block rule stopped nothing: ${JSON.stringify(rules)}`);
        return block;
      });
      await checks.run("lockdown.foreign-token", async () => {
        const answer = await askHelper({ cmd: "disable", token: "someone-else" });
        expect(!answer.ok, "the lockdown was lifted with a wrong token");
        expect(await lastingRules(), "the rules are gone");
        return answer.error;
      });
      await record("check.rules-in-force", protection);
      await record("check.owner", async () => {
        const owner = "/private/var/run/ams-proctor.owner";
        return (await sudo("/usr/bin/head", "-n", "1", owner)).stdout.trim();
      });
      await record("check.filter-switched-off", async () => {
        await pfctl("-d");
        try {
          return await protection();
        } finally {
          await pfctl("-e");
        }
      });
      await record("check.filter-on-again", protection);
      await checks.run("release.lifts", async () => {
        const answer = await askHelper({ cmd: "disable", token });
        expect(answer.ok, JSON.stringify(answer));
        await networkIsBack();
      });
      await checks.run("release.as-before", asBefore);
    };

    // Phase 2: the armed process is killed, with nobody left to clean up.
    const afterCrash = async () => {
      // The forced restore takes the helper away, and phase 1 may not have had one.
      if (
        !(await ping().then(
          () => true,
          () => false
        ))
      )
        await installHelper(self);
      const client = path.join(import.meta.dirname, "helper-client.mjs");
      const request = JSON.stringify(enable("system-test-phase-2", await peers()));
      const holder = spawn(self, [client, request]);
      let said = "";
      for (const stream of [holder.stdout, holder.stderr])
        stream.on("data", (text) => (said += text));
      defer("stop the process that holds the lockdown", () => holder.kill("SIGKILL"));
      const held = await checks.run("crash.held-while-alive", async () => {
        await until("the lockdown is on", async () => {
          expect(await lastingRules(), `the process said: ${said}`);
          return true;
        });
        await sleep(HOLD_MS);
        expect(alive(holder.pid), `the arming process ended early: ${said}`);
        expect(await lastingRules(), "the rules were lifted while the process was alive");
      });
      if (!held) return checks.block(idsOf("crash"), "no process held a lockdown");
      await checks.run("crash.lifted", async () => {
        const killed = Date.now();
        holder.kill("SIGKILL");
        await until("the rules are lifted", async () => !(await lastingRules()), {
          timeoutMs: 60_000,
          everyMs: 1_000,
        });
        const seconds = Math.round((Date.now() - killed) / 1000);
        expect(seconds >= 20, `lifted after ${seconds} s, before a restarted app could take over`);
        await networkIsBack();
        return `${seconds} s after the kill`;
      });
      await checks.run("crash.as-before", asBefore);
    };

    // Phase 3: the app itself, with the client record an installation writes.
    const theApp = async () => {
      const channel = await openProbeChannel();
      defer("close the channel to the app", channel.close);
      const engaged = await checks.run("app.engages", async () => {
        const lap = stopwatch();
        await installHelper(executableOf(INSTALLED_APP));
        lap("install the helper");
        const app = startApp();
        defer("stop the app", () => {
          writeFileSync(path.join(artefacts, "app-output.txt"), app.output);
          if (alive(app.pid)) process.kill(app.pid, "SIGKILL");
        });
        await channel.nextPage(0);
        lap("start the app to its first page");
        expect(await channel.invoke("network_helper_running"), "the app cannot use the helper");
        lap("network_helper_running");
        const allowedDomains = [allowed.name];
        expect(
          await channel.invoke("enable_network_lockdown", { allowedDomains }),
          "the app reports no lockdown"
        );
        // The setup screen waits 8 s for this one.
        return lap("enable_network_lockdown");
      });
      if (!engaged) return checks.block(idsOf("app"), "the app did not engage the lockdown");
      await checks.run("app.enforced", async () => {
        expect(await tcpAnswers(allowed.ip, 443), `${allowed.ip} did not answer`);
        expect(!(await tcpAnswers(blocked.ip, 443)), `${blocked.ip} still answers`);
      });
      await record("app.filter-switched-off", async () => {
        await pfctl("-d");
        // The app looks every 30 s.
        const began = Date.now();
        const back = () => pfctl("-s", "info").then((info) => /Status: Enabled/.test(info));
        await until("the app switches the filter on again", back, {
          timeoutMs: 50_000,
          everyMs: 1_000,
        });
        return { seconds: Math.round((Date.now() - began) / 1000), ...(await protection()) };
      });
      await checks.run("app.releases", async () => {
        expect(await channel.invoke("disable_network_lockdown"), "the app reports no release");
        await networkIsBack();
      });
    };

    if (allowed && blocked) {
      await attempt("the lockdown by the test", whileLocked, idsOf("lockdown", "release"));
      await attempt("remove what is left of it", clear);
      await sleep(10_000); // Let the runner catch up with GitHub between lockdowns.
      await attempt("the lockdown after a crash", afterCrash, idsOf("crash"));
      await attempt("remove what is left of it", clear);
      await attempt("the lockdown by the app", theApp, idsOf("app"));
    }

    await checks.run("helper.uninstalls", async () => {
      await sudo("/usr/bin/osascript", "-e", helperScript("uninstall_network_helper"));
      const left = [...HELPER_FILES, CLIENT_RECORD].filter((file) => existsSync(file));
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

/** Servers for every part of the rules. A lost packet gets a second chance, a closed port none. */
async function findTargets(resolvers, artefacts) {
  let targets;
  for (let attempt = 0; attempt < 2; attempt++) {
    const servers = await probeServers(resolvers, { tcpAnswers, dnsAnswers });
    writeFileSync(path.join(artefacts, "servers.json"), JSON.stringify(servers, null, 2));
    targets = chooseTargets(servers);
    if (Object.values(targets).every(Boolean)) break;
  }
  return targets;
}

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
  const has = (name) => existsSync(path.join(state, name));
  spawn("sudo", ["-n", "/bin/sh", RESTORE, "after", String(SAFETY_SECONDS), state], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, RUNNER_TRACKING_ID: "" },
  }).unref();
  defer("restore the network", async () => {
    writeFileSync(path.join(state, "done"), "");
    await run("sudo", ["-n", "/bin/sh", RESTORE, "now"]);
  });
  return {
    confirm: () => until("the safety timer runs", () => has("pid"), { timeoutMs: 10_000 }),
    fired: () => has("fired"),
  };
}

/** Where every thread of the app is for one second: tells a command that hangs from a lost answer. */
async function sampleApp(folder) {
  const { main } = await runningApp();
  for (const { pid } of main) {
    const file = path.join(folder, `app-${pid}-sample.txt`);
    // As root: a signed app may refuse this to other programs of the same user.
    await run("sudo", ["-n", "/usr/bin/sample", String(pid), "1", "-file", file], {
      timeoutMs: 20_000,
      allowFailure: true,
    });
  }
}

async function keepHelperLog(artefacts) {
  if (!existsSync(HELPER_LOG)) return;
  const { stdout } = await run("sudo", ["-n", "/bin/cat", HELPER_LOG]);
  writeFileSync(path.join(artefacts, "helper.log"), stdout);
}
