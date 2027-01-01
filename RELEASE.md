# Releasing AMS Access

## The version

One number, declared once, in `Cargo.toml` under `[workspace.package]`.
Everything else follows it:

- `apps/desktop/src-tauri/tauri.conf.json` **must not declare a version.**
  Tauri's config silently overrides the crate version, which is how the
  workspace sat at `0.1.0` while the installers said `1.1.0` for several
  releases without anyone noticing.
- the three `package.json` files must match.
- the workspace crates' entries in `Cargo.lock` must match. Bump them by text
  edit; never `cargo update`, the lockfile is pinned on purpose.

`pnpm check:versions` enforces all of these and runs in CI.

To cut a release: bump `[workspace.package] version`, run
`node scripts/check-versions.mjs`, fix the manifests it names, commit, then
push a `v<version>` tag.

### 3.1.1 preparation

PR #141 contains the startup animation and 3.1.1 version bump. `CHANGELOG.md`
is the release body used by the tag workflow; prior notes remain available at
their release tags. Merge only after the PR gates pass, then tag the merged
commit `v3.1.1`. The tag workflow creates a draft with platform installers and
checksum manifests. Check every platform job and its artifacts before publishing
the draft. Existing local 3.1.0 installers must be rebuilt to carry 3.1.1 metadata.

## What ships

| Platform | Artifacts                                  | Signed                   |
| -------- | ------------------------------------------ | ------------------------ |
| Windows  | `.msi`, `-setup.exe`, `-offline-setup.exe` | **No**, see below        |
| Linux    | `.deb`, `.rpm`, `.AppImage`                | n/a                      |
| macOS    | `.dmg` (arm64 + Intel)                     | signed **and notarized** |

The offline installer is the `-setup.exe` with Microsoft's whole WebView2 inside
(`scripts/build-offline-installer.mjs`). The build takes the newest one from
Microsoft and checks its signature. Updates never use it: an app installed with
it updates with the normal installer.

Once in-app updates are switched on, a release also has one `.app.tar.gz` for
each Mac processor and `latest.json`. They are for the app itself, not for
people to download.

### Windows is unsigned

There is no code-signing certificate, so:

- SmartScreen shows **"Windows protected your PC"** and hides the Run button
  behind _More info_. This is the only prompt left.
- The app **no longer requests administrator.** `build.rs` manifests it
  `asInvoker`; only `netsh advfirewall` ever needed elevation, and contests do
  not rely on the OS-level network lockdown. `AMS_FIREWALL=1` at build time
  restores both the firewall and a UAC prompt on every launch.

An unsigned executable is, from a candidate's point of view, hard to tell from
malware. That is why the release body publishes SHA-256 sums for every
artifact and tells people to check them. Candidates should be sent the hash
through a channel other than the download link.

No certificate is being bought: that is settled. The Microsoft Store build
avoids the warning entirely, because Microsoft signs it; see
`apps/desktop/msix/README.md`. The signing scaffolding in `release.yml` stays
inert unless secrets appear.

The Store artifact is intentionally separate from the tagged installer
release. Configure the three Partner Center identity secrets in the GitHub
`microsoft-store` environment, run the **Microsoft Store package** workflow,
and upload its `microsoft-store-msix` artifact to the matching Partner Center
product. CI's ordinary `msix-package` artifact uses development identity and
is only for install, launch, and certification-kit smoke tests.

### The API host is not configurable, deliberately

`resolveApiBase()` returns `https://api.amsaccess.com` from its own constant,
that constant is the only origin the release CSP allows, and
`csp-allows-api-base.test.mjs` checks the two agree.

**Do not set `NEXT_PUBLIC_API_URL` in `release.yml`.** Next bakes
`NEXT_PUBLIC_*` at build time and `resolveApiBase()` prefers the environment,
so a repository secret silently overrides all three. That is what shipped in
v2.0.0: a secret predating the move off Cloud Run, a dead host in every
installer, and "Cannot reach the exam server" on a healthy API. Tests missed
it because they run without the secret, and `tauri dev` missed it because
`devCsp` is permissive.

### macOS needs a live Apple agreement

macOS is in the release matrix: two `macos-latest` rows (Apple Silicon, and
Intel cross-compiled on the same runner because GitHub retired the `macos-13`
Intel runners: a job pinned to that label queues 24h and cancels the whole
run, which killed v1.0.3 and v1.0.4).

It was parked for a while because notarization returned `403: A required
agreement is missing or has expired`, and an unnotarized `.dmg` is worse than
none: Gatekeeper refuses to open it, so the candidate cannot run the app at
all. **That 403 is an Apple-account state, not a code problem.** Apple
publishes new Program License Agreement versions periodically and notarization
stops until someone accepts the new one in App Store Connect.

