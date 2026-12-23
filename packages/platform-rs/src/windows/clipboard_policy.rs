//! What a change of the clipboard during an exam means.

/// What was put there, as far as the list of formats says. Never the content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Format {
    Image,
    Text,
    Other,
}

/// The kind of event and its severity. `other_app_in_front` is false while
/// Windows names no window in front, as when the desktop changes for a moment.
pub(super) fn meaning(
    format: Format,
    from_exam: bool,
    other_app_in_front: bool,
) -> (&'static str, &'static str) {
    match format {
        Format::Image => ("clipboard_capture_image", "high"),
        // Copying in the exam is allowed, whatever is in front by now.
        Format::Text if from_exam => ("clipboard_write", "info"),
        Format::Text if other_app_in_front => ("clipboard_external_write", "high"),
        Format::Text => ("clipboard_write", "medium"),
        Format::Other => ("clipboard_write", "info"),
    }
}

/// Whether the process that owns the clipboard belongs to the exam. The page
/// copies through WebView2's own browser process, so the window of the exam
/// never is the owner. 0 stands for a process that is not known: programs can
/// write to the clipboard without naming a window.
pub(super) fn from_exam(owner: u32, app: u32, browser: u32) -> bool {
    owner != 0 && (owner == app || owner == browser)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_in_the_exam_is_no_suspicion() {
        for other_app_in_front in [false, true] {
            let got = meaning(Format::Text, from_exam(20, 10, 20), other_app_in_front);
            assert_eq!(got, ("clipboard_write", "info"));
        }
    }

    #[test]
    fn text_of_another_program_is_still_noticed() {
        for owner in [0, 30] {
            let ours = from_exam(owner, 10, 20);
            assert!(!ours, "{owner}");
            let got = meaning(Format::Text, ours, true);
            assert_eq!(got, ("clipboard_external_write", "high"));
            let got = meaning(Format::Text, ours, false);
            assert_eq!(got, ("clipboard_write", "medium"));
        }
        // The browser process is not known yet.
        assert!(!from_exam(0, 10, 0));
    }

    #[test]
    fn a_picture_is_a_screenshot() {
        assert_eq!(meaning(Format::Image, false, false).1, "high");
    }
}
