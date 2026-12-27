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

use std::ffi::OsString;
use std::os::unix::ffi::OsStrExt;

/// Read by every WebKit process at its start. Off: both interpreters, and the second
/// compiler, which would replace functions while they run.
pub(crate) const SETTINGS: [&str; 3] = ["JSC_useWasmIPInt", "JSC_useWasmLLInt", "JSC_useOMGJIT"];

/// The library in use decides, also in an AppImage, which brings its own. The settings
/// were tried with 2.44.0 and 2.50.4, and 2.48 to 2.51 compile alike. 2.46 has the second
/// fault as well, but nobody tried them there.
fn has_the_fault(architecture: &str, (major, minor): (u32, u32)) -> bool {
    architecture == "x86_64" && major == 2 && matches!(minor, 44 | 48..=51)
}

/// Whether somebody has set up the engine already. They may have switched its compiler
/// off, for which there are several names.
fn is_set_up(mut names: impl Iterator<Item = OsString>) -> bool {
    names.any(|name| name.as_bytes().starts_with(b"JSC_"))
}

/// Asks the system for what WebKit asks at its start: room for all of its code, 1 GB that
/// can be written and run, and a page before and after it. This uses no memory yet. WebKit
/// goes on without its compiler when it is refused, as on a hardened system.
fn may_create_code() -> bool {
    let size = (1 << 30) + 2 * 4096;
    // SAFETY: a new mapping at a place that the system chooses, which nobody else knows of.
    unsafe {
        let room = libc::mmap(
            std::ptr::null_mut(),
            size,
            libc::PROT_READ | libc::PROT_WRITE | libc::PROT_EXEC,
            libc::MAP_PRIVATE | libc::MAP_ANONYMOUS | libc::MAP_NORESERVE,
            -1,
            0,
        );
        room != libc::MAP_FAILED && libc::munmap(room, size) == 0
    }
}

/// Must run before the first thread: it changes the environment, which WebKit's
/// own processes inherit. They may do no more than this one, so what it is refused
/// is refused to them too.
///
/// Without an interpreter WebKit needs its compiler: with neither it stops at its start,
/// and the app does not open at all. Then the settings are left out.
pub(crate) fn avoid() {
    // SAFETY: both only return a number of the loaded library.
    let version = unsafe {
        (
            webkit2gtk::ffi::webkit_get_major_version(),
            webkit2gtk::ffi::webkit_get_minor_version(),
        )
    };
    if has_the_fault(std::env::consts::ARCH, version)
        && !is_set_up(std::env::vars_os().map(|(name, _)| name))
        && may_create_code()
    {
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
    fn an_engine_that_is_set_up_is_left_alone() {
        assert!(is_set_up(
            ["PATH", "JSC_useJIT"].map(OsString::from).into_iter()
        ));
        assert!(is_set_up(
            ["JSC_useBBQJIT", "HOME"].map(OsString::from).into_iter()
        ));
        assert!(!is_set_up(
            ["PATH", "MY_JSC_useJIT"].map(OsString::from).into_iter()
        ));
    }

    /// The limits hold for a whole process, so this test starts itself again under each.
    #[test]
    fn a_system_that_forbids_new_code_is_noticed() {
        use std::os::unix::process::CommandExt;

        const LIMITED: &str = "AMS_ACCESS_TEST_LIMITED";
        const NOT_KNOWN: i32 = 77;
        if std::env::var_os(LIMITED).is_some() {
            assert!(!may_create_code());
            return;
        }
        assert!(may_create_code());

        // What systemd, SELinux and others can do to a program in ways of their own.
        fn no_new_code() -> std::io::Result<()> {
            const PR_SET_MDWE: i32 = 65;
            const PR_MDWE_REFUSE_EXEC_GAIN: libc::c_ulong = 1;
            const NONE: libc::c_ulong = 0;
            // SAFETY: changes only what this process may do.
            match unsafe { libc::prctl(PR_SET_MDWE, PR_MDWE_REFUSE_EXEC_GAIN, NONE, NONE, NONE) } {
                0 => Ok(()),
                // SAFETY: ends this process, which is a copy that has done nothing yet.
                _ => unsafe { libc::_exit(NOT_KNOWN) }, // Linux before 6.3.
            }
        }
        fn little_room() -> std::io::Result<()> {
            let limit = libc::rlimit {
                rlim_cur: 1 << 30,
                rlim_max: 1 << 30,
            };
            // SAFETY: as above.
            match unsafe { libc::setrlimit(libc::RLIMIT_AS, &limit) } {
                0 => Ok(()),
                _ => Err(std::io::Error::last_os_error()),
            }
        }
        for (limit, may_be_unknown) in [(no_new_code as fn() -> _, true), (little_room, false)] {
            let mut again = std::process::Command::new(std::env::current_exe().unwrap());
            again
                .args([
                    "--exact",
                    "linux_wasm_interpreter::tests::a_system_that_forbids_new_code_is_noticed",
                ])
                .env(LIMITED, "1");
            // SAFETY: both make one system call and touch no memory of others.
            unsafe { again.pre_exec(limit) };
            let done = again.output().unwrap();
            let unknown = may_be_unknown && done.status.code() == Some(NOT_KNOWN);
            assert!(unknown || done.status.success(), "{done:?}");
            assert!(
                unknown || String::from_utf8_lossy(&done.stdout).contains("1 passed"),
                "{done:?}"
            );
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
