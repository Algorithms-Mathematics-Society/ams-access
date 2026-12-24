//! Keeps the outermost pixels of the full-screen exam window usable.
//!
//! The exam window has no title bar. Tauri gives such a window invisible
//! resize handles, five pixels wide: it shows a resize arrow there and keeps
//! the click from the page. It does this in full screen too, where nothing can
//! be resized, and where a pointer pushed against the edge of the screen is on
//! exactly those pixels: a scroll bar there would not answer.
//!
//! Tauri's handlers are connected before the app can add its own, so they
//! cannot be preceded on their own signals. GTK emits the general `event`
//! signal first, and that is where full screen hands the pointer to WebKit.
use gtk::gdk::{Event, EventType, WindowState};
use gtk::glib::{gobject_ffi::GTypeInstance, translate::ToGlibPtr, Propagation};
use gtk::prelude::*;
use std::panic::{catch_unwind, AssertUnwindSafe};

/// Which handler of the web view's class receives the event.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PointerEvent {
    Press,
    Motion,
}

const PRIMARY_BUTTON: u32 = 1;

/// The pointer events Tauri's resize handles would take in this window state.
fn claimed_by_resize_handles(
    kind: EventType,
    button: Option<u32>,
    window: WindowState,
) -> Option<PointerEvent> {
    if !window.contains(WindowState::FULLSCREEN) {
        return None;
    }
    match kind {
        // A double click repeats its second press under a type of its own.
        EventType::ButtonPress | EventType::DoubleButtonPress | EventType::TripleButtonPress => {
            (button == Some(PRIMARY_BUTTON)).then_some(PointerEvent::Press)
        }
        EventType::MotionNotify => Some(PointerEvent::Motion),
        _ => None,
    }
}

/// Runs WebKit's own handler for the event, without the handlers other code
/// connected to the signal.
fn deliver_to_webkit(webview: &webkit2gtk::WebView, event: &Event, kind: PointerEvent) {
    let widget: *mut gtk::ffi::GtkWidget = webview.upcast_ref::<gtk::Widget>().to_glib_none().0;
    let event: *const gtk::gdk::ffi::GdkEvent = event.to_glib_none().0;
    let event = event.cast_mut();
    // SAFETY: `widget` is a live GtkWidget, so its class starts with
    // GtkWidgetClass. Each handler gets the event type it is declared for:
    // `kind` was derived from this event's own type.
    unsafe {
        let class = (*widget.cast::<GTypeInstance>())
            .g_class
            .cast::<gtk::ffi::GtkWidgetClass>();
        match kind {
            PointerEvent::Press => {
                if let Some(handler) = (*class).button_press_event {
                    handler(widget, event.cast());
                }
            }
            PointerEvent::Motion => {
                if let Some(handler) = (*class).motion_notify_event {
                    handler(widget, event.cast());
                }
            }
        }
    }
}

fn window_state(webview: &webkit2gtk::WebView) -> WindowState {
    webview
        .toplevel()
        .and_then(|toplevel| toplevel.window())
        .map_or(WindowState::empty(), |window| window.state())
}

pub(crate) fn keep_usable(webview: &webkit2gtk::WebView) {
    webview.connect_event(|webview, event| {
        // GTK calls this from C: a panic must not cross that boundary.
        catch_unwind(AssertUnwindSafe(|| {
            match claimed_by_resize_handles(
                event.event_type(),
                event.button(),
                window_state(webview),
            ) {
                Some(kind) => {
                    deliver_to_webkit(webview, event, kind);
                    Propagation::Stop
                }
                None => Propagation::Proceed,
            }
        }))
        .unwrap_or(Propagation::Proceed)
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXAM: WindowState = WindowState::FULLSCREEN.union(WindowState::ABOVE);

    #[test]
    fn a_full_screen_window_hands_primary_presses_and_motion_to_the_page() {
        for press in [
            EventType::ButtonPress,
            EventType::DoubleButtonPress,
            EventType::TripleButtonPress,
        ] {
            assert_eq!(
                claimed_by_resize_handles(press, Some(PRIMARY_BUTTON), EXAM),
                Some(PointerEvent::Press)
            );
        }
        assert_eq!(
            claimed_by_resize_handles(EventType::MotionNotify, None, EXAM),
            Some(PointerEvent::Motion)
        );
    }

    #[test]
    fn a_window_that_can_be_resized_keeps_its_handles() {
        for state in [
            WindowState::empty(),
            WindowState::ABOVE,
            WindowState::MAXIMIZED,
        ] {
            assert_eq!(
                claimed_by_resize_handles(EventType::ButtonPress, Some(PRIMARY_BUTTON), state),
                None
            );
            assert_eq!(
                claimed_by_resize_handles(EventType::MotionNotify, None, state),
                None
            );
        }
    }

    #[test]
    fn events_the_handles_never_take_follow_the_normal_path() {
        for button in [None, Some(2), Some(3), Some(8), Some(9)] {
            assert_eq!(
                claimed_by_resize_handles(EventType::ButtonPress, button, EXAM),
                None
            );
        }
        for kind in [
            EventType::ButtonRelease,
            EventType::KeyPress,
            EventType::Scroll,
            EventType::TouchBegin,
            EventType::FocusChange,
        ] {
            assert_eq!(
                claimed_by_resize_handles(kind, Some(PRIMARY_BUTTON), EXAM),
                None
            );
        }
    }
}
