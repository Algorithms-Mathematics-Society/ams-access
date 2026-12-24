//! Keeps other programs from opening the exam page through the environment.
//!
//! Whoever starts the exam app chooses its environment, and Tauri and each web
//! engine read switches from it, in release builds too, that let another
//! program run scripts in the page or inspect it. They are dropped before
//! anything reads them. Only an end-to-end test build, made with the
//! `webdriver` feature, does not contain this module.

/// Tauri's WebDriver switch, WebKitGTK's remote inspector, and GTK's own.
const SWITCHES: [&str; 4] = [
    "TAURI_WEBVIEW_AUTOMATION",
    "WEBKIT_INSPECTOR_SERVER",
    "WEBKIT_INSPECTOR_HTTP_SERVER",
    "GTK_DEBUG",
];

/// WebView2 takes browser arguments, another browser folder or profile, and
/// debugger pipes from variables with this prefix. The app itself sets none.
const WEBVIEW2_PREFIX: &str = "WEBVIEW2_";

/// Must run before the first thread starts: it changes the environment.
pub(crate) fn refuse() {
    for (name, _) in std::env::vars_os() {
        if name.to_str().is_some_and(opens_the_page) {
            std::env::remove_var(name);
        }
    }
}

/// Windows ignores the case of variable names, so the match does too.
fn opens_the_page(name: &str) -> bool {
    SWITCHES
        .iter()
        .any(|switch| name.eq_ignore_ascii_case(switch))
        || name
            .get(..WEBVIEW2_PREFIX.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(WEBVIEW2_PREFIX))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_way_into_the_page_is_recognised() {
        for name in [
            "TAURI_WEBVIEW_AUTOMATION",
            "WEBKIT_INSPECTOR_SERVER",
            "WEBKIT_INSPECTOR_HTTP_SERVER",
            "GTK_DEBUG",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
            "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
            "WEBVIEW2_USER_DATA_FOLDER",
            "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
            "WEBVIEW2_WAIT_FOR_SCRIPT_DEBUGGER",
            "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
            "WebView2_Additional_Browser_Arguments",
        ] {
            assert!(opens_the_page(name), "{name} must be dropped");
        }
    }

    #[test]
    fn other_variables_are_kept() {
        for name in [
            "",
            "PATH",
            "GTK_THEME",
            "GDK_BACKEND",
            "GDK_DEBUG",
            "WEBVIEW2",
            "AMS_PRIVATE_WEBVIEW2_FOLDER",
            "WEBKIT_DISABLE_DMABUF_RENDERER",
            // The prefix length falls inside a character.
            "WEBVIEW2\u{e9}",
        ] {
            assert!(!opens_the_page(name), "{name} must be kept");
        }
    }

    #[test]
    fn the_switches_leave_the_environment() {
        let names = [
            "TAURI_WEBVIEW_AUTOMATION",
            "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        ];
        for name in names {
            std::env::set_var(name, "true");
        }
        refuse();
        for name in names {
            assert_eq!(std::env::var_os(name), None, "{name} is still set");
        }
    }
}
