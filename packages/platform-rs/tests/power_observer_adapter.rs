//! Exercise the actual native installation coordinator without AppKit or devices.
//! Separate processes preserve its real process-lifetime registration semantics.
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn bounded(command: &mut Command) -> Output {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("start adapter regression process");
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        if child.try_wait().expect("poll adapter process").is_some() {
            return child.wait_with_output().expect("read adapter output");
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let output = child.wait_with_output().expect("reap timed-out process");
            panic!(
                "adapter process timed out: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn actual_power_installer_handles_partial_failure_and_late_dispatch() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let source = include_str!("../src/macos/power.rs");
    // The installer is the last function. Keep its complete body verbatim so
    // reverting only power.rs exercises the old behavior against these tests.
    let start = source
        .find("pub fn install_power_observers()")
        .expect("native installation function");
    let helper = root.join("src/macos/power_registration.rs");
    let fixture = include_str!("fixtures/power_observer_adapter.rs.in")
        .replace("\"__HELPER__\"", &format!("{helper:?}"))
        .replace("// INSTALL_FUNCTION", &source[start..]);
    let directory = std::env::temp_dir().join(format!("ams-power-adapter-{}", std::process::id()));
    std::fs::create_dir(&directory).expect("create regression directory");
    let scratch = Scratch(directory);
    let input = scratch.0.join("adapter.rs");
    let executable = scratch.0.join(if cfg!(windows) {
        "adapter.exe"
    } else {
        "adapter"
    });
    std::fs::write(&input, fixture).expect("write adapter fixture");
    let output = bounded(
        Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .arg("--edition=2021")
            .arg("--test")
            .arg(&input)
            .arg("-o")
            .arg(&executable),
    );
    assert!(
        output.status.success(),
        "adapter fixture must compile: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    for case in [
        "successful_install_has_no_failure_notice",
        "timeout_after_failed_completion_does_not_duplicate_notices",
        "failed_registration_emits_bounded_proctor_notices",
        "failed_dispatch_emits_bounded_proctor_notices",
        "actual_install_retries_dispatch_timeout_and_ignores_late_work",
        "actual_install_rolls_back_nil_second_and_retries_once",
        "actual_running_timeout_preserves_single_successful_pair",
        "actual_running_late_failure_retries_only_after_rollback",
    ] {
        let output = bounded(
            Command::new(&executable)
                .arg(format!("adapter_tests::{case}"))
                .arg("--exact")
                .arg("--nocapture"),
        );
        assert!(
            output.status.success(),
            "{case}: {}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
