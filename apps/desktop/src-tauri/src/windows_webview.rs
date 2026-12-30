//! What the exam window leaves out of WebView2's own functions: the parts of
//! the right-click menu that belong to a browser, and downloads in an exam.

/// Editing with the mouse stays, as in the Edit menu on the Mac. Everything
/// else goes, also what a newer WebView2 may add: Print, Save as, Refresh,
/// Search the web and so on.
fn stays_in_menu(name: &str) -> bool {
    const EDITING: [&str; 8] = [
        "undo",
        "redo",
        "cut",
        "copy",
        "paste",
        "pasteAndMatchStyle",
        "pasteAsPlainText",
        "selectAll",
    ];
    EDITING.iter().any(|item| item.eq_ignore_ascii_case(name))
}

/// Which places to empty, the last one first, so the others keep their number.
/// With nothing left there is no menu to show.
fn taken_out(names: &[String]) -> (Vec<u32>, bool) {
    let places: Vec<u32> = (0..names.len() as u32)
        .rev()
        .filter(|&place| !stays_in_menu(&names[place as usize]))
        .collect();
    let empty = places.len() == names.len();
    (places, empty)
}

/// Must run on the thread of the window, before the page can be used.
#[cfg(target_os = "windows")]
pub(crate) fn limit(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    exam_running: fn() -> bool,
) -> windows_core::Result<()> {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2ContextMenuRequestedEventArgs, ICoreWebView2_11, ICoreWebView2_4,
    };
    use webview2_com::{ContextMenuRequestedEventHandler, DownloadStartingEventHandler};
    use windows_core::Interface;

    fn keep_editing(args: &ICoreWebView2ContextMenuRequestedEventArgs) -> windows_core::Result<()> {
        // No menu at all unless every step below works.
        unsafe { args.SetHandled(true)? };
        let items = unsafe { args.MenuItems()? };
        let mut count = 0;
        unsafe { items.Count(&mut count)? };
        let mut names = Vec::new();
        for index in 0..count {
            let mut name = windows_core::PWSTR::null();
            unsafe { items.GetValueAtIndex(index)?.Name(&mut name)? };
            names.push(webview2_com::take_pwstr(name));
        }
        let (places, empty) = taken_out(&names);
        for place in places {
            unsafe { items.RemoveValueAtIndex(place)? };
        }
        unsafe { args.SetHandled(empty) }
    }

    let mut token = 0i64;
    // A developer keeps the whole menu, for Inspect.
    if !cfg!(debug_assertions) {
        let handler = ContextMenuRequestedEventHandler::create(Box::new(|_, args| {
            args.map_or(Ok(()), |args| keep_editing(&args))
        }));
        let registered = core
            .cast::<ICoreWebView2_11>()
            .and_then(|core| unsafe { core.add_ContextMenuRequested(&handler, &mut token) });
        if registered.is_err() {
            // An older WebView2 can only switch the whole menu off.
            unsafe { core.Settings()?.SetAreDefaultContextMenusEnabled(false)? };
        }
    }
    // Outside an exam the diagnostics report is saved this way.
    let handler = DownloadStartingEventHandler::create(Box::new(move |_, args| {
        if let Some(args) = args.filter(|_| exam_running()) {
            unsafe {
                args.SetHandled(true)?;
                args.SetCancel(true)?;
            }
        }
        Ok(())
    }));
    if let Ok(core) = core.cast::<ICoreWebView2_4>() {
        unsafe { core.add_DownloadStarting(&handler, &mut token)? };
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn left(names: &[&str]) -> (Vec<String>, bool) {
        let mut names: Vec<String> = names.iter().map(|name| name.to_string()).collect();
        let (places, empty) = taken_out(&names);
        for place in places {
            names.remove(place as usize);
        }
        (names, empty)
    }

    /// Load again, print, find and the caret of F7 are switched off there, before
    /// the first page is loaded. Editing keys are not part of it.
    #[test]
    fn the_window_is_made_without_the_keys_of_a_browser() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let windows = config["app"]["windows"].as_array().unwrap();
        assert!(!windows.is_empty());
        for window in windows {
            assert_eq!(window["browserAcceleratorKeys"], false);
        }
    }

    #[test]
    fn a_page_has_no_menu() {
        // A separator has no name.
        let page = [
            "back", "forward", "reload", "", "saveAs", "print", "", "share",
        ];
        assert_eq!(left(&page), (vec![], true));
        assert_eq!(left(&[]), (vec![], true));
    }

    #[test]
    fn editing_with_the_mouse_stays() {
        let field = [
            "emoji",
            "",
            "undo",
            "redo",
            "",
            "cut",
            "copy",
            "paste",
            "pasteAndMatchStyle",
            "selectAll",
            "",
            "webSearch",
            "inspectElement",
        ];
        let (names, empty) = left(&field);
        let expected = [
            "undo",
            "redo",
            "cut",
            "copy",
            "paste",
            "pasteAndMatchStyle",
            "selectAll",
        ];
        assert_eq!(names, expected);
        assert!(!empty);
    }

    #[test]
    fn similar_names_are_not_editing() {
        for name in [
            "copyImage",
            "copyLinkLocation",
            "saveImageAs",
            "printPreview",
        ] {
            assert!(!stays_in_menu(name), "{name}");
        }
    }
}
