// May this run of release.yml write a latest.json, and is the draft ready for it?
//
//   node scripts/updater-release-state.mjs before-build v6.1.0
//   node scripts/updater-release-state.mjs before-files v6.1.0
//   node scripts/updater-release-state.mjs before-upload v6.1.0
//
// Needs GH_TOKEN and GITHUB_REPOSITORY. GitHub shows drafts only to a token that
// may write, so before-build, which may not, sees the published releases alone.
// Installed apps read latest.json from
// the published release, so a published release is never signed again and its
// files never change under a latest.json that names them.

import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** The one release of a tag, or null. Two for one tag means nobody knows which is right. */
function releaseOf(releases, tag) {
  const matching = releases.filter((release) => release.tag_name === tag);
  if (matching.length > 1) {
    throw new Error(`there are ${matching.length} releases for ${tag}: delete the wrong drafts`);
  }
  return matching[0] ?? null;
}

const manifestOf = (release) =>
  release?.assets.find((asset) => asset.name === "latest.json") ?? null;

/**
 * Before anything is built, and again before the files of the draft are replaced.
 * `manifest` says whether the last job may run. `stale` is a latest.json of an
 * earlier run on the same draft: it names files that are about to be replaced, so
 * it has to go first.
 */
export function beforeBuild(releases, tag) {
  const release = releaseOf(releases, tag);
  const manifest = manifestOf(release);
  if (release === null || release.draft) return { manifest: true, stale: manifest?.id ?? null };
  if (manifest !== null) {
    throw new Error(
      `${tag} is published with a latest.json, so its files must not change. Release a higher version`
    );
  }
  return { manifest: false, stale: null };
}

/** Right before the upload: still one unpublished draft without a latest.json. */
export function beforeUpload(releases, tag) {
  const release = releaseOf(releases, tag);
  if (release === null) throw new Error(`there is no draft release for ${tag}`);
  if (!release.draft) throw new Error(`${tag} is already published`);
  if (manifestOf(release) !== null)
    throw new Error(`the draft of ${tag} already has a latest.json`);
}

function main([step, tag]) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository || !tag) throw new Error("GITHUB_REPOSITORY and a tag are required");
  const gh = (...args) =>
    execFileSync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const releases = JSON.parse(
    gh("--paginate", "--slurp", `repos/${repository}/releases?per_page=100`)
  ).flat();

  if (step === "before-upload") {
    beforeUpload(releases, tag);
    console.log(`OK ${tag} is an unpublished draft without a latest.json`);
    return;
  }
  if (step !== "before-build" && step !== "before-files") {
    throw new Error("expected before-build, before-files or before-upload");
  }
  const { manifest, stale } = beforeBuild(releases, tag);
  if (step === "before-files") {
    if (stale === null) return;
    gh("--method", "DELETE", `repos/${repository}/releases/assets/${stale}`);
    console.log("removed the latest.json of an earlier run from the draft");
    return;
  }
  if (!manifest) {
    console.log(`::notice::${tag} is already published: rebuilding without update files`);
  }
  appendFileSync(process.env.GITHUB_OUTPUT, `update_manifest=${manifest}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
