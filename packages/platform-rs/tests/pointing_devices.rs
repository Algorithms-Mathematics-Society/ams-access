//! No exam may take the pointer from the candidate.
//!
//! An early version switched the touchpad off to stop its gestures. Whoever had
//! no mouse could not click, answer or submit. So nothing in the app may name a
//! setting or a call that stops, moves, holds or hides the pointer, or that
//! changes clicking, tapping, dragging or scrolling. If a gesture has no switch
//! of its own, it is detected and recorded instead.

use std::path::{Path, PathBuf};

/// Compared without regard to case.
const FORBIDDEN: &[&str] = &[
    // GNOME, X11, KDE and the kernel
    "org.gnome.desktop.peripherals",
    "org.gnome.desktop.a11y.mouse",
    "org.cinnamon.desktop.peripherals",
    "send-events",
    "tap-to-click",
    "tap-and-drag",
    "natural-scroll",
    "two-finger-scrolling-enabled",
    "edge-scrolling-enabled",
    "disable-while-typing",
    "click-method",
    "left-handed",
    "Device Enabled",
    "xinput",
    "synclient",
    "org.kde.touchpad",
    "kcminputrc",
    "XGrabPointer",
    "XIGrabDevice",
    "XChangeDeviceProperty",
    "EVIOCGRAB",
    // macOS
    "com.apple.AppleMultitouch",
    "com.apple.driver.AppleBluetoothMultitouch",
    "com.apple.mouse",
    "com.apple.trackpad",
    "com.apple.swipescrolldirection",
    "\"Clicking\"",
    "\"Dragging\"",
    "TrackpadRightClick",
    "TrackpadCornerSecondaryClick",
    "TrackpadScroll",
    "TrackpadThreeFingerDrag",
    "CGAssociateMouse",
    "CGDisplayHideCursor",
    "CGWarpMouse",
    "ignoresMouseEvents",
    // Windows
    "BlockInput",
    "ClipCursor",
    "ShowCursor",
    "SetCursorPos",
    "SwapMouseButton",
    "WH_MOUSE",
    "RIDEV_NOLEGACY",
    "RIDEV_CAPTUREMOUSE",
    "RegisterPointerInputTarget",
    "SPI_SETMOUSE",
    "SPI_SETTOUCHPAD",
    "PanEnabled",
    "TapsEnabled",
    "TapAndDrag",
    "TwoFingerTapEnabled",
    "RightClickZoneEnabled",
    "ZoomEnabled",
    "ScrollDirection",
    "CursorSpeed",
    "AAPThreshold",
    "DisableTouchpad",
    "CM_Disable_DevNode",
    "Disable-PnpDevice",
    // Tauri
    "set_ignore_cursor_events",
    "set_cursor_grab",
    "set_cursor_visible",
    "set_cursor_position",
];

/// Where a name has a good reason, which the next tests hold to it.
const ALLOWED: &[(&str, &[&str])] = &[
    // Finds a touchpad that an old version left off, and switches it on.
    (
        "platform-rs/src/linux/touchpad.rs",
        &[
            "org.gnome.desktop.peripherals",
            "send-events",
            "Device Enabled",
            "xinput",
        ],
    ),
    // Puts the journal of an old version back.
    (
        "platform-rs/src/linux/settings.rs",
        &["org.gnome.desktop.peripherals"],
    ),
    // The package it needs for that.
    ("src-tauri/tauri.conf.json", &["xinput"]),
];

fn repository() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn collect(folder: &Path, files: &mut Vec<PathBuf>) {
    for entry in std::fs::read_dir(folder).expect("a readable folder") {
        let path = entry.expect("a folder entry").path();
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        if path.is_dir() {
            if !["target", "node_modules", "gen", "icons"].contains(&name.as_str()) {
                collect(&path, files);
            }
        } else if !name.contains(".test.") {
            files.push(path);
        }
    }
}

/// Everything that is built or packed into the app, without its comments.
fn sources() -> Vec<(String, String)> {
    let mut files = Vec::new();
    for folder in [
        "packages/platform-rs/src",
        "packages/core-rs/src",
        "packages/network-helper/src",
        "apps/desktop/src-tauri",
    ] {
        collect(&repository().join(folder), &mut files);
    }
    files
        .into_iter()
        .filter_map(|path| {
            // Pictures and compiled helpers are no text.
            let text = std::fs::read_to_string(&path).ok()?;
            // A `#` starts a comment in scripts, and an attribute in Rust.
            let script = path.extension().is_none_or(|kind| kind != "rs");
            let code = text.lines().filter(|line| {
                let line = line.trim_start();
                !(line.starts_with("//") || script && line.starts_with('#'))
            });
            let code = code.collect::<Vec<_>>().join("\n");
            Some((path.to_string_lossy().replace('\\', "/"), code))
        })
        .collect()
}

