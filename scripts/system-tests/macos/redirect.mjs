import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { run as runCommand } from "../lib/process.mjs";

const SYSTEM_KEYCHAIN = "/Library/Keychains/System.keychain";
const TRUST_RIGHT = "com.apple.trust-settings.admin";
/** A trust command that takes longer waits for a person to answer a dialog. */
const DIALOG_MS = 20_000;

/**
 * Lead `host` to this Mac and make the system trust the throwaway authority.
 *
 * Each undo is registered before its change, so a setup that stops half way is
 * undone too. Trust that is refused is not an error here: the result says so in
 * `problem`, and the caller decides which checks need it.
 */
export async function macRedirect({ host, tls, defer, hostsFile = "/etc/hosts", ...options }) {
  const { run = runCommand, log = console.log } = options;
  const hosts = readFileSync(hostsFile, "utf8");
  const setHosts = async (text) => {
    await run("sudo", ["-n", "/usr/bin/tee", hostsFile], { input: text });
    await run("sudo", ["-n", "/usr/bin/dscacheutil", "-flushcache"], { allowFailure: true });
    const reload = ["-n", "/usr/bin/killall", "-HUP", "mDNSResponder"];
    await run("sudo", reload, { allowFailure: true });
  };
  defer("give the exam server's name back", () => setHosts(hosts));
  await setHosts(`${hosts.trimEnd()}\n127.0.0.1 ${host}\n`);
  return trustAuthority({ host, tls, defer, run, log });
}

/**
 * Trust settings of the admin domain, tried in this order:
 *
 * 1. Root adds an authority that is new to this Mac. macOS 15 and 26 allow that
 *    without a dialog, but not a change or removal of such a setting.
 * 2. The same after opening the authorization rule. Older releases need it,
 *    and since macOS 15 the rule can no longer be written (NO (-60005)).
 *
 * A setting of the user instead of the admin always waits for a dialog.
 */
async function trustAuthority({ host, tls, defer, run, log }) {
  const security = (args, options) =>
    run("sudo", ["-n", "/usr/bin/security", ...args], { timeoutMs: DIALOG_MS, ...options });
  const verdict = async () => {
    const question = ["verify-cert", "-c", tls.certificateFile, "-p", "ssl", "-s", host];
    const answer = await run("/usr/bin/security", question, { allowFailure: true });
    return { trusted: answer.code === 0, said: `${answer.stdout}${answer.stderr}`.trim() };
  };
  const add = () =>
    security([
      ...["add-trusted-cert", "-d", "-r", "trustRoot"],
      ...["-k", SYSTEM_KEYCHAIN, tls.authorityFile],
    ]);
  const ways = {
    "root adds it": add,
    "root adds it after opening the rule": async () => {
      const read = async () => (await security(["authorizationdb", "read", TRUST_RIGHT])).stdout;
      const rule = await read();
      defer("close the rule for trust settings", async () => {
        if ((await read()) === rule) return; // It was never opened.
        await security(["authorizationdb", "write", TRUST_RIGHT], { input: rule });
      });
      await security(["authorizationdb", "write", TRUST_RIGHT, "allow"]);
      await add();
    },
  };

  const before = await verdict();
  if (before.trusted) return { problem: "verify-cert trusts the certificate before any setting" };
  // The unique certificate, not its trust setting: removing that opens a
  // dialog. Without the certificate the setting has no effect.
  defer("stop trusting the test authority", async () => {
    const { fingerprint } = new X509Certificate(readFileSync(tls.authorityFile));
    const hash = fingerprint.replaceAll(":", "");
    const { stdout } = await run("/usr/bin/security", [
      ...["find-certificate", "-a", "-Z", SYSTEM_KEYCHAIN],
    ]);
    if (stdout.includes(hash)) await security(["delete-certificate", "-Z", hash, SYSTEM_KEYCHAIN]);
  });
  const problems = [];
  for (const [way, act] of Object.entries(ways)) {
    try {
      await act();
      const { trusted, said } = await verdict();
      if (trusted) {
        log(`the test authority is trusted: ${way}`);
        return { way };
      }
      problems.push(`${way}: accepted, but verify-cert says ${said}`);
    } catch (error) {
      problems.push(`${way}: ${error.message}`);
    }
    log(`the test authority is not trusted yet: ${problems.at(-1)}`);
  }
  return { problem: problems.join("; ") };
}