Before tagging a release that includes macOS, check the agreement is live:
it takes one command on any Mac and costs nothing:

```
xcrun notarytool history --apple-id "$APPLE_ID" --team-id "$APPLE_TEAM_ID" --password "$APPLE_PASSWORD"
```

A 403 there means the agreement needs accepting at
<https://developer.apple.com/account> and in App Store Connect, Business,
Agreements. Anything else means notarization will work.

`fail-fast: false` means a blocked Apple account costs a red macOS job rather
than the whole release: the Linux and Windows artifacts still build and
upload.

**The six secrets this needs** are already set on the repository:
`APPLE_CERTIFICATE` (base64 `.p12` holding a **Developer ID Application**
certificate, not "Mac App Distribution", which cannot notarize),
`APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`,
`APPLE_PASSWORD` (an **app-specific** password from appleid.apple.com; the
account password fails with an unhelpful 401) and `APPLE_TEAM_ID`.

`bundle.targets` lists `dmg`/`macOS` and Tauri filters by host, so
`pnpm build:mac-dev` works locally regardless of any of this.

## Who can change a release

A tag makes signed installers that run on every candidate's computer, so little may
change them. In the workflows, checked by `scripts/workflow-rules.test.mjs` in CI:

- Every workflow may only read. Only the jobs `upload` and `updater-manifest` of
  `release.yml` may change a release, and neither runs code of the packages we use.
- Every action is named by its full commit, because its owner can move a tag. To
  take a newer version, look up the commit of the version
  (`gh api repos/actions/checkout/commits/v4.4.0 --jq .sha`), read what changed,
  and replace it everywhere. The test wants the version as a comment beside it.
- Release builds use no cache. What an earlier run left behind cannot get into an
  installer. A build therefore takes some minutes longer than in CI.

The settings of the repository and the organization belong to this as well. They are
the owner's, and the owner has the list. A new job in `ci.yml` has to become a
required check there.

## In-app updates

**The candidate starts every update, and none is possible between the start of
setup and the end of the contest.** The app never changes itself on its own. So
the program that passed the readiness checks is the one that sits the exam. The
app enforces this in Rust, not in the web page.

Only the Windows installers, the Mac app and the AppImage can update
themselves. deb, rpm, Microsoft Store and supervised copies show the download
page. Versions up to 6.0.1 have no updater, so everyone installs the first
version that has one by hand.

### How a release gets its update files

`release.yml` has a last job, **Sign updates and write latest.json**. It runs
only when all four builds passed and the owner has switched it on (below). It
compares the draft with the checksums that this run made, signs the five update
files together with the version number, checks every signature against the public
key inside the app, and uploads `latest.json` last. If anything is missing or
different, there is no `latest.json`, and the app offers the download page
instead.

- Only this job can read the signing key. Builds never need it: not for forks,
  pull requests, the Store or your own computer. Never put
  `createUpdaterArtifacts` in `tauri.conf.json`; it makes every build without the
  key fail.
- Until the owner has done the setup, the job is skipped and a release has the
  same files as before.
- Approve the job **before** you publish the draft. A published release never
  gets a `latest.json` afterwards, and a published release that has one is never
  rebuilt.
- If the job failed, the draft itself is fine. Fix the cause and use **Re-run
  failed jobs** before publishing, or publish without in-app updates.
- `scripts/package-requirements.json` holds what the packages ask of a computer:
  Linux dependencies, the C library of the AppImage, the oldest Windows. A
  build that asks for more fails until that file changes with it. Say it in the
  release notes too: an installed copy may not be able to run the new build.

Going live takes two steps by hand, days before a contest:

1. Publish the draft. Nobody is offered anything yet.
2. Set `AMS_LATEST_CLIENT_VERSION` on the API to the new version. This is the
   switch. Try the update yourself on real computers first.

Raise `AMS_MIN_CLIENT_VERSION` only after the new version has been seen working.

### One-time setup by the owner

In this order. The variable comes last, because it turns the job on.

1. **Make the key** on your own computer, with a long password:

   ```
   npm ci --ignore-scripts --prefix scripts/updater-signer
   scripts/updater-signer/node_modules/.bin/tauri signer generate -w ~/ams-updater.key
   ```

2. **Keep two offline copies** of `ams-updater.key`, for example on two USB
   sticks in two places, with the password stored somewhere else. If the key or
   its password is lost, installed copies can never be updated from inside the
   app again.
3. **Create the environment** `updater-signing` (Settings, Environments): a
   required reviewer, administrators may not bypass the rules, and deployment
   only from tags that match `v*`. For a rebuild started from `main`, allow
   `main` for that one run.
