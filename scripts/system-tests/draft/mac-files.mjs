/**
 * Both disk images as Gatekeeper sees them, each question on its own.
 *
 *   node scripts/system-tests/draft/mac-files.mjs <folder with the two .dmg files>
 *
 * scripts/verify-macos-release.py asks most of this when the release is built and
 * stops at the first no. Here every answer is wanted, for both files.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, run, until } from "../lib/process.mjs";
import { runSuite } from "../lib/suite.mjs";
import { repository, workspaceVersion } from "../lib/version.mjs";

/** A public release. Whoever signed it has to have signed the draft. */
const PUBLIC = {
  url: "https://github.com/Algorithms-Mathematics-Society/ams-access/releases/download/v6.3.0/AMS.Access_6.3.0_aarch64.dmg",
  sha256: "a10911a5e8497d80bf58ad69b8b8f0bc8d8009d451e71a849c2cb385d1c6f264",
};
const IMAGES = { aarch64: "arm64", x64: "x86_64" };
const QUESTIONS = {
  opens: "the disk image is whole and opens, with one app in it",
  versions: "Info.plist has the right id, both version numbers and the oldest macOS",
  architecture: "the program is for this processor and no other",
  helper: "the network helper in the app runs on both processors",
  signature: "codesign --verify --deep --strict accepts the app",
  signer: "Developer ID, hardened runtime, and the same team as the public 6.3.0",
  notarized: "codesign finds the app notarized",
  gatekeeper: "spctl lets the app start as notarized",
  ticket: "stapler finds the ticket inside the app, which a Mac without network needs",
};
const plan = {};
const allowedSkips = {};
for (const image of Object.keys(IMAGES)) {
  for (const [id, proves] of Object.entries(QUESTIONS)) plan[`${image}.${id}`] = proves;
  allowedSkips[`${image}.gatekeeper`] =
    "Gatekeeper is switched off on this Mac, so spctl accepts everything.";
}

const [folder] = process.argv.slice(2);
const version = workspaceVersion();
const { minimumSystemVersion } = JSON.parse(
  readFileSync(path.join(repository, "apps/desktop/src-tauri/tauri.conf.json"), "utf8")
).bundle.macOS;

/** What a command printed, on either output: codesign and spctl answer on stderr. */
async function say(command, ...args) {
  const options = { timeoutMs: 90_000, allowFailure: true };
  const { code, stdout, stderr } = await run(command, args, options);
  // The signer's name is no business of a public log.
  const said = `${stdout}\n${stderr}`.replace(/^origin=.*$/gm, "").trim();
  expect(code === 0, `${command} ended with ${code}: ${said}`);
  return said;
}

/** Open a disk image and return the app in it. */
async function openImage(file, defer) {
  const mount = mkdtempSync(path.join(tmpdir(), "ams-draft-"));
  const attach = ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, file];
  await until("the disk image opens", () => run("hdiutil", attach, { timeoutMs: 60_000 }), {
    timeoutMs: 60_000,
    everyMs: 3_000,
  });
  defer(`close ${path.basename(file)}`, () => run("hdiutil", ["detach", "-force", mount]));
  const apps = (await say("find", mount, "-maxdepth", "1", "-type", "d", "-name", "*.app"))
    .split("\n")
    .filter(Boolean);
  expect(apps.length === 1, `apps in it: ${apps.join(", ") || "none"}`);
  return apps[0];
}

async function signerOf(app) {
  const lines = (await say("codesign", "--display", "--verbose=4", app)).split("\n");
  const value = (name) => lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1);
  return {
    team: value("TeamIdentifier"),
    id: value("Identifier"),
    developerId: lines.some((line) => line.startsWith("Authority=Developer ID Application:")),
    hardened: lines.some((line) => /^CodeDirectory .*flags=\S*\([^)]*\bruntime\b/.test(line)),
  };
}

async function publicTeam(defer) {
  const response = await fetch(PUBLIC.url, { signal: AbortSignal.timeout(120_000) });
  expect(response.ok, `the public release: HTTP ${response.status}`);
  const content = Buffer.from(await response.arrayBuffer());
  const digest = createHash("sha256").update(content).digest("hex");
  expect(digest === PUBLIC.sha256, `the public release has changed: ${digest}`);
  const file = path.join(mkdtempSync(path.join(tmpdir(), "ams-public-")), "public.dmg");
  writeFileSync(file, content);
  const { team } = await signerOf(await openImage(file, defer));
  expect(/^[A-Z0-9]{10}$/.test(team ?? ""), "the public release names no team");
  return team;
}

await runSuite({
  suite: "macos-files",
  plan,
  allowedSkips,
  timeoutMs: 10 * 60_000,
  async body({ checks, attempt, defer }) {
    expect(process.platform === "darwin", "this test needs macOS");
    const team = await attempt("the team of the public release", () => publicTeam(defer));
    for (const [image, arch] of Object.entries(IMAGES)) {
      const file = path.join(folder, `AMS.Access_${version}_${image}.dmg`);
      const ask = (id, question) => checks.run(`${image}.${id}`, question);
      let app;
      await ask("opens", async () => {
        await say("hdiutil", "verify", file);
        app = await openImage(file, defer);
      });
      if (!app) {
        checks.block(
          Object.keys(QUESTIONS).map((id) => `${image}.${id}`),
          "the disk image did not open"
        );
        continue;
      }
      const program = path.join(app, "Contents/MacOS/ams-access");

      await ask("versions", async () => {
        const wanted = {
          CFBundleIdentifier: "com.ams.access",
          CFBundleShortVersionString: version,
          CFBundleVersion: version,
          LSMinimumSystemVersion: minimumSystemVersion,
          CFBundleExecutable: path.basename(program),
        };
        const seen = {};
        for (const key of Object.keys(wanted)) {
          const plist = path.join(app, "Contents/Info.plist");
          seen[key] = await say("plutil", "-extract", key, "raw", "-o", "-", plist);
        }
        expect(JSON.stringify(seen) === JSON.stringify(wanted), JSON.stringify(seen));
        return seen;
      });
      await ask("architecture", async () => {
        const seen = await say("lipo", "-archs", program);
        expect(seen === arch, `it is for ${seen}`);
        return seen;
      });
      await ask("helper", async () => {
        const helper = "Contents/Resources/helpers/com.ams.access.networkhelper";
        const seen = (await say("lipo", "-archs", path.join(app, helper))).split(/\s+/).sort();
        expect(seen.join(" ") === "arm64 x86_64", `it is for ${seen}`);
        return seen;
      });
      await ask("signature", () =>
        say("codesign", "--verify", "--deep", "--strict", "--verbose=2", app)
      );
      await ask("signer", async () => {
        const seen = await signerOf(app);
        const sameTeam = team !== undefined && seen.team === team;
        const facts = { ...seen, team: undefined, sameTeam };
        const good = sameTeam && seen.id === "com.ams.access" && seen.developerId && seen.hardened;
        expect(good, JSON.stringify(facts));
        return facts;
      });
      await ask("notarized", () =>
        say("codesign", "--verify", "--check-notarization", "-R=notarized", "--verbose=2", app)
      );
      const status = await say("spctl", "--status").catch((error) => error.message);
      if (/disabled/.test(status)) checks.skip(`${image}.gatekeeper`, status);
      else {
        await ask("gatekeeper", async () => {
          const seen = await say("spctl", "--assess", "--type", "execute", "--verbose=4", app);
          expect(/^source=Notarized Developer ID$/m.test(seen), seen);
          return seen;
        });
      }
      await ask("ticket", () => say("xcrun", "stapler", "validate", app));
    }
  },
});
