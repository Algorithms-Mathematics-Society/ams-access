pub mod front;
#[cfg(unix)]
mod helper_client;
pub mod kiosk;
pub mod leaving;
#[cfg(any(target_os = "windows", test))]
pub mod leavings;
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub mod network_record;
pub mod process_runner;
pub mod program_watch;
pub mod surroundings;
pub mod system;

#[derive(Clone, Debug, serde::Serialize)]
pub struct BatteryStatus {
    pub percentage: u8,
    pub charging: bool,
    /// On external power, whether or not the battery is taking charge (a full
    /// battery on AC is plugged in but not charging). None where the OS cannot
    /// say; the UI then falls back to `charging`.
    pub plugged_in: Option<bool>,
}

cfg_if::cfg_if! {
    if #[cfg(target_os = "linux")] {
        pub mod linux;
    } else if #[cfg(target_os = "windows")] {
        pub mod windows;
    } else if #[cfg(target_os = "macos")] {
        pub mod macos;
    }
}

// Exercise macOS journal failure paths without invoking native commands.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/lockdown_recovery.rs"]
mod macos_lockdown_recovery_tests;

// Verify the changes and the removal of the Windows rules on an invented
// computer, without real firewall commands.
#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows"]
mod windows_firewall_tests {
    mod firewall_policy;
    #[allow(dead_code)]
    mod firewall_probe;
    mod firewall_recovery;
    #[allow(dead_code)]
    mod firewall_state;
}

// Test callback-delivery classification without installing a native hook.
#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows/hook_delivery.rs"]
mod windows_hook_delivery_tests;

// Exercise renewal and lifecycle races using fake handles, never native input.
#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows"]
mod windows_hook_lifecycle_tests {
    mod hook_lifecycle;
    mod hook_witness;
}

// Exercise the Windows shortcut policy without installing a native hook.
#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows/keyboard_policy.rs"]
mod windows_keyboard_policy_tests;

#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows/clipboard_policy.rs"]
#[allow(dead_code)]
mod windows_clipboard_policy_tests;

// Finding a debugging switch in browser arguments is ordinary text work.
#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows/webview_policy.rs"]
mod windows_webview_policy_tests;

// What a window above the exam means is decided from plain facts about it.
#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows/overlay_rules.rs"]
#[allow(dead_code)]
mod windows_overlay_rules_tests;

#[cfg(all(test, not(target_os = "windows")))]
#[path = "windows/screen_rules.rs"]
mod windows_screen_rules_tests;

// Mac AppKit dispatch cancellation is pure and can be exercised on every host.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/deferred_job.rs"]
mod macos_deferred_job_tests;

#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/keyboard_policy.rs"]
#[allow(dead_code)]
mod macos_keyboard_policy_tests;

// What the exam window goes back to after a lockdown is decided without AppKit.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/kiosk_rules.rs"]
mod macos_kiosk_rules_tests;

// How the exam gets back to the front, and when it leaves others alone, is decided
// without AppKit.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos"]
#[allow(dead_code)]
mod macos_front_tests {
    mod front_calls;
    mod front_rules;
}

// What a window in front of the exam means is decided from plain facts about it.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/overlay_rules.rs"]
#[allow(dead_code)]
mod macos_overlay_rules_tests;

// Who is told that the exam was left is decided between threads, without macOS.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/leaving.rs"]
#[allow(dead_code)]
mod macos_leaving_tests;

// Power observer ownership and rollback use fake handles on non-Mac hosts.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/power_registration.rs"]
mod macos_power_registration_tests;

// Reopening the app is a shell script plus a pipe; both behave the same here.
#[cfg(all(test, unix, not(target_os = "macos")))]
#[path = "macos/relaunch.rs"]
#[allow(dead_code)]
mod macos_relaunch_tests;

// Which DNS servers an exam can use is read from the text scutil prints.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/dns_servers.rs"]
mod macos_dns_servers_tests;

// Whether keys go past the event tap is decided from two counts.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/tap_witness.rs"]
mod macos_tap_witness_tests;

// Which start of the Mac a record is from is decided from its text.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos/boot_session.rs"]
mod macos_boot_session_tests;

// The order in which a lockdown starts, is given up and is followed, and what the
// record says about it.
#[cfg(all(test, target_os = "linux"))]
#[path = "macos/allowlist_tests.rs"]
mod macos_allowlist_tests;

// Which addresses stand for the voice relay on a network without IPv4 is decided
// without a Mac.
#[cfg(all(test, not(target_os = "macos")))]
#[path = "macos"]
mod macos_network_tests {
    mod nat64;
}

// flock behaves the same on every Unix.
#[cfg(all(test, unix, not(target_os = "macos")))]
#[path = "macos/state_lock.rs"]
mod macos_state_lock_tests;
