// Cargo.lock half of check-versions.mjs, kept pure so it can be tested
// without reading the repository.

/** The `members` paths of the root `[workspace]` table. */
export function workspaceMembers(toml) {
  const section = toml.split(/^\[workspace\]\s*$/m)[1]?.split(/^\[/m)[0];
  if (section === undefined) throw new Error("Cargo.toml has no [workspace] section");
  const list = section.match(/^\s*members\s*=\s*\[([^\]]*)\]/m);
  if (!list) throw new Error("[workspace] has no members list");
  const members = [...list[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const globbed = members.filter((member) => /[*?[]/.test(member));
  if (globbed.length > 0) {
    throw new Error(`workspace member globs are not supported: ${globbed.join(", ")}`);
  }
  return members;
}

/**
 * The crate name of a member manifest, if that crate takes its version from
 * the workspace (`version.workspace = true`). Members that pin their own
 * version are not this check's business.
 */
export function inheritingCrateName(memberToml) {
  const section = memberToml.split(/^\[package\]\s*$/m)[1]?.split(/^\[/m)[0];
  if (section === undefined) return null;
  if (!/^\s*version\.workspace\s*=\s*true\s*$/m.test(section)) return null;
  const name = section.match(/^\s*name\s*=\s*"([^"]+)"/m);
  return name ? name[1] : null;
}

/** Problems with the lockfile entries of the given workspace crates. */
export function cargoLockProblems(lock, crates, expected) {
  const entries = lock
    .split(/^\[\[package\]\]\s*$/m)
    .slice(1)
    .map((block) => ({
      name: block.match(/^name\s*=\s*"([^"]+)"/m)?.[1],
      version: block.match(/^version\s*=\s*"([^"]+)"/m)?.[1],
      // Workspace crates are path dependencies: no `source` line.
      local: !/^source\s*=/m.test(block),
    }));
  const problems = [];
  for (const crate of crates) {
    const found = entries.filter((entry) => entry.local && entry.name === crate);
    if (found.length === 0) {
      problems.push(`Cargo.lock has no entry for workspace crate ${crate}`);
      continue;
    }
    for (const entry of found) {
      if (entry.version !== expected) {
        problems.push(
          `Cargo.lock lists ${crate} at ${entry.version}, expected ${expected} (from Cargo.toml)`
        );
      }
    }
  }
  return problems;
}
