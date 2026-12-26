//! Keeps the face and phone checks out of the way of three faults in WebKit.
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
//! The third fault needs no signal: in 2.44 the interpreter can call a function just
//! while its compiled code takes its place, and that ends the page (WebKit bug 268990).
//!
//! So no interpreter is used. 2.44 then compiles every function before the first call.
//! From 2.48 on each is compiled when it is called for the first time, and the page
//! waits for it: the signals still come, but they find a page that waits. Nothing is
//! compiled while a function runs. Not covered are the few signals from elsewhere, such
//! as the garbage collector's: `linux_page_recovery` loads a page that ends again.

/// Read by every WebKit process at its start. Off: both interpreters, and the second
/// compiler, which would replace functions while they run.
pub(crate) const SETTINGS: [&str; 3] = ["JSC_useWasmIPInt", "JSC_useWasmLLInt", "JSC_useOMGJIT"];

/// The library in use decides, also in an AppImage, which brings its own. The settings
/// were tried with 2.44.0 and 2.50.4, and 2.48 to 2.51 compile alike. 2.46 has the second
/// fault as well, but nobody tried them there.
fn has_the_fault(architecture: &str, (major, minor): (u32, u32)) -> bool {
    architecture == "x86_64" && major == 2 && matches!(minor, 44 | 48..=51)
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
    fn only_the_chosen_versions_are_changed() {
        for minor in [44, 48, 49, 50, 51] {
            assert!(has_the_fault("x86_64", (2, minor)), "2.{minor}");
        }
        for version in [
            (2, 38),
            (2, 42),
            (2, 43),
            (2, 45),
            (2, 46),
            (2, 47),
            (2, 52),
            (2, 54),
            (3, 44),
            (3, 48),
        ] {
            assert!(!has_the_fault("x86_64", version), "{version:?}");
        }
        for minor in [44, 50] {
            assert!(!has_the_fault("aarch64", (2, minor)), "2.{minor}");
        }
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
