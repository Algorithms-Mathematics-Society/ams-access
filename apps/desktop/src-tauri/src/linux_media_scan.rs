//! Lets the AppImage find its media plugins with one helper process.
//!
//! GStreamer, which plays and records for WebKit, asks a helper process what each
//! plugin file offers, and one process answers for all of them. The start script
//! that the bundler puts in an AppImage switches that off, so a process starts
//! for each of about 270 files, and the page waits for all of them. GStreamer
//! remembers the answers by path, and an AppImage is mounted on a new path at
//! every start, so a list from the last start is of no use.
use std::ffi::OsStr;

const APPIMAGE_ROOT: &str = "APPDIR";
const REUSE_HELPER: &str = "GST_REGISTRY_REUSE_PLUGIN_SCANNER";

/// Only what the start script sets is undone.
fn one_process_for_each(appimage_root: Option<&OsStr>, reuse: Option<&OsStr>) -> bool {
    appimage_root.is_some_and(|root| !root.is_empty()) && reuse == Some(OsStr::new("no"))
}

/// Must run before GTK starts, and before the first thread: it changes the
/// environment, which WebKit's own processes inherit.
pub(crate) fn share_one_helper() {
    let variable = |name| std::env::var_os(name);
    if one_process_for_each(
        variable(APPIMAGE_ROOT).as_deref(),
        variable(REUSE_HELPER).as_deref(),
    ) {
        std::env::remove_var(REUSE_HELPER);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_start_script_of_an_appimage_is_overruled() {
        let image = Some(OsStr::new("/tmp/.mount_AMSabc"));
        let no = Some(OsStr::new("no"));
        assert!(one_process_for_each(image, no));
        assert!(!one_process_for_each(image, Some(OsStr::new("yes"))));
        assert!(!one_process_for_each(image, None));
        // An installed package, where somebody chose it.
        assert!(!one_process_for_each(None, no));
        assert!(!one_process_for_each(Some(OsStr::new("")), no));
    }
}
