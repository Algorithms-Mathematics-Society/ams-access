//! Keeps the face and phone checks away from an interpreter that ends the page.
//!
//! WebKit runs a new WebAssembly function in an interpreter until it is compiled.
//! From WebKitGTK 2.48 until 2.52 the interpreter chosen on 64-bit Intel and AMD
//! processors reads values from the stack after it has given that part back
//! (WebKit bug 308691). WebKit interrupts the page with a signal each time a function
//! is compiled, and a signal that comes in between overwrites them: the whole page
//! ends, or a check stops with an error. WebKit's older interpreter is still in those
//! versions, does not have the fault and is as fast.

/// Read by every WebKit process at its start.
pub(crate) const SETTING: &str = "JSC_useWasmIPInt";

/// The library in use decides, also in an AppImage, which brings its own. A
/// distribution may have repaired an older one: the setting costs nothing there.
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
        std::env::set_var(SETTING, "0");
    }
}

/// For a program that is not ours, such as the browser.
pub(crate) fn not_for(command: &mut std::process::Command) {
    command.env_remove(SETTING);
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
}
