//! Quit and open AMS Access again.
//!
//! tauri's own restart opens the new copy while the old one still runs and
//! holds the instance lock, and opens it behind other windows (`open -g`).
//! Here a small shell waits until this process is gone and then opens the app
//! the way the Finder does. LaunchServices starting it matters: macOS then
//! holds the new process itself, not its parent, responsible for permissions.
//!
//! The shell is the system's, not this binary in a helper mode, because an
//! update may have replaced this binary by the time it runs.

use std::io;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{ChildStdin, Command, Stdio};

const OPEN: &str = "/usr/bin/open";

/// `read` returns when the app's end of the pipe closes, which the kernel does
/// however the app ends. `-n`: LaunchServices may still list the old process
/// and would only try to bring that one forward.
const OPEN_BUNDLE: &str = r#"read -r _; "$1" -n "$2" || exec "$3""#;
/// A development build outside a bundle, which LaunchServices cannot open.
const RUN_BINARY: &str = r#"read -r _; exec "$1""#;

/// Open this app again once this process has ended, however long that takes.
/// On an error nothing was started, and the app should stay open.
pub fn reopen_after_exit() -> io::Result<()> {
    let exe = std::env::current_exe()?;
    // Never closed by us: this process ending is what closes it.
    std::mem::forget(start_waiting(Path::new(OPEN), &exe)?);
    Ok(())
}

/// Start the shell that opens `exe` again once the returned pipe is closed.
fn start_waiting(opener: &Path, exe: &Path) -> io::Result<ChildStdin> {
    let mut shell = Command::new("/bin/sh");
    shell.arg("-c");
    match bundle_root(exe) {
        Some(bundle) => shell.args([OPEN_BUNDLE, "sh"]).args([opener, bundle, exe]),
        None => shell.args([RUN_BINARY, "sh"]).arg(exe),
    };
    let mut child = shell
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        // Its own process group: a Ctrl+C in a dev terminal, or a group kill,
        // must not take it down along with the app.
        .process_group(0)
        .spawn()?;
    child
        .stdin
        .take()
        .ok_or_else(|| io::Error::other("The reopening shell has no input"))
}

/// The `.app` that holds `exe`, when it is a bundle's main executable.
fn bundle_root(exe: &Path) -> Option<&Path> {
    let macos = exe.parent().filter(|dir| dir.ends_with("Contents/MacOS"))?;
    macos
        .ancestors()
        .nth(2)
        .filter(|root| root.extension().is_some_and(|extension| extension == "app"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::time::{Duration, Instant};

    /// A bundle whose name needs quoting, with an opener and a main executable
    /// that each write down how they were called.
    struct Fixture {
        dir: PathBuf,
        opener: PathBuf,
        exe: PathBuf,
    }

    impl Fixture {
        fn new(name: &str, opener_status: i32) -> Self {
            let dir =
                std::env::temp_dir().join(format!("ams-relaunch-{name}-{}", std::process::id()));
            let macos = dir.join("It's $HOME \"AMS\".app/Contents/MacOS");
            std::fs::create_dir_all(&macos).unwrap();
            let fixture = Self {
                opener: dir.join("open"),
                exe: macos.join("ams-access"),
                dir,
            };
            let log = |file: &str, status: i32| {
                let path = fixture.dir.join(file);
                format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{0}.part'\nmv '{0}.part' '{0}'\nexit {status}\n",
                    path.display()
                )
            };
            for (path, script) in [
                (&fixture.opener, log("opened", opener_status)),
                (&fixture.exe, log("ran", 0)),
            ] {
                std::fs::write(path, script).unwrap();
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).unwrap();
            }
            fixture
        }

        fn wait_for(&self, file: &str) -> String {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if let Ok(text) = std::fs::read_to_string(self.dir.join(file)) {
                    return text;
                }
                assert!(Instant::now() < deadline, "{file} never appeared");
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        fn exists(&self, file: &str) -> bool {
            self.dir.join(file).exists()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn the_bundle_opens_only_after_the_app_has_gone() {
        let fixture = Fixture::new("bundle", 0);
        let app = start_waiting(&fixture.opener, &fixture.exe).unwrap();
        std::thread::sleep(Duration::from_millis(300));
        assert!(!fixture.exists("opened"));
        drop(app);
        let bundle = bundle_root(&fixture.exe).unwrap();
        assert_eq!(
            fixture.wait_for("opened"),
            format!("-n\n{}\n", bundle.display())
        );
        std::thread::sleep(Duration::from_millis(100));
        assert!(!fixture.exists("ran"));
    }

    #[test]
    fn a_failed_open_starts_the_executable_itself() {
        let fixture = Fixture::new("fallback", 1);
        drop(start_waiting(&fixture.opener, &fixture.exe).unwrap());
        fixture.wait_for("ran");
        assert!(fixture.exists("opened"));
    }

    #[test]
    fn a_build_outside_a_bundle_starts_directly() {
        let fixture = Fixture::new("bare", 0);
        let bare = fixture.dir.join("ams-access");
        std::fs::copy(&fixture.exe, &bare).unwrap();
        drop(start_waiting(&fixture.opener, &bare).unwrap());
        fixture.wait_for("ran");
        assert!(!fixture.exists("opened"));
    }

    #[test]
    fn only_a_bundles_main_executable_has_a_bundle() {
        let root = |exe| bundle_root(Path::new(exe)).map(|path| path.to_str().unwrap());
        assert_eq!(
            root("/Applications/AMS Access.app/Contents/MacOS/ams-access"),
            Some("/Applications/AMS Access.app")
        );
        assert_eq!(root("/src/target/debug/ams-access"), None);
        assert_eq!(root("/tmp/Contents/MacOS/ams-access"), None);
        assert_eq!(root("/A.app/Contents/Helpers/ams-access"), None);
        assert_eq!(root("ams-access"), None);
    }
}
