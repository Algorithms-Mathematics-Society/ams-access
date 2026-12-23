//! AMS Access privileged network helper.
//!
//! The real implementation lives in `helper.rs` and is Unix-only: it binds a
//! Unix domain socket and drives pfctl, neither of which exists on Windows.
//! Windows network lockdown is enforced by the main app (WFP), but this crate
//! must still compile there because CI builds the whole workspace on every
//! shipping platform and the bundler expects a helper artifact. On non-Unix
//! the binary is a stub that refuses to run.

#[cfg(any(target_os = "macos", test))]
#[path = "../../platform-rs/src/macos/boot_session.rs"]
mod boot_session;
#[cfg(any(target_os = "linux", test))]
mod chain_check;
#[cfg(any(target_os = "macos", test))]
mod enforcement;
#[cfg(unix)]
mod helper;
#[cfg(unix)]
#[allow(dead_code)] // Shared budget/extension APIs are also consumed by platform-rs.
#[path = "../../platform-rs/src/process_runner.rs"]
mod process_runner;

#[cfg(unix)]
fn main() {
    helper::run();
}

#[cfg(not(unix))]
fn main() {
    eprintln!("ams-access-networkhelper is only supported on Unix platforms");
    std::process::exit(1);
}
