import { readFileSync } from "node:fs";
import path from "node:path";

export const repository = path.resolve(import.meta.dirname, "../../..");

/** The version of this checkout, from the workspace's Cargo.toml. */
export function workspaceVersion(
  manifest = readFileSync(path.join(repository, "Cargo.toml"), "utf8")
) {
  const section = manifest.split(/^\[workspace\.package\]$/m)[1]?.split(/^\[/m)[0];
  const version = section?.match(/^version\s*=\s*"(\d+\.\d+\.\d+)"/m)?.[1];
  if (!version) throw new Error("no version in [workspace.package] of Cargo.toml");
  return version;
}

/** Negative, zero or positive, like a sort function. */
export function compareVersions(left, right) {
  const [a, b] = [left, right].map((version) => version.split(".").map(Number));
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
