//! A message when the window cannot be made. The window library stops the program
//! in that case, and a release has no console: the student would see nothing.

use std::sync::atomic::{AtomicBool, Ordering};

static WINDOW_READY: AtomicBool = AtomicBool::new(false);

/// From here a fault is no longer about the start, and nothing is shown.
pub(crate) fn window_is_ready() {
    WINDOW_READY.store(true, Ordering::SeqCst);
}

fn message(reason: &str) -> String {
    // Enough for the person who helps, without filling the screen.
    let reason: String = reason.trim().chars().take(300).collect();
    format!(
        "AMS Access could not open its window.\n\nRestart this computer, then open AMS Access again. If it still does not open, ask your invigilator for another computer.\n\nFor the person who helps you: {reason}"
    )
}

/// Call on the thread that makes the window. Faults of other threads do not stop
/// the start, so they are only written down, as before.
pub(crate) fn explain(show: impl Fn(&str) + Send + Sync + 'static) {
    let window_thread = std::thread::current().id();
    let shown = AtomicBool::new(false);
    let write_down = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |fault| {
        write_down(fault);
        if WINDOW_READY.load(Ordering::SeqCst)
            || std::thread::current().id() != window_thread
            || shown.swap(true, Ordering::SeqCst)
        {
            return;
        }
        let payload = fault.payload();
        let reason = payload
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| payload.downcast_ref::<&str>().copied())
            .unwrap_or("no reason given");
        show(&message(reason));
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// The hook belongs to the whole program, so each case has a program of its own.
    fn shown_when(case: &str) -> String {
        let output = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "startup_failure::tests::a_start_that_fails"])
            .args(["--nocapture", "--test-threads=1"])
            .env("AMS_START_CASE", case)
            .output()
            .unwrap();
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    #[test]
    fn a_start_that_fails() {
        let Ok(case) = std::env::var("AMS_START_CASE") else {
            return;
        };
        explain(|text| println!("SHOWN[{text}]"));
        let fail = || {
            let _ = std::panic::catch_unwind(|| panic!("Failed to setup app: {}", "no folder"));
        };
        match case.as_str() {
            "window" => {
                fail();
                fail();
            }
            "thread" => std::thread::spawn(fail).join().unwrap(),
            "later" => {
                window_is_ready();
                fail();
            }
            other => panic!("unknown case {other}"),
        }
    }

    #[test]
    fn the_student_is_told_once_when_the_window_cannot_be_made() {
        let shown = shown_when("window");
        assert_eq!(shown.matches("SHOWN[").count(), 1, "{shown}");
        assert!(shown.contains("could not open its window"), "{shown}");
        assert!(shown.contains("Failed to setup app: no folder"), "{shown}");
    }

    #[test]
    fn a_fault_beside_the_start_or_after_it_shows_nothing() {
        for case in ["thread", "later"] {
            let shown = shown_when(case);
            assert!(shown.contains("a_start_that_fails"), "{shown}");
            assert!(!shown.contains("SHOWN["), "{case}: {shown}");
        }
    }

    #[test]
    fn a_long_reason_is_cut_between_letters() {
        assert!(message(&"\u{905}".repeat(5000)).chars().count() < 700);
    }
}
