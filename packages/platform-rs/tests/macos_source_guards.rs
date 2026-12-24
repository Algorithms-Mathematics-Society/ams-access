//! AppKit code cannot run here, so these read the source for the few orderings
//! that a Mac fault turned on. Each guard names the fault it stands for.

const KIOSK_WINDOW: &str = include_str!("../src/macos/kiosk_window.rs");
const DISPLAYS: &str = include_str!("../src/macos/displays.rs");

/// The text of a top-level function, up to its closing brace in column 0.
fn function(source: &str, name: &str) -> String {
    // A Windows checkout may have CRLF line ends.
    let source = source.replace("\r\n", "\n");
    let start = source
        .find(&format!("fn {name}("))
        .unwrap_or_else(|| panic!("{name} is gone; update this guard"));
    let end = source[start..].find("\n}\n").expect("closing brace");
    source[start..start + end].to_string()
}

fn position(text: &str, needle: &str) -> usize {
    text.find(needle)
        .unwrap_or_else(|| panic!("missing `{needle}`"))
}

/// A release while the main thread was busy dropped the saved window state
/// with the cancelled job, and the next exam saved the pinned state as the
/// original one.
#[test]
fn saved_window_state_is_taken_inside_the_main_thread_job() {
    for (name, take) in [
        ("restore_kiosk_window", "lock(&WINDOW).take()"),
        ("restore_kiosk_presentation", "lock(&PRESENTATION).take()"),
    ] {
        let body = function(KIOSK_WINDOW, name);
        assert!(
            position(&body, "on_main(") < position(&body, take),
            "{name} takes the saved state before the main thread runs"
        );
    }
}

/// Unplugging the display the exam covered left the window on no screen:
/// AppKit does not move a window that is not movable, and nothing here did.
/// It must also work before the lockdown, when setup asks for the unplugging.
#[test]
fn every_display_change_refits_the_window_even_before_the_lockdown() {
    let callback = function(DISPLAYS, "on_reconfigure");
    assert!(position(&callback, "refit_soon()") < position(&callback, "MONITORING.load"));
    let desktop = include_str!("../../../apps/desktop/src-tauri/src/lib.rs");
    assert!(desktop.contains("follow_display_changes(window.ns_window()?"));
    assert!(desktop.contains("follow_display_changes(0)"));
    // Leaving simple fullscreen restores a frame that may be off every screen.
    assert!(desktop.contains("main_window_moved()"));
}

/// A registration that timed out was cancelled but stayed marked as done, so
/// no display change was seen again until the app was restarted.
#[test]
fn only_a_display_registration_that_ran_is_marked_as_done() {
    let body = function(DISPLAYS, "register");
    assert!(position(&body, "on_main(") < position(&body, "REGISTERED.swap(true"));
}

/// Switching Accessibility off while the tap is live stops the keyboard for
/// the whole Mac on recent releases, and the watchdog kept trying to enable
/// the tap again. Runs the real watchdog against fake native calls.
#[test]
fn a_tap_without_accessibility_is_removed_and_comes_back_with_it() {
    let source = include_str!("../src/macos/mod.rs");
    let functions: String = [
        "start_tap_watchdog",
        "reinstall_tap_when_trusted",
        "release_tap",
    ]
    .iter()
    .map(|name| format!("{}\n}}\n", function(source, name)))
    .collect();
    let program = include_str!("fixtures/tap_revocation.rs.in").replace("// FUNCTIONS", &functions);
    let directory = std::env::temp_dir().join(format!("ams-tap-{}", std::process::id()));
    std::fs::create_dir(&directory).unwrap();
    let input = directory.join("tap.rs");
    let binary = directory.join(if cfg!(windows) { "tap.exe" } else { "tap" });
    std::fs::write(&input, program).unwrap();
    let compiled =
        std::process::Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .args(["--edition=2021", "-o"])
            .args([&binary, &input])
            .output()
            .unwrap();
    let ran = compiled
        .status
        .success()
        .then(|| std::process::Command::new(&binary).output().unwrap());
    std::fs::remove_dir_all(&directory).unwrap();
    let ran = ran.unwrap_or_else(|| panic!("{}", String::from_utf8_lossy(&compiled.stderr)));
    assert!(
        ran.status.success(),
        "{}",
        String::from_utf8_lossy(&ran.stderr)
    );
}

/// A damaged snapshot refused every exam, and Restore could not clear it.
#[test]
fn a_damaged_snapshot_is_set_aside_except_by_the_watchdog() {
    let source = include_str!("../src/macos/system_settings.rs");
    assert!(function(source, "load").contains("ErrorKind::InvalidData"));
    let restore = function(source, "restore_guarded");
    let owner_check = position(&restore, "!matches!(guard, Guard::OwnedBy { .. })");
    assert!(owner_check < position(&restore, "set_aside(&path)"));
}

/// These need AppKit or a real keyboard to run, so what is kept here is that they
/// are still wired up.
#[test]
fn the_app_setup_and_the_tap_witness_are_used() {
    let tap = include_str!("../src/macos/mod.rs");
    let enable = function(tap, "enable_keyboard_intercept");
    assert!(enable.contains("watch_tap_keys(generation)"));
    let callback = function(tap, "kb_tap_callback");
    assert!(callback.contains("TAP_KEYS.fetch_add"));
    assert!(
        position(&callback, "type_owed_space(proxy") < position(&callback, "kb_tap_should_block(")
    );
    // The letter of a key under Control and Command, on any layout.
    let block = function(tap, "kb_tap_should_block");
    assert!(position(&block, "CGEventSetFlags(bare, 0)") < position(&block, "typed_letter(bare)"));
    // A slow program must not hold the battery level back for ever.
    assert!(function(tap, "battery_status").contains(".bounded_output()"));

    let main = include_str!("../../../apps/desktop/src-tauri/src/lib.rs");
    assert!(
        position(main, "macos::prepare_app()") < position(main, "tauri::generate_context!()"),
        "before the web view exists"
    );
}

/// The watch over the windows uses only what every app may read. Asking for Screen
/// Recording would put one more permission between a candidate and the exam, and
/// without it the sharing state is zero for every honest window as well.
#[test]
fn the_overlay_watch_needs_no_permission_and_holds_up_nothing_else() {
    let scan = include_str!("../src/macos/overlay_scan.rs");
    for forbidden in [
        "kCGWindowSharingState",
        "kCGWindowOwnerName",
        "kCGWindowName",
        "ScreenCaptureAccess",
        // An app is asked whether it has windows, never what is in them.
        "AXTitle",
        "AXURL",
        "AXDocument",
        "thread::spawn",
    ] {
        assert!(!scan.contains(forbidden), "{forbidden}");
    }
    // Another program can hang while it is asked. Bringing the exam back goes on.
    let native = include_str!("../src/macos/mod.rs");
    let watchdog = function(native, "spawn_space_watchdog");
    position(&watchdog, "refocus_for_generation(");
    assert!(!watchdog.contains("overlay_scan") && !watchdog.contains("asked"));
    let watch = function(native, "spawn_program_watch");
    position(&watch, "scanner.look()");
    assert!(!watch.contains("refocus_for_generation(") && !watch.contains("quit_siri("));
    // The limit holds for one object, so it is set where every question is asked.
    let question = function(scan, "attribute");
    assert!(
        position(&question, "AXUIElementSetMessagingTimeout(element.0")
            < position(&question, "AXUIElementCopyAttributeValue(element.0")
    );
}
