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
    let installer = named_function(source, "install_power_observers");
    let helper = root.join("src/macos/power_registration.rs");
    let fixture = include_str!("fixtures/power_observer_adapter.rs.in")
        .replace("\"__HELPER__\"", &format!("{helper:?}"))
        .replace("// INSTALL_FUNCTION", installer);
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

fn named_function<'a>(source: &'a str, name: &str) -> &'a str {
    let start = source
        .find(&format!("pub fn {name}("))
        .unwrap_or_else(|| panic!("native adapter function {name} was not found"));
    let body = start
        + source[start..]
            .find('{')
            .expect("native function body missing");
    let bytes = source.as_bytes();
    let mut index = body;
    let mut depth = 0;
    while index < bytes.len() {
        if source[index..].starts_with("//") {
            index += source[index..].find('\n').unwrap_or(bytes.len() - index);
            continue;
        }
        if source[index..].starts_with("/*") {
            index += 2;
            let mut comments = 1;
            while index < bytes.len() && comments > 0 {
                if source[index..].starts_with("/*") {
                    comments += 1;
                    index += 2;
                } else if source[index..].starts_with("*/") {
                    comments -= 1;
                    index += 2;
                } else {
                    index += source[index..].chars().next().unwrap().len_utf8();
                }
            }
            assert_eq!(comments, 0, "unterminated native adapter block comment");
            continue;
        }
        if bytes[index] == b'r' {
            let hashes = bytes[index + 1..]
                .iter()
                .take_while(|&&b| b == b'#')
                .count();
            let quote = index + 1 + hashes;
            if bytes.get(quote) == Some(&b'"') {
                let end = format!("\"{}", "#".repeat(hashes));
                index = quote + 1;
                index += source[index..].find(&end).expect("unterminated raw string") + end.len();
                continue;
            }
        }
        if bytes[index] == b'\'' {
            let next = index + 1;
            if let Some(character) = source[next..].chars().next() {
                let end = next + character.len_utf8();
                if bytes.get(end) == Some(&b'\'') {
                    index = end + 1;
                    continue;
                }
            }
        }
        if bytes[index] == b'"' {
            index += 1;
            loop {
                match bytes.get(index) {
                    Some(b'\\') => index += 2,
                    Some(b'"') => {
                        index += 1;
                        break;
                    }
                    Some(_) => index += 1,
                    None => panic!("unterminated native adapter string"),
                }
            }
            continue;
        }
        match bytes[index] {
            b'{' => depth += 1,
            b'}' => {
                depth -= 1;
                if depth == 0 {
                    return &source[start..=index];
                }
            }
            _ => {}
        }
        index += source[index..].chars().next().unwrap().len_utf8();
    }
    panic!("native adapter function {name} has no matching closing brace");
}

#[test]
fn extraction_stops_before_following_items() {
    let source = "// before\npub fn wanted() { if true { run(); } }\nfn unrelated() { panic!(); }";
    assert_eq!(
        named_function(source, "wanted"),
        "pub fn wanted() { if true { run(); } }"
    );
}

#[test]
fn extraction_ignores_braces_in_strings_and_comments() {
    let function = r##"pub fn wanted() {
        let detail = "unbalanced } and escaped \" quoted";
        let raw = r#"unbalanced }"#;
        let brace = '}';
        let text: &'static str = "still inside";
        // }
        /* { /* } */ } */
        if true { run(); }
    }"##;
    let source = format!("{function}\nfn unrelated() {{ }}");
    assert_eq!(named_function(&source, "wanted"), function);
}
