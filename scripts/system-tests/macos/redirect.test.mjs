import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { before } from "node:test";
import { throwawayCertificate } from "../lib/live-host.mjs";
import { macRedirect } from "./redirect.mjs";

const HOSTS = "127.0.0.1 localhost\n::1 localhost\n";
const HOST = "api.example.com";
let tls, hash;
before(async () => {
  tls = await throwawayCertificate();
  const { fingerprint } = new X509Certificate(readFileSync(tls.authorityFile));
  hash = fingerprint.replaceAll(":", "");
});

/**
 * A Mac as far as these commands see it. `rule` says whether the authorization
 * rule can be written, `add` what adding an authority does: "works", "needs
 * rule", "refused" or "no effect".
 */
function mac({ rule = "refused", add = "works", tee = "works" } = {}) {
  const hostsFile = path.join(mkdtempSync(path.join(tmpdir(), "ams-hosts-")), "hosts");
  writeFileSync(hostsFile, HOSTS);
  const state = { keychain: false, rule: "original", commands: [] };
  const refuse = (text) => {
    throw new Error(text);
  };
  const verbs = {
    tee: (_args, input) => {
      writeFileSync(hostsFile, input);
      if (tee !== "works") refuse("tee: exit 1");
    },
    dscacheutil: () => {},
    killall: () => {},
    "verify-cert": () => {
      const trusted = state.keychain && add !== "no effect";
      return trusted ? {} : { code: 1, stderr: "Cert Verify Result: CSSMERR_TP_NOT_TRUSTED" };
    },
    "add-trusted-cert": () => {
      if (add === "refused" || (add === "needs rule" && state.rule !== "allow")) {
        refuse("SecTrustSettingsSetTrustSettings: The authorization was denied");
      }
      state.keychain = true;
    },
    authorizationdb: ([verb, , value], input) => {
      if (verb === "read") return { stdout: state.rule };
      if (rule === "refused") refuse("exit 255: NO (-60005)");
      state.rule = value ?? input;
    },
    "find-certificate": () => ({ stdout: state.keychain ? `SHA-1 hash: ${hash}\n` : "" }),
    "delete-certificate": ([, wanted]) => {
      assert.equal(wanted, hash);
      state.keychain = false;
    },
  };
  const run = async (command, args, { input } = {}) => {
    const words = [command, ...args].filter((word) => word !== "sudo" && word !== "-n");
    const [program, ...rest] = words.map((word, at) => (at === 0 ? path.basename(word) : word));
    const [verb, ...values] = program === "security" ? rest : [program, ...rest];
    state.commands.push(verb);
    assert.ok(verb in verbs, `a command this Mac does not know: ${words}`);
    return { code: 0, stdout: "", stderr: "", ...verbs[verb](values, input) };
  };
  const undo = [];
  const defer = (what, action) => undo.push(action);
  return {
    state,
    hosts: () => readFileSync(hostsFile, "utf8"),
    redirect: () => macRedirect({ host: HOST, tls, defer, hostsFile, run, log: () => {} }),
    undo: async () => {
      for (const action of undo.reverse()) await action();
    },
  };
}

const asBefore = ({ hosts, state }) => {
  assert.equal(hosts(), HOSTS);
  assert.deepEqual([state.keychain, state.rule], [false, "original"]);
  // Taking a trust setting back opens a dialog that nobody answers.
  assert.ok(!state.commands.includes("remove-trusted-cert"));
};

test("macOS 26: root adds the authority, and the rule stays untouched", async () => {
  const machine = mac();
  assert.deepEqual(await machine.redirect(), { way: "root adds it" });
  assert.equal(machine.hosts(), `${HOSTS}127.0.0.1 ${HOST}\n`);
  assert.ok(!machine.state.commands.includes("authorizationdb"));
  await machine.undo();
  asBefore(machine);
});

test("an older macOS: the rule is opened first, and closed again", async () => {
  const machine = mac({ rule: "writable", add: "needs rule" });
  assert.deepEqual(await machine.redirect(), { way: "root adds it after opening the rule" });
  assert.equal(machine.state.rule, "allow");
  await machine.undo();
  asBefore(machine);
});

test("a Mac that refuses says what each way answered, and is left as it was", async () => {
  const machine = mac({ add: "refused" });
  const { way, problem } = await machine.redirect();
  assert.equal(way, undefined);
  assert.match(problem, /root adds it: .*authorization was denied; .*NO \(-60005\)/);
  await machine.undo(); // Nothing to close or delete, so nothing that could be refused.
  asBefore(machine);
});

test("a command that succeeds without effect is not taken for trust", async () => {
  const machine = mac({ add: "no effect" });
  const { way, problem } = await machine.redirect();
  assert.equal(way, undefined);
  assert.match(problem, /accepted, but verify-cert says .*NOT_TRUSTED/);
});

test("a setup that breaks half way still gives the name back", async () => {
  const machine = mac({ tee: "breaks" });
  await assert.rejects(machine.redirect(), /tee: exit 1/);
  assert.notEqual(machine.hosts(), HOSTS);
  await assert.rejects(machine.undo(), /tee: exit 1/); // This stand-in's tee writes and complains.
  assert.equal(machine.hosts(), HOSTS);
});
