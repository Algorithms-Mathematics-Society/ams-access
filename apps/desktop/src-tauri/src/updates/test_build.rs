//! A build for update tests may use a server on this computer and a throwaway
//! key instead of the real ones. It needs the Cargo feature
//! `updater-test-server` and both values below at compile time:
//!
//! ```text
//! AMS_UPDATER_TEST_SERVER=http://127.0.0.1:8099 AMS_UPDATER_TEST_KEY=... \
//!   tauri build --debug -- --features updater-test-server
//! ```
//!
//! A release build with the feature does not compile, so no published app can
//! have either. Nothing at run time changes where updates come from.
#[cfg(all(feature = "updater-test-server", not(debug_assertions)))]
compile_error!("updater-test-server is for debug builds only");

pub(crate) struct TestBuild {
    pub server: &'static str,
    pub public_key: &'static str,
}

#[cfg(not(feature = "updater-test-server"))]
pub(crate) const TEST_BUILD: Option<TestBuild> = None;

#[cfg(feature = "updater-test-server")]
pub(crate) const TEST_BUILD: Option<TestBuild> = Some(TestBuild {
    server: env!("AMS_UPDATER_TEST_SERVER"),
    public_key: env!("AMS_UPDATER_TEST_KEY"),
});

#[cfg(test)]
mod tests {
    use std::process::Command;

    /// Compiles this very file the way a debug or a release build would.
    fn compiles(debug: bool, with_feature: bool) -> (bool, String) {
        let out = tempfile::tempdir().unwrap();
        let mut rustc = Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()));
        rustc
            .args(["--crate-type", "lib", "--emit", "metadata", "--edition"])
            .args(["2021", "--crate-name", "test_build", "-C"])
            .arg(format!(
                "debug-assertions={}",
                if debug { "on" } else { "off" }
            ))
            .arg("--out-dir")
            .arg(out.path())
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/updates/test_build.rs"
            ))
            .env("AMS_UPDATER_TEST_SERVER", "http://127.0.0.1:1")
            .env("AMS_UPDATER_TEST_KEY", "key");
        if with_feature {
            rustc.args(["--cfg", "feature=\"updater-test-server\""]);
        }
        let output = rustc.output().expect("rustc runs");
        (
            output.status.success(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    }

    #[test]
    fn a_release_build_cannot_contain_the_test_server() {
        let (built, errors) = compiles(false, true);
        assert!(!built, "a release build accepted the test server");
        assert!(
            errors.contains("updater-test-server is for debug builds only"),
            "{errors}"
        );
        // The refusal comes from the combination, not from a broken check.
        for (debug, with_feature) in [(true, true), (true, false), (false, false)] {
            let (built, errors) = compiles(debug, with_feature);
            assert!(built, "debug {debug}, feature {with_feature}: {errors}");
        }
    }

    #[cfg(not(feature = "updater-test-server"))]
    #[test]
    fn an_ordinary_build_has_no_test_server() {
        assert!(super::TEST_BUILD.is_none());
    }
}