fn source(end: &str) -> String {
    sources()
        .into_iter()
        .find(|(path, _)| path.ends_with(end))
        .unwrap_or_else(|| panic!("{end} is gone; update this guard"))
        .1
}

#[test]
fn nothing_in_the_app_touches_a_pointing_device() {
    let sources = sources();
    assert!(sources.len() > 60, "only {} files found", sources.len());
    let mut found = Vec::new();
    for (path, code) in &sources {
        let code = code.to_lowercase();
        let allowed = ALLOWED
            .iter()
            .find(|(end, _)| path.ends_with(end))
            .map_or(&[][..], |(_, names)| names);
        for name in FORBIDDEN {
            if !allowed.contains(name) && code.contains(&name.to_lowercase()) {
                found.push(format!("{path}: {name}"));
            }
        }
    }
    assert!(found.is_empty(), "{found:#?}");
}

#[test]
fn the_touchpad_is_only_ever_switched_on() {
    let code = source("platform-rs/src/linux/touchpad.rs");
    let code = code.split("#[cfg(test)]").next().unwrap();
    assert!(code.contains(r#"&["set", SCHEMA, KEY, "'enabled'"]"#));
    assert_eq!(code.matches(r#""set""#).count(), 1);
    assert!(code.contains(r#"&["enable", "#));
    for off in [r#""disable""#, "set-prop", r#""reset""#] {
        assert!(!code.contains(off), "{off}");
    }
}

/// The page leaves the pointer visible, and scrolling and touch to the web view.
#[test]
fn no_page_takes_over_the_pointer_or_scrolling() {
    let mut files = Vec::new();
    collect(&repository().join("apps/web/src"), &mut files);
    assert!(files.len() > 100, "only {} files found", files.len());
    for path in files {
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        for name in [
            "cursor: none",
            "cursor: \"none\"",
            "cursor-none",
            "touch-action",
            "touchAction",
            "requestPointerLock",
            "onWheel",
            "\"wheel\"",
        ] {
            assert!(!text.contains(name), "{}: {name}", path.display());
        }
    }
}

/// Swipes with three and four fingers move no pointer and scroll nothing. Every
/// other value beside them in the registry does, or may.
#[test]
fn only_swipes_are_switched_off_on_windows() {
    let code = source("platform-rs/src/windows/registry_recovery.rs");
    let table = code.split_once("const SETTINGS").unwrap().1;
    let table = table.split_once("];").unwrap().0;
    let names: Vec<&str> = table
        .split("PrecisionTouchPad\",")
        .skip(1)
        .map(|rest| rest.split('"').nth(1).unwrap())
        .collect();
    assert_eq!(names, ["ThreeFingerSlideEnabled", "FourFingerSlideEnabled"]);
}

/// The keyboard filter of macOS must not even receive what a pointer does.
#[test]
fn the_keyboard_filter_of_macos_gets_keys_only() {
    let code = source("platform-rs/src/macos/mod.rs");
    let mask = |name: &str| {
        let start = code.find(&format!("const {name}: u64")).unwrap();
        code[start..].split_once(';').unwrap().0.to_owned()
    };
    let bits = mask("KB_EVENT_MASK") + &mask("FULL_LOCK_MASK");
    let mut types: Vec<&str> = bits
        .split("<< ")
        .skip(1)
        .map(|rest| rest.split(')').next().unwrap())
        .collect();
    types.sort_unstable();
    assert_eq!(
        types,
        [
            "CG_EVENT_FLAGS_CHANGED",
            "CG_EVENT_KEY_DOWN",
            "CG_EVENT_KEY_UP",
            "CG_EVENT_SYSTEM_DEFINED",
        ]
    );
    let created = code.matches("= CGEventTapCreate(").count();
    assert!(created > 0);
    let with_mask = code
        .split("= CGEventTapCreate(")
        .skip(1)
        .filter(|call| {
            let call = call.split_once(");").unwrap().0;
            call.contains("FULL_LOCK_MASK") || call.contains("KB_EVENT_MASK")
        })
        .count();
    assert_eq!(created, with_mask, "an event tap with a mask of its own");
}
