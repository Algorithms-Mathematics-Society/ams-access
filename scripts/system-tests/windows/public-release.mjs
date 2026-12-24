import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { compareVersions } from "../lib/version.mjs";

const DOWNLOADS = "https://github.com/Algorithms-Mathematics-Society/ams-access/releases/download";

/**
 * Published installers people may have, newest first, with GitHub's digests.
 * Add a release here once it is out.
 */
const PUBLISHED = [
  {
    version: "6.1.0",
    nsis: "4544bb65b3ffb6da031bf031bac3697db8cbcd24782b855e5e7007dd4b435bcf",
    msi: "f5e55d83e89b449637f8be0b7a4a79fe2e49e91d5594560fb371cb829b46095c",
  },
  {
    version: "6.0.1",
    nsis: "505c500c53edb0666228a822b39bd521148846db4067f23c9f2dcd14a38053ab",
    msi: "181a0294ce8b31575d4088be6e8aff8c2652c68c7e44c5b97f388ffa8261d263",
  },
  {
    version: "6.0.0",
    nsis: "8edb54e862508cf44ae851d76346325155a659b8a93111dca405e6b33259b99f",
    msi: "94dc31f387d36978a0ed7e5a5d189a1a4444b3676dd5bcf5aecf64deef8a7de0",
  },
];

const FILE_NAMES = {
  nsis: (version) => `AMS.Access_${version}_x64-setup.exe`,
  msi: (version) => `AMS.Access_${version}_x64_en-US.msi`,
};

/**
 * The releases to upgrade from: the newest older one, and before the next
 * version bump also the one with this same number, which testers of a branch
 * install over.
 */
export function upgradeBases(current, published = PUBLISHED) {
  const same = published.filter(({ version }) => compareVersions(version, current) === 0);
  const older = published.filter(({ version }) => compareVersions(version, current) < 0);
  if (older.length === 0) throw new Error(`no published release is older than ${current}`);
  return [...same, older[0]];
}

export async function downloadInstaller(release, kind, folder) {
  const name = FILE_NAMES[kind](release.version);
  const response = await fetch(`${DOWNLOADS}/v${release.version}/${name}`, {
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(content).digest("hex");
  if (digest !== release[kind]) throw new Error(`${name}: unexpected content, sha256 ${digest}`);
  const file = path.join(folder, name);
  writeFileSync(file, content);
  return file;
}
