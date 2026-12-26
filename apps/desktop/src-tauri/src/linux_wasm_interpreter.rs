//! Keeps the face and phone checks out of the way of two faults in WebKit.
//!
//! WebKit starts a WebAssembly function in an interpreter and compiles it while the
//! page runs. Each time one is ready it interrupts the page with a signal, thousands
//! of times while the phone check loads. The system puts the signal's data on the
//! page's stack, and two faults put it on top of values that are still needed. Then
//! the whole page ends, or a check stops with an error:
//!
//! - From WebKitGTK 2.48 until 2.52 the interpreter chosen on 64-bit Intel and AMD
//!   processors reads values from the stack after it has given that part back
//!   (WebKit bug 308691).
//! - Until 2.52 the interpreters and the first compiler put the stack back in two
//!   steps after each call (WebKit bug 299586). Another interpreter is no way out.
//!
//! So no interpreter is used. Each function is then compiled when it is called for the
//! first time, and the page waits for it. The signals still come, but they find a page
//! that waits, and nothing is compiled while a function runs. Not covered are the few
//! signals from elsewhere, such as the garbage collector's: `linux_page_recovery` loads
//! a page that ends again.

/// Read by every WebKit process at its start. Off: both interpreters, and the second
/// compiler, which would replace functions while they run.
pub(crate) const SETTINGS: [&str; 3] = ["JSC_useWasmIPInt", "JSC_useWasmLLInt", "JSC_useOMGJIT"];

/// The library in use decides, also in an AppImage, which brings its own. Versions
/// before 2.48 have the second fault as well, but the app was not tried there with them.
fn has_the_fault(architecture: &str, (major, minor): (u32, u32)) -> bool {
    architecture == "x86_64" && major == 2 && (48..52).contains(&minor)
}

/// Must run before the first thread: it changes the environment, which WebKit's
/// own processes inherit.
pub(crate) fn avoid() {
    // SAFETY: both only return a number of the loaded library.
    let version = unsafe {
        (
            webkit2gtk::ffi::webkit_get_major_version(),
            webkit2gtk::ffi::webkit_get_minor_version(),
        )
    };
    if has_the_fault(std::env::consts::ARCH, version) {
        for setting in SETTINGS {
            std::env::set_var(setting, "0");
        }
    }
}

/// For a program that is not ours, such as the browser.
pub(crate) fn not_for(command: &mut std::process::Command) {
    for setting in SETTINGS {
        command.env_remove(setting);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_versions_with_the_fault_are_changed() {
        for minor in [48, 49, 50, 51] {
            assert!(has_the_fault("x86_64", (2, minor)), "2.{minor}");
        }
        for version in [(2, 38), (2, 46), (2, 47), (2, 52), (2, 54), (3, 48)] {
            assert!(!has_the_fault("x86_64", version), "{version:?}");
        }
        assert!(!has_the_fault("aarch64", (2, 50)));
    }

    #[test]
    fn a_program_that_is_not_ours_gets_none_of_the_settings() {
        let mut browser = std::process::Command::new("true");
        not_for(&mut browser);
        for setting in SETTINGS {
            assert!(
                browser
                    .get_envs()
                    .any(|(name, value)| name == setting && value.is_none()),
                "{setting}"
            );
        }
    }
}
