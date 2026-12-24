//! What the app itself does about touchpads: the question whether one that is
//! switched off should be switched on, and no enlarging of the page by a pinch.
use gtk::gdk::EventType;
use gtk::glib::Propagation;
use gtk::prelude::*;
use platform_rs::linux::touchpad;

const QUESTION: &str = "The touchpad of this computer is switched off";
const EXPLANATION: &str = "An older version of AMS Access may have done this. You need a touchpad or a mouse for your exam.\n\nPress Enter to switch the touchpad on. If you switched it off yourself, choose Leave it off.";
const FAILED: &str = "The touchpad could not be switched on";
const WHAT_TO_DO: &str = "Open the settings of your computer, choose Mouse and Touchpad, and switch the touchpad on. You can also use a mouse.";

/// Whether the event is two fingers that move apart or together on a touchpad.
fn is_pinch(kind: EventType) -> bool {
    kind == EventType::TouchpadPinch
}

/// WebKit enlarges the page with a pinch, and then a part of the exam is outside
/// the screen. The web views of Windows and macOS have that switched off; the one
/// of Linux has no switch. Not only in full screen: a page that was enlarged
/// before the exam could not be made smaller in it.
pub(crate) fn keep_page_size(webview: &webkit2gtk::WebView) {
    webview.connect_event(|_, event| {
        if is_pinch(event.event_type()) {
            Propagation::Stop
        } else {
            Propagation::Proceed
        }
    });
}

/// Asks before the sign-in screen. See `platform_rs::linux::touchpad` for how the
/// touchpad came to be off. The person may have no working pointer, so Enter is
/// enough of an answer.
pub(crate) fn offer_to_switch_on() {
    let Some(place) = touchpad::switched_off() else {
        touchpad::forget_answer();
        return;
    };
    if touchpad::stays_off() {
        return;
    }
    if let Err(error) = gtk::init() {
        eprintln!("AMS Access: the touchpad is off, and nothing can be shown: {error}");
        return;
    }
    let question = message(gtk::MessageType::Question, QUESTION, EXPLANATION);
    question.add_button("_Leave it off", gtk::ResponseType::Reject);
    question.add_button("_Switch it on", gtk::ResponseType::Accept);
    question.set_default_response(gtk::ResponseType::Accept);
    match answer(&question) {
        gtk::ResponseType::Accept if !touchpad::switch_on(&place) => {
            let failure = message(gtk::MessageType::Warning, FAILED, WHAT_TO_DO);
            failure.add_button("Continue", gtk::ResponseType::Close);
            failure.set_default_response(gtk::ResponseType::Close);
            answer(&failure);
        }
        // Closing the window is no answer: ask again at the next start.
        gtk::ResponseType::Reject => touchpad::keep_off(),
        _ => {}
    }
}

fn message(kind: gtk::MessageType, title: &str, text: &str) -> gtk::MessageDialog {
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        kind,
        gtk::ButtonsType::None,
        title,
    );
    dialog.set_title("AMS Access");
    dialog.set_secondary_text(Some(text));
    dialog
}

fn answer(dialog: &gtk::MessageDialog) -> gtk::ResponseType {
    let answer = dialog.run();
    dialog.close();
    // The window goes once GTK has handled its events.
    while gtk::events_pending() {
        gtk::main_iteration();
    }
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_pinch_is_kept_from_the_page() {
        assert!(is_pinch(EventType::TouchpadPinch));
        for kind in [
            EventType::MotionNotify,
            EventType::ButtonPress,
            EventType::ButtonRelease,
            EventType::Scroll,
            EventType::TouchpadSwipe,
            EventType::TouchUpdate,
            EventType::KeyPress,
        ] {
            assert!(!is_pinch(kind), "{kind:?}");
        }
    }
}
