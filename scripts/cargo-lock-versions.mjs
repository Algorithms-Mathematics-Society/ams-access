// Cargo.lock half of check-versions.mjs, kept pure so it can be tested
// without reading the repository.
//
// This reads only the TOML the check needs. Anything it cannot place throws
// rather than being skipped: a crate that is quietly left out is a crate whose
// lockfile entry nobody checks.

/** CRLF to LF, and `#` comments dropped (outside quoted strings). */
function clean(text) {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => {
      let quote = null;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (quote) {
          if (c === "\\" && quote === '"') i++;
          else if (c === quote) quote = null;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === "#") return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

/** The body of a `[name]` table, up to the next table header. */
function table(text, name) {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === `[${name}]`);
  if (start === -1) return undefined;
  const end = lines.findIndex((line, i) => i > start && /^\s*\[/.test(line));
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n");
}

const STRING = /"([^"]*)"|'([^']*)'/g;
const stringValue = (body, key) => {
  const match = body.match(new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')\\s*$`, "m"));
  return match ? (match[1] ?? match[2]) : undefined;
};

/** The `members` paths of the root `[workspace]` table. */
export function workspaceMembers(toml) {
  const section = table(clean(toml), "workspace");
  if (section === undefined) throw new Error("Cargo.toml has no [workspace] section");
  const list = section.match(/^\s*members\s*=\s*\[([^\]]*)\]/m);
  if (!list) throw new Error("[workspace] has no members list");
  const members = [...list[1].matchAll(STRING)].map((m) => m[1] ?? m[2]);
  if (members.length === 0) throw new Error("[workspace] members list is empty");
  const globbed = members.filter((member) => /[*?[]/.test(member));
  if (globbed.length > 0) {
    throw new Error(`workspace member globs are not supported: ${globbed.join(", ")}`);
  }
  return members;
}

/**
 * The crate name of a member manifest if that crate takes its version from
 * the workspace (`version.workspace = true` or `version = { workspace = true }`),
 * or null if it pins its own `version = "..."`. A manifest that does neither
 * is not understood, and throws.
 */
export function inheritingCrateName(memberToml, path = "member Cargo.toml") {
  const section = table(clean(memberToml), "package");
  if (section === undefined) throw new Error(`${path} has no [package] section`);
  const name = stringValue(section, "name");
  if (!name) throw new Error(`${path} [package] has no name`);
  const inherits =
    /^\s*version\s*\.\s*workspace\s*=\s*true\s*$/m.test(section) ||
    /^\s*version\s*=\s*\{[^}]*\bworkspace\s*=\s*true\b[^}]*\}\s*$/m.test(section);
  if (inherits) return name;
  if (stringValue(section, "version") !== undefined) return null;
  throw new Error(
    `${path} [package] neither inherits the workspace version nor pins its own version`
  );
}

/** Problems with the lockfile entries of the given workspace crates. */
export function cargoLockProblems(lock, crates, expected) {
  if (crates.length === 0) {
    throw new Error("no workspace crate inherits the workspace version; nothing to check");
  }
  const entries = clean(lock)
    .split(/^\[\[package\]\]\s*$/m)
    .slice(1)
    .map((block) => ({
      name: stringValue(block, "name"),
      version: stringValue(block, "version"),
      // Workspace crates are path dependencies: no `source` line.
      local: !/^\s*source\s*=/m.test(block),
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
