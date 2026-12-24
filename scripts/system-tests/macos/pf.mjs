import { run } from "../lib/process.mjs";

/** The anchor the helper loads its rules into. */
export const APP_ANCHOR = "com.apple/amsaccess.proctor";

const lines = (text) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

export function parseEnabled(info) {
  const status = info.match(/^Status: (Enabled|Disabled)/m)?.[1];
  if (!status) throw new Error(`no status in the output of pfctl -s info: ${info.slice(0, 200)}`);
  return status === "Enabled";
}

/** Whether the main rules send packets through every anchor below com.apple. */
export function evaluatesAppleAnchors(mainRules) {
  return lines(mainRules).some((line) => /^anchor "com\.apple\/\*"( all)?$/.test(line));
}

/** Rules with their counters, from `pfctl -vsr`. */
export function parseCountedRules(text) {
  const rules = [];
  for (const line of lines(text)) {
    const counters = line.match(/^\[ Evaluations: (\d+)\s+Packets: (\d+)/);
    if (counters && rules.length > 0) {
      Object.assign(rules.at(-1), {
        evaluations: Number(counters[1]),
        packets: Number(counters[2]),
      });
    } else if (!line.startsWith("[")) {
      rules.push({ rule: line, evaluations: 0, packets: 0 });
    }
  }
  return rules;
}

/** What differs between two snapshots, in words. Empty when nothing does. */
export function pfDifferences(before, after) {
  const differences = [];
  for (const part of ["filter", "translation", "appAnchor", "anchors"]) {
    if (before[part] !== after[part]) {
      differences.push(`${part}: was "${before[part]}", is "${after[part]}"`);
    }
  }
  return differences;
}

export async function pfctl(...args) {
  const { stdout } = await run("sudo", ["-n", "/sbin/pfctl", ...args], { timeoutMs: 10_000 });
  return stdout;
}

/** The rules the app's anchor holds now. pfctl may fail when there is no such anchor. */
export async function appRules() {
  const args = ["-n", "/sbin/pfctl", "-a", APP_ANCHOR, "-s", "rules"];
  const { stdout } = await run("sudo", args, { timeoutMs: 10_000, allowFailure: true });
  return lines(stdout).join("\n");
}

/** Everything the lockdown could leave behind in pf. */
export async function pfSnapshot() {
  const text = async (...args) => lines(await pfctl(...args)).join("\n");
  return {
    enabled: parseEnabled(await pfctl("-s", "info")),
    filter: await text("-s", "rules"),
    translation: await text("-s", "nat"),
    appAnchor: await appRules(),
    // Our own anchors may stay listed without rules, which lets everything
    // through. All others must be exactly as before.
    anchors: lines(await pfctl("-v", "-s", "Anchors"))
      .filter((name) => !name.includes("amsaccess"))
      .join("\n"),
  };
}
