import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "../../../..");

// Where the app is built, with the context made in place or beforehand.
const APP_BUILD = /\.build\((?:tauri::generate_context!\(\)|context)\)/;

const read = (relative) => readFile(path.join(repoRoot, relative), "utf8");

test("Windows executable rebuilds its embedded icon when the artwork changes", async () => {
  const build = await read("apps/desktop/src-tauri/build.rs");
  assert.match(build, /cargo:rerun-if-changed=icons\/icon\.ico/);
  assert.match(build, /\.window_icon_path\("icons\/icon\.ico"\)/);
});

test("no release can contain the end-to-end test feature", async () => {
  const [build, manifest, ...workflows] = await Promise.all(
    [
      "apps/desktop/src-tauri/build.rs",
      "apps/desktop/src-tauri/Cargo.toml",
      ".github/workflows/release.yml",
      ".github/workflows/store-release.yml",
    ].map(read)
  );
  assert.match(build, /fn main\(\) \{\s*refuse_webdriver_in_a_release\(\);/);
  assert.match(manifest, /^webdriver = \[\]$/m);
  assert.doesNotMatch(manifest, /^default = .*webdriver/m);
  for (const workflow of workflows) {
    const buildJob = workflow.slice(0, workflow.indexOf("pnpm tauri build"));
    assert.match(buildJob, /^    env:\n(?: {6}.*\n)* {6}AMS_RELEASE_BUILD: "1"$/m);
    assert.doesNotMatch(workflow, /webdriver/);
  }
});

test("a Store package has no updater of its own", async () => {
  const [manifest, ci, store] = await Promise.all(
    [
      "apps/desktop/src-tauri/Cargo.toml",
      ".github/workflows/ci.yml",
      ".github/workflows/store-release.yml",
    ].map(read)
  );
  assert.match(manifest, /^default = \["updater"\]$/m);
  assert.match(manifest, /^tauri-plugin-updater = \{[^}]*optional = true/m);
  for (const workflow of [ci.slice(ci.indexOf("\n  msix:\n")), store]) {
    const build = workflow.match(/run: pnpm tauri build .*/)?.[0];
    assert.match(
      build ?? "",
      / --config src-tauri\/tauri\.store\.conf\.json -- --no-default-features$/
    );
  }
});

test("release lockdown adds the native reviewed relay in every platform branch", async () => {
  const setup = "apps/web/src/app/session/onboarding";
  const [desktop, linux, allowlist, macos, ...entry] = await Promise.all([
    read("apps/desktop/src-tauri/src/lib.rs"),
    read("apps/desktop/src-tauri/src/linux_allowlist.rs"),
    read("apps/desktop/src-tauri/src/network_allowlist.rs"),
    read("packages/platform-rs/src/macos/allowlist.rs"),
    read(`${setup}/page.tsx`),
    read(`${setup}/entry-network.ts`),
    read(`${setup}/practice-finish.ts`),
  ]);
  const onboarding = entry.join("\n");
  assert.match(desktop, /^mod network_allowlist;/m);
  const enable = desktop.slice(
    desktop.indexOf("async fn enable_network_lockdown("),
    desktop.indexOf("/// Parse `nameserver <ip>`")
  );
  const starts = [
    '#[cfg(target_os = "macos")]',
    '#[cfg(target_os = "windows")]',
    '#[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]',
  ].map((start) => enable.indexOf(start));
  assert.ok(starts.every((start, i) => start > (starts[i - 1] ?? 0)));
  const branches = [0, ...starts].map((start, i) => enable.slice(start, starts[i]));
  // On Linux the addresses are put together where the rules are kept in force.
  assert.match(branches[0], /linux_allowlist::start\(allowed_domains, /);
  assert.match(linux, /^use crate::network_allowlist::\{with_reviewed_voice_relay,/m);
  assert.match(linux.split("#[cfg(test)]")[0], /let ips = with_reviewed_voice_relay\(/);
  for (const branch of branches.slice(1)) {
    assert.match(branch, /network_allowlist::with_reviewed_voice_relay\(/);
  }
  assert.match(allowlist, /const REVIEWED_VOICE_RELAY_IP: &str = "43\.204\.79\.244";/);
  assert.doesNotMatch(allowlist, /std::env|ToSocketAddrs|serde/);
  // Initial entry, practice, retries, and approved resumes use this one native
  // command. JS supplies only the strict API host, never server-supplied ICE.
  assert.equal((onboarding.match(/"enable_network_lockdown"/g) ?? []).length, 2);
  assert.equal(
    (onboarding.match(/allowedDomains: \[getNetworkLockdownAllowlistHost\(\)\]/g) ?? []).length,
    2
  );
  assert.match(macos, /let next = merged\(&live\.ips, fresh\);/);
});

test("Windows installers and Store tiles use the shared icon assets", async () => {
  const config = JSON.parse(await read("apps/desktop/src-tauri/tauri.conf.json"));
  const icon = "icons/icon.ico";
  assert.ok(config.bundle.icon.includes(icon));
  assert.equal(config.bundle.windows.nsis.installerIcon, icon);
  assert.equal(config.bundle.windows.nsis.uninstallerIcon, icon);
  for (const file of config.bundle.icon) {
    assert.ok((await readFile(path.join(repoRoot, "apps/desktop/src-tauri", file))).length);
  }
  const manifest = await read("apps/desktop/msix/AppxManifest.xml");
  const staging = await read("apps/desktop/msix/build-msix.ps1");
  for (const [, logo] of manifest.matchAll(/Assets\\([^"<]+\.png)/g)) {
    assert.ok((await readFile(path.join(repoRoot, "apps/desktop/src-tauri/icons", logo))).length);
    assert.ok(staging.includes(`"${logo}"`), `${logo} must be staged into the MSIX`);
  }
});

test("WebView2 browser shortcuts are off in the exam window", async () => {
  const config = JSON.parse(await read("apps/desktop/src-tauri/tauri.conf.json"));
  assert.equal(config.app.windows.length, 1);
  // Print (which can save a PDF), reload, find in page, downloads and caret
  // browsing. The page still receives every key press; editing keys still work.
  assert.equal(config.app.windows[0].browserAcceleratorKeys, false);
  assert.ok(!config.app.windows[0].zoomHotkeysEnabled);
});

test("both Windows uninstallers put the computer back before the app is gone", async () => {
  const root = "apps/desktop/src-tauri";
  const { windows } = JSON.parse(await read(`${root}/tauri.conf.json`)).bundle;
  const nsis = await read(`${root}/${windows.nsis.installerHooks}`);
  const msi = await read(`${root}/${windows.wix.fragmentPaths[0]}`);
  const platform = await read("packages/platform-rs/src/windows/mod.rs");
  const [, argument] = platform.match(/RESTORE_MARKER: &str = "([^"]+)"/);

  // Closed first: a running copy holds the lock and nothing would be restored.
  const steps = ["NSIS_HOOK_PREUNINSTALL", "$UpdateMode <> 1", "CheckIfAppIsRunning", argument];
  const places = steps.map((step) => nsis.lastIndexOf(step));
  assert.deepEqual(
    places,
    places.toSorted((a, b) => a - b)
  );
  assert.ok(places[0] > 0);
  assert.match(nsis, /nsExec::Exec \/TIMEOUT=/);

  assert.deepEqual(windows.wix.componentGroupRefs, ["RestoreComputer"]);
  assert.match(msi, /<ComponentGroup Id="RestoreComputer" \/>/);
  assert.ok(msi.includes(`ExeCommand="${argument}"`));
  assert.match(msi, /Impersonate="no" Return="ignore"/);
  assert.match(
    msi,
    /Before="RemoveFiles"><!\[CDATA\[REMOVE="ALL" AND NOT UPGRADINGPRODUCTCODE\]\]>/
  );

  // Before the question for administrator rights and before any window.
  const desktop = await read(`${root}/src/lib.rs`);
  const restore = desktop.indexOf("restore_before_removal()");
  assert.ok(restore > 0 && restore < desktop.indexOf("windows::relaunch_as_admin() {"));
});

test("WebView2 does not offer what somebody typed here before", async () => {
  const config = JSON.parse(await read("apps/desktop/src-tauri/tauri.conf.json"));
  assert.equal(config.app.windows[0].generalAutofillEnabled, false);
});

test("Windows refuses a missing or debuggable WebView2 before the window is created", async () => {
  const desktop = await read("apps/desktop/src-tauri/src/lib.rs");
  const start = desktop.slice(desktop.search(APP_BUILD));
  const check = start.indexOf("webview_refusal()");
  assert.ok(check > 0 && check < start.indexOf("app.run("));
  assert.match(
    start.slice(check, start.indexOf("app.run(")),
    /instance::show_startup_message\(&refusal\);\s*return;/
  );
  const refusal = desktop.slice(
    desktop.indexOf("fn webview_refusal()"),
    desktop.indexOf("const BLOCK_NATIVE_CONTEXT_MENU")
  );
  assert.match(refusal, /tauri::webview_version\(\)/);
  assert.match(refusal, /windows::debugging_policy\(\)/);
});

test("a Windows sign-out or restart gets the short shutdown plan", async () => {
  const desktop = await read("apps/desktop/src-tauri/src/lib.rs");
  const shutdown = desktop.slice(
    desktop.indexOf("fn exit_reason()"),
    desktop.indexOf("const BLOCK_NATIVE_CONTEXT_MENU")
  );
  assert.match(shutdown, /windows::session_is_ending\(\)/);
  assert.match(shutdown, /drain_on_exit\(plan\.event_drain\)/);
  assert.match(shutdown, /flush_spool_on_exit\(EVENT_STORE\.get\(\), plan\.spool_upload\)/);
  // Input comes back first, and a build that may own firewall rules always
  // tries to remove them.
  assert.ok(shutdown.indexOf("close_desktop_on_exit()") < shutdown.indexOf("drain_on_exit("));
  assert.match(
    shutdown,
    /Reason::AppExit \|\| windows_firewall::recovery_needed\(WANTS_FIREWALL\)/
  );
});

test("Windows restricted-process handling is detection-only", async () => {
  const [windows, desktop, resolveModal] = await Promise.all([
    read("packages/platform-rs/src/windows/mod.rs"),
    read("apps/desktop/src-tauri/src/lib.rs"),
    read("apps/web/src/app/home/components/ResolveModal.tsx"),
  ]);

  assert.doesNotMatch(windows, /hidden_command\("taskkill"\)/);
  assert.doesNotMatch(windows, /Command::new\("taskkill"\)/);
  assert.doesNotMatch(desktop, /close_restricted_apps/);
  assert.doesNotMatch(resolveModal, /Close all restricted apps automatically/);
  assert.match(resolveModal, /close each app completely/i);
});

test("MSIX keeps proctor lockdown but does not write virtualized Windows policies", async () => {
  const [windows, desktop, watch, manifest, hookLifecycle, keyboardPolicy] = await Promise.all([
    read("packages/platform-rs/src/windows/mod.rs"),
    read("apps/desktop/src-tauri/src/lib.rs"),
    read("apps/desktop/src-tauri/src/windows_watch.rs"),
    read("apps/desktop/msix/AppxManifest.xml"),
    read("packages/platform-rs/src/windows/hook_lifecycle.rs"),
    read("packages/platform-rs/src/windows/keyboard_policy.rs"),
  ]);

  assert.match(
    windows,
    /let registry = if is_packaged\(\) \{\s*RegistryLockdown::packaged\(\)\s*\} else \{\s*match registry_recovery::engage\(is_elevated\(\)\)/s
  );
  const recovery = windows.slice(
    windows.indexOf("pub fn recover_registry_if_crashed()"),
    windows.indexOf("pub fn desktop_recovery_pending()")
  );
  assert.match(recovery, /if is_packaged\(\) \{\s*return Ok\(\(\)\);/s);
  assert.match(recovery, /registry_recovery::restore\(\)/);
  assert.doesNotMatch(
    windows,
    /reg_delete_value|apply_registry_policies|set_game_bar_enabled|set_touchpad_gestures_enabled/
  );
  assert.match(windows, /SetWindowsHookExW/);
  assert.match(windows, /let installed = session\.ready\(\) && spawn_hook_watchdog/);
  assert.match(
    hookLifecycle,
    /pub fn ready\(&self\) -> bool \{\s*self\.active\.load\(Ordering::SeqCst\)\s*&& self\.alive\.load\(Ordering::SeqCst\)\s*&& self\.installed\.load\(Ordering::SeqCst\)/
  );
  assert.match(keyboardPolicy, /Alt\+Tab/);
  assert.match(keyboardPolicy, /Win\+D chord/);
  assert.match(keyboardPolicy, /if key_up && \(vk == VK_LWIN \|\| vk == VK_RWIN\)/);
  assert.match(desktop, /set_always_on_top\(true\)/);
  assert.match(desktop, /set_fullscreen\(true\)/);
  assert.match(desktop, /apply_capture_protection/);
  assert.match(watch, /spawn_virtual_desktop_guard/);
  assert.match(desktop, /is_lockdown_engaged/);

  assert.match(manifest, /<rescap:Capability Name="runFullTrust"\s*\/>/);
  assert.match(manifest, /<DeviceCapability Name="webcam"\s*\/>/);
  assert.match(manifest, /<DeviceCapability Name="microphone"\s*\/>/);
  assert.doesNotMatch(manifest, /unvirtualizedResources/);
  assert.doesNotMatch(manifest, /RegistryWriteVirtualization/);
});

test("Windows owns startup and teardown before recovering shared settings", async () => {
  const desktop = await read("apps/desktop/src-tauri/src/lib.rs");
  const startup = desktop.slice(desktop.indexOf("pub fn run()"));
  const owner = startup.indexOf("let _windows_instance");
  const recover = startup.indexOf("platform_rs::windows::recover_registry_if_crashed()");
  const builder = startup.indexOf("tauri::Builder::default()");
  assert.ok(startup.indexOf("platform_rs::windows::relaunch_as_admin()") < owner);
  assert.ok(owner > 0 && recover > owner && builder > recover);
  const ownedStartup = startup.slice(owner, builder);
  assert.match(ownedStartup, /instance::acquire\(wait\)/);
  assert.match(ownedStartup, /show_startup_error\(&error\);\s*return;/);
  const recovery = ownedStartup.slice(
    ownedStartup.indexOf("recover_registry_if_crashed"),
    ownedStartup.indexOf('#[cfg(target_os = "macos")]')
  );
  assert.match(recovery, /disable_network_lockdown\(\)/);
  assert.doesNotMatch(recovery, /thread::spawn/);
});

test("Windows restore failure stays visible and retry uses the journal", async () => {
  const desktop = await read("apps/desktop/src-tauri/src/lib.rs");
  const status = desktop.slice(
    desktop.indexOf("fn lockdown_restore_status()"),
    desktop.indexOf("fn get_lockdown_restore_status()")
  );
  assert.match(status, /cfg\(target_os = "windows"\)[\s\S]*?desktop_recovery_pending\(\)/);
  assert.match(
    status,
    /desktop_recovery_pending\(\)\s*\|\| windows_firewall::recovery_pending\(\)/
  );
  const retry = desktop.slice(
    desktop.indexOf("async fn retry_lockdown_restore("),
    desktop.indexOf("async fn check_network_stability(")
  );
  const windowsRetry = retry.slice(
    retry.indexOf('#[cfg(target_os = "windows")]'),
    retry.indexOf('#[cfg(target_os = "linux")]')
  );
  assert.match(windowsRetry, /if !LOCKDOWN_ENGAGED\.load\(Ordering::SeqCst\)/);
  assert.match(
    windowsRetry,
    /let desktop = owner\.stop\(&mut DesktopOperations::new\(app, false\)\);/
  );
  assert.match(
    windowsRetry,
    /let network = if windows_firewall::recovery_needed\(WANTS_FIREWALL\)/
  );
  assert.match(windowsRetry, /windows_firewall::disable_blocking\(\)\.map\(\|_\| \(\)\)/);
  assert.match(windowsRetry, /combine_cleanup\(desktop, network\)/);
  assert.match(windowsRetry, /lockdown_lifecycle::combine_cleanup\(desktop, network\)\?;/);
  assert.match(
    desktop,
    /cfg\(target_os = "windows"\)\]\s*let protected = \{\s*let status = platform_rs::windows::lock_desktop_with_status\(\)\?/
  );
  const release = desktop.slice(
    desktop.indexOf("fn release_native_desktop()"),
    desktop.indexOf("async fn engage_desktop(")
  );
  assert.match(release, /windows::desktop_recovery_pending\(\)[\s\S]*?return Err/);
});

test("unelevated Windows entry records what was not applied without waiving keyboard protection", async () => {
  const [windows, desktop, registry, normalUser] = await Promise.all([
    read("packages/platform-rs/src/windows/mod.rs"),
    read("apps/desktop/src-tauri/src/lib.rs"),
    read("packages/platform-rs/src/windows/registry_recovery.rs"),
    read("packages/platform-rs/src/windows/registry_normal_user.rs"),
  ]);
  const engage = desktop.slice(
    desktop.indexOf("impl lockdown_lifecycle::Operations for DesktopOperations"),
    desktop.indexOf("async fn lock_desktop(")
  );
  assert.match(engage, /lock_desktop_with_status\(\)\?/);
  assert.match(
    engage,
    /status\.registry\.advice\(\)[\s\S]*?record_proctoring_event\([\s\S]*?"registry_lockdown_advisory"/
  );
  assert.match(engage, /"registry_status": status\.registry\.status/);
  assert.match(engage, /if !protected \{\s*if self\.require_keyboard \{\s*return Err/);
  assert.match(windows, /keyboard_active: enable_keyboard_intercept\(\)\.active/);
  const privilege = registry.slice(
    registry.indexOf("fn engage_for_privilege_with("),
    registry.indexOf("fn engage_with(")
  );
  assert.match(privilege, /if elevated \{\s*engage_with\(registry, storage\)\?/);
  assert.match(privilege, /else \{\s*registry_normal_user::engage\(registry, storage\)/);
  // An earlier exam is undone, and the values are written down, before the first change.
  assert.match(
    normalUser,
    /match try_restore\(registry, storage\) \{\s*Ok\(_\) => [\s\S]*?storage\.publish\([\s\S]*?apply\(registry, entry\)/
  );
  // Left undone is only what Windows keeps to administrators; its values are still written down.
  assert.match(
    normalUser,
    /Err\(unfinished\) => Ok\(unfinished\.for_administrator\.ok_or\(unfinished\.error\)\?\)/
  );
});

test("Windows capture affinity outcomes are recorded and remain advisory", async () => {
  const [engine, desktop, watch, stage] = await Promise.all([
    read("packages/platform-rs/src/windows/capture_protection.rs"),
    read("apps/desktop/src-tauri/src/lib.rs"),
    read("apps/desktop/src-tauri/src/windows_watch.rs"),
    read("apps/web/src/app/session/onboarding/components/stages/Stage4_EnvironmentValidation.tsx"),
  ]);
  assert.match(engine, /fn exclusion_accepted_does_not_try_monitor/);
  assert.match(engine, /fn exclusion_failure_uses_monitor_fallback/);
  assert.match(engine, /fn both_requests_fail_with_both_reasons/);
  assert.match(engine, /Windows 10 before 2004 may use monitor behavior/);
  assert.match(desktop, /windows_watch::start_windows_monitors\(&app, state\.generation\)/);
  const monitors = watch.slice(watch.indexOf("fn start_windows_monitors("));
  assert.match(monitors, /request_windows_capture_protection\(app, "monitor_start"\)/);
  assert.doesNotMatch(monitors, /platform_rs::windows::apply_capture_protection/);
  const request = desktop.slice(
    desktop.indexOf("fn request_windows_capture_protection("),
    desktop.indexOf("fn set_escape_blocked(")
  );
  assert.match(
    request,
    /record_proctoring_event\([\s\S]*?"capture_advisory"[\s\S]*?"source": "capture_advisory"/
  );
  assert.match(request, /Exam window unavailable/);
  assert.match(request, /Exam window handle unavailable/);
  assert.match(stage, /status === "monitor_fallback"/);
  assert.match(stage, /capture\?\.status === "exclusion" \? "pass" : "warn"/);
});

test("Windows firewall installation is scoped, validated and serialized with cleanup", async () => {
  const [windows, desktop, rules, policy] = await Promise.all([
    read("packages/platform-rs/src/windows/mod.rs"),
    read("apps/desktop/src-tauri/src/lib.rs"),
    read("packages/platform-rs/src/windows/firewall_com.rs"),
    read("packages/platform-rs/src/windows/firewall_policy.rs"),
  ]);
  const enable = windows.slice(
    windows.indexOf("pub fn enable_network_lockdown("),
    windows.indexOf("mod firewall_policy;")
  );
  const install = enable.indexOf("firewall_policy::replace(");
  assert.ok(install >= 0);
  for (const preflight of ["firewall_policy::plan(allowed_ips)", ".revalidate_layout()"]) {
    const position = enable.indexOf(preflight);
    assert.ok(position >= 0 && position < install);
  }
  assert.match(enable, /\[\(native\.as_str\(\), ""\), \(browser\.as_str\(\), "_WEBVIEW2"\)\]/);
  assert.match(enable, /NETWORK_GATE\s*\.enter\(\)/);
  assert.ok(enable.indexOf("NETWORK_GATE") < install);
  // One change at a time, and the old rules go only after the new ones are in.
  assert.match(enable, /firewall_com::bounded\(&FIREWALL_TURN, limit,/);
  assert.match(rules, /SetApplicationName\(/);
  assert.match(rules, /SetRemoteAddresses\(/);
  const replace = policy.slice(policy.indexOf("pub(super) fn replace("));
  const [added, committed, oldGone] = [
    "add(plan, programs, rules, set)",
    "commit()",
    "!set.contains(name)",
  ].map((step) => replace.indexOf(step));
  assert.ok(added >= 0 && added < committed && committed < oldGone);
  const disable = windows.slice(
    windows.indexOf("pub fn disable_network_lockdown()"),
    windows.indexOf("fn disable_network_lockdown_unlocked()")
  );
  assert.match(disable, /NETWORK_GATE\.lock\(\)/);
  assert.match(disable, /pub fn close_network_lockdown_on_exit\(\)[\s\S]*?NETWORK_GATE\.close\(\)/);
  assert.doesNotMatch(enable, /set.*firewallpolicy|outbound.*block/i);
  assert.match(
    desktop,
    /cfg\(target_os = "windows"\)\]\s*\{\s*(?:\/\/.*\s*)*if !WANTS_FIREWALL \{\s*return Ok\(false\);/
  );
});

test("Windows shutdown closes native gates without waiting on UI-owned lifecycle locks", async () => {
  const [windows, desktop] = await Promise.all([
    read("packages/platform-rs/src/windows/mod.rs"),
    read("apps/desktop/src-tauri/src/lib.rs"),
  ]);
  const entry = windows.slice(
    windows.indexOf("pub fn lock_desktop_with_status()"),
    windows.indexOf("pub fn unlock_desktop()")
  );
  assert.match(entry, /DESKTOP_GATE\s*\.enter\(\)/);
  assert.ok(entry.indexOf("DESKTOP_GATE") < entry.indexOf("registry_recovery::engage("));
  const probe = windows.slice(
    windows.indexOf("pub fn enable_keyboard_intercept()"),
    windows.indexOf("fn keyboard_intercept_result(")
  );
  assert.ok(probe.indexOf("HOOK_OPERATION") >= 0);
  assert.ok(probe.indexOf("HOOK_OPERATION") < probe.indexOf("DESKTOP_GATE.is_closed()"));
  assert.ok(probe.indexOf("DESKTOP_GATE.is_closed()") < probe.indexOf("spawn_hook_thread("));
  const shutdown = desktop.slice(
    desktop.indexOf("fn finish_shutdown()"),
    desktop.indexOf("const BLOCK_NATIVE_CONTEXT_MENU")
  );
  const destroyed = desktop.slice(desktop.indexOf(".on_window_event("), desktop.search(APP_BUILD));
  for (const callback of [shutdown, destroyed]) {
    assert.match(callback, /windows::close_desktop_on_exit\(\)/);
    assert.match(callback, /windows::close_network_lockdown_on_exit\(\)/);
    assert.doesNotMatch(callback, /lockdown_lifecycle\(\)|windows_firewall::disable_blocking/);
  }
});

test("Windows hook diagnostics only read evidence and stay unavailable elsewhere", async () => {
  const desktop = await read("apps/desktop/src-tauri/src/lib.rs");
  const command = desktop.slice(
    desktop.indexOf("fn get_windows_hook_diagnostics()"),
    desktop.indexOf("fn apply_capture_protection(")
  );
  assert.match(command, /keyboard_hook_delivery_diagnostics\(\)/);
  assert.match(command, /cfg\(not\(target_os = "windows"\)\)[\s\S]*?None/);
  assert.doesNotMatch(command, /enable_keyboard_intercept|SendInput|SetWindowsHookExW/);
  assert.match(desktop, /get_windows_hook_diagnostics,\s*set_escape_blocked/);
});

test("CI installs, launches, and certification-checks the MSIX", async () => {
  const ci = await read(".github/workflows/ci.yml");
  assert.match(ci, /build-msix\.ps1 -SelfSign/);
  assert.match(
    ci,
    /Import-Certificate -FilePath \$cer -CertStoreLocation Cert:\\LocalMachine\\TrustedPeople[\s\S]*?Add-AppxPackage/
  );
  assert.doesNotMatch(ci, /Import-Certificate[^\n]*Cert:\\CurrentUser\\TrustedPeople/);
  assert.match(ci, /Add-AppxPackage/);
  assert.match(ci, /Start-Process "shell:AppsFolder/);
  assert.match(ci, /appcert test -appxpackagepath/);
});

// MAC-04: failure must return before the helper removal script can run.
test("macOS helper uninstall keeps the recovery helper until firewall cleanup succeeds", async () => {
  const source = await read("packages/platform-rs/src/macos/mod.rs");
  const uninstall = source.slice(source.indexOf("pub fn uninstall_network_helper()"));
  assert.match(uninstall, /disable_network_lockdown\(\)\?;/);
  assert.ok(uninstall.indexOf("disable_network_lockdown()?;") < uninstall.indexOf("let script"));
});

// A helper that rejects the app's number is reinstalled at once: with the app
// ahead of the helper it ships, setup would ask for the password every time.
test("the app and the helper it ships agree on the protocol number", async () => {
  const helper = await read("packages/network-helper/src/helper.rs");
  for (const os of ["macos", "linux"]) {
    const app = await read(`packages/platform-rs/src/${os}/mod.rs`);
    const needed = app.match(/const HELPER_PROTOCOL: u32 = (\d+);/)?.[1];
    assert.ok(needed);
    const own = new RegExp(`target_os = "${os}"\\)\\]\nconst PROTOCOL: u32 = (\\d+);`);
    assert.equal(helper.match(own)?.[1], needed, os);
  }
  const held = /const HELD_BY_ANOTHER_APP: &str = "(\w+)";/;
  const linux = await read("packages/platform-rs/src/linux/mod.rs");
  assert.ok(helper.match(held));
  assert.equal(linux.match(held)?.[1], helper.match(held)[1]);
});

// wry turns page fullscreen on for every web view, after it has read our
// configuration. Undone any earlier than the build, the switch comes back on.
test("macOS switches page fullscreen off once the exam web view is built", async () => {
  const source = await read("apps/desktop/src-tauri/src/lib.rs");
  const setup = source.slice(source.indexOf("tauri::WebviewWindowBuilder::from_config("));
  const built = setup.indexOf(".build()?;");
  const disabled = setup.indexOf("disable_page_fullscreen(&web_preferences);");
  const next = setup.indexOf("follow_display_changes(");
  assert.ok(built > 0 && built < disabled && disabled < next);
  const body = source.slice(source.indexOf("fn disable_page_fullscreen("));
  assert.match(body, /setElementFullscreenEnabled\(false\)/);
  assert.match(body, /_setFullScreenEnabled: false/);
});

// tauri's own restart starts the new copy while this one holds the instance
// lock, and in the background. The page also needs the error: quitting with
// nothing arranged to reopen would strand the candidate.
test("macOS relaunch arranges the reopening before it quits", async () => {
  const source = await read("apps/desktop/src-tauri/src/lib.rs");
  const command = source.slice(source.indexOf("fn relaunch_app("));
  const mac = command.slice(0, command.indexOf('#[cfg(not(target_os = "macos"))]'));
  const arranged = mac.search(/reopen_after_exit\(\)\s*\.map_err\([^\n]+\)\?;/);
  assert.ok(arranged > 0 && arranged < mac.indexOf("app.exit(0);"));
  assert.doesNotMatch(mac, /restart/);
});

// Whoever holds the lockdown lock asks the main thread about the window and
// waits for the answer. A command without `async` runs on the main thread, so
// waiting for that lock there would freeze an exam at its start or its end.
test("commands on the main thread never wait for the lockdown lock", async () => {
  const files = ["lib.rs", "face_check.rs"].map((name) =>
    read(`apps/desktop/src-tauri/src/${name}`)
  );
  const source = (await Promise.all(files)).join("\n");
  const commands = [...source.matchAll(/#\[tauri::command\]\n(?:pub(?:\(crate\))? )?fn (\w+)/g)];
  assert.ok(commands.some(([, name]) => name === "quit_macos_when_idle"));
  assert.ok(commands.some(([, name]) => name === "verify_face_model_assets"));
  for (const { index, 1: name } of commands) {
    const body = source.slice(index, source.indexOf("\n}\n", index));
    assert.doesNotMatch(body, /lockdown_lifecycle\(\)\s*\.lock\(\)/, name);
    // The restore holds the saved settings for up to 18 s, and this asks for them.
    assert.doesNotMatch(body, /[^_]lockdown_restore_status\(\)|protections_active\(\)/, name);
  }
});

// A Mac on which no app has installed a helper yet may lack the folder, and
// `install` fails on a missing one.
test("macOS helper install creates its folder before it copies the helper", async () => {
  const source = await read("packages/platform-rs/src/macos/mod.rs");
  const install = source.slice(source.indexOf("pub fn install_network_helper("));
  const script = install.match(/do shell script "[^\n]+with administrator privileges/)?.[0] ?? "";
  const made = script.search(
    /\/bin\/mkdir -p [^&]*(?:& [^&]*)?& " \/Library\/PrivilegedHelperTools /
  );
  assert.ok(made >= 0 && made < script.indexOf("/usr/bin/install "));
  assert.match(source, /HELPER_BINARY_DEST: &str = "\/Library\/PrivilegedHelperTools\//);
});

// The platform trust policy must never become an accept-invalid fallback.
test("the picture of the face check stays in memory", async () => {
  const native = await read("apps/desktop/src-tauri/src/face_check.rs");
  const start = native.indexOf("async fn save_face_image(");
  assert.ok(start > 0);
  const command = native.slice(start, native.indexOf("\n}\n", start));
  assert.match(command, /face_capture_saved/);
  assert.doesNotMatch(command, /fs::|File::|OpenOptions/);
});

test("native HTTPS shares platform trust and preserves certificate and hostname verification", async () => {
  const source = await read("apps/desktop/src-tauri/src/lib.rs");
  assert.doesNotMatch(source, /tls_certs_only|danger_accept_invalid|PINNED_ROOTS_PEM/);
  assert.match(
    source,
    /fn platform_http_client_builder\(\) -> reqwest::ClientBuilder \{\s*reqwest::Client::builder\(\)\s*\}/
  );
  assert.equal((source.match(/reqwest::Client::builder\(\)/g) ?? []).length, 1);
  // The definition plus every native client: the event uploader, its bounded
  // flush before a disarm, the readiness report and the reachability probe.
  // A new client must be counted here, so none is built around the platform
  // trust policy.
  assert.equal((source.match(/platform_http_client_builder\(\)/g) ?? []).length, 5);
});