4. **Put the key into that environment**, never into the repository secrets:

   ```
   gh secret set UPDATER_SIGNING_KEY --env updater-signing < ~/ams-updater.key
   gh secret set UPDATER_SIGNING_KEY_PASSWORD --env updater-signing
   ```

   Then delete `~/ams-updater.key` from the computer.

5. **Delete older signing secrets** of the repository (Settings, Secrets and
   variables, Actions). This setup does not use them, and the only key that
   counts is the one in the environment.

6. **Protect the tags** (Settings, Rules): only named people may create, move or
   delete tags that match `v*`.
7. **Turn on immutable releases** (Settings, General, Releases). After
   publishing, neither the files nor the tag can change.
8. **Add the public key**, the content of `ams-updater.key.pub`, to
   `tauri.conf.json` as `plugins.updater.pubkey`, in a pull request.
9. **Switch it on** after that pull request is merged:

   ```
   gh variable set UPDATER_SIGNING_ENABLED --body true
   ```

   With the switch on, a release whose app has no public key stops at once.

### How to stop a bad release

- **Not published yet:** do not publish it. Delete the draft.
- **Published, not offered yet:** leave `AMS_LATEST_CLIENT_VERSION` as it is.
- **Already offered:** set `AMS_LATEST_CLIENT_VERSION` back to the last good
  version. New offers stop at once. Copies that have already updated stay on the
  bad version, because the app never installs a lower number. Release the fix
  under a **higher** number.
- Never replace files of a published release and never use a number twice.
- If the bad version must not sit an exam, raise `AMS_MIN_CLIENT_VERSION` to the
  fixed version, and only after that one works. Everyone below it is refused.

**If the key may have leaked:** remove the variable `UPDATER_SIGNING_ENABLED`,
delete the two environment secrets, and make a new key as above. Copies that
know only the old key have to be reinstalled by hand, so raise
`AMS_MIN_CLIENT_VERSION` once the new version is out.

**To change the key without a leak,** one release must carry the new key and be
signed with the old one. Put the new public key into `tauri.conf.json` and the
old one into `scripts/package-requirements.json` as `previous_updater_pubkey`.
After that release, remove that line and exchange the environment secrets. Wait
until most people have that release: older copies must be reinstalled by hand.

### Builds that are too old

Version skew is also handled server-side. The desktop sends
`X-AMS-Client-Version`; the API refuses anything below its
`AMS_MIN_CLIENT_VERSION` with `426 Upgrade Required` and a download URL, so a
candidate on an old build gets a sentence telling them what to install rather
than a login screen that fails for no stated reason.

## Before tagging

Tag the merge commit on `main`, after its own CI run is finished and green. The
first job of `release.yml`, **Release source gate**, asks GitHub for both and stops
the release otherwise. A green pull request is not enough: the run on `main` counts.

- **CI is still running:** wait, then "Re-run failed jobs" in the release run.
- **A Mac job was cancelled and never got a computer:** GitHub had no free Mac.
  Nothing was tested, so that is not green. Open the CI run, "Re-run failed jobs",
  and repeat it until a Mac comes. Then the same in the release run.
- **A test failed:** read it. If it is a fault, fix it with a pull request and make
  a new tag with a higher version.
- **The commit is not on main:** delete the tag and tag the commit on `main`.
- **A repair is needed during an exam and GitHub has no free Mac:** the gate has no
  switch. The owner decides. First ask whether the last release can be used instead.
  Otherwise the owner takes the missing job out of the gate in a pull request that says
  why, releases, and puts it back the same day.

The Linux app is started and takes whole exams only in the workflow **Linux lab**. It
runs every night on `main`. If something was merged since, start it by hand before you
tag: Actions, Linux lab, "Run workflow". It takes a few hours.

The Rust compiler has a fixed version, so that one tag always builds the same way. To
take a newer one, change it in every workflow and in `tests/linux-e2e/docker/Dockerfile`
in a pull request of its own. A test names the places that were forgotten.

CI runs these on every non-draft PR and on `main`:

- `pnpm test`: guard tests across every package, including the Rust/TypeScript
  readiness-policy parity fixture.
- `cargo test --workspace`, `cargo clippy --workspace -- -D warnings`,
  `cargo fmt --check`.
- **`bundle-smoke`**: a real `tauri build` on Linux, Windows and macOS that
  asserts an installer came out. macOS is included even though it is not
  released: it is the only job that compiles `platform-rs/src/macos/mod.rs`.

That job exists because packaging breakage used to surface only after a tag
was pushed. v1.0.3, v1.0.4 and v1.1.0 all shipped broken that way.
