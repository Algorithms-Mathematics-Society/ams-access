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
    version: "6.3.0",
    nsis: "b02c1317d0a28f9f0b3bbf4f9f5cc4f4f94508144cefb55adcd6d5395fb3b8ca",
    msi: "8defd4f2a45e649fa72b76e1f949f29d0f7e81dccf3cde5bf7351ae800e3ab0e",
  },
  {
    version: "6.2.3",
    nsis: "9c3f4a8cb20c062c21873bb1343c2c213b6d2d0d5c8dec55c2302b6bdbc3b0e8",
    msi: "516d1ffbcba46b1e7c12acc6cd7c795a706e19a26b04d3965f214d5832503dd6",
  },
  {
    version: "6.1.2",
    nsis: "619b175a90480a3a44b6270623a3c8dd529525022d90acef53b6c407fb6910d2",
    msi: "feae1be104cf911d6c1d8dfcd4625f557dcbca0913f72d0d4dce2690b6674154",
  },
  {
    version: "6.1.1",
    nsis: "b80d3448de8f535e46e786d78f22841a53aa2bd57e08aab8118d894ba9333675",
    msi: "22c3c84b338ab769166c919fb80cf588fab1c8a9ad935aaf1dc3c99be9757723",
  },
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
 * The releases to upgrade from: the newest older ones, and before the next
 * version bump also the one with this same number, which testers of a branch
 * install over.
 */
export function upgradeBases(current, published = PUBLISHED, count = 1) {
  const same = published.filter(({ version }) => compareVersions(version, current) === 0);
  const older = published.filter(({ version }) => compareVersions(version, current) < 0);
  if (older.length === 0) throw new Error(`no published release is older than ${current}`);
  return [...same, ...older.slice(0, count)];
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
