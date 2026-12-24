//! Brings the exam back when another program gets in front of it.
//!
//! On the GNOME desktop the overview stays open while the fingers of a swipe
//! are down, and a click in its bar of programs puts one in front of the exam.
//! The overview is closed whenever it opens, so there would be no way back.
//!
//! A program may not raise itself there, but there are two ways that work. On
//! X11, which the AppImage uses, the desktop follows the request of a taskbar.
//! On Wayland a new window gets the front, and the window it belongs to comes
//! with it. The page still reports that the exam was left.
//!
//! Only for GNOME Shell. It draws the system's password questions itself; on
//! other desktops they are windows, and this would push them away.
use gtk::gdk::{self, WindowState};
use gtk::glib::{self, ControlFlow};
use gtk::prelude::*;
use std::time::Duration;
use x11_dl::xlib;

/// How often it is looked, and how long the desktop has for an answer.
const LOOK: Duration = Duration::from_millis(150);
/// After so many looks in a row it is asked only at every tenth: the screen is
/// locked, or the system has a question of its own.
const PATIENT: u32 = 20;
/// "I am a taskbar": the desktop follows it without asking when the last key
/// was pressed.
const FROM_A_TASKBAR: libc::c_long = 2;

/// Looks for as long as `locked` says that the exam is on. On GTK's thread.
pub(crate) fn keep(
    exam: gtk::Window,
    locked: impl Fn() -> bool + 'static,
    is_gnome: impl Fn() -> bool + 'static,
) {
    let mut helper = None;
    let mut behind = 0;
    glib::timeout_add_local(LOOK, move || {
        // Once it is gone, the front goes to the exam. That takes a moment.
        let helped = helper.take().map(close).is_some();
        if !locked() {
            return ControlFlow::Break;
        }
        if !is_gnome() || one_of_ours_in_front() {
            behind = 0;
        } else if !helped {
            if asks(behind) {
                helper = bring_back(&exam);
            }
            behind = behind.saturating_add(1);
        }
        ControlFlow::Continue
    });
}

/// Whether to ask at this look, the first one that found the exam behind being 0.
fn asks(behind: u32) -> bool {
    behind < PATIENT || behind.is_multiple_of(10)
}

/// An open menu of the page does not count as leaving: the window under it
/// stays the one in front.
fn one_of_ours_in_front() -> bool {
    gtk::Window::list_toplevels()
        .iter()
        .filter_map(|widget| widget.window())
        .any(|window| window.state().contains(WindowState::FOCUSED))
}

fn bring_back(exam: &gtk::Window) -> Option<gtk::Window> {
    let window = exam.window()?;
    if let Some(window) = window.downcast_ref::<gdkx11::X11Window>() {
        if !ask_as_a_taskbar(window.xid()) {
            eprintln!("[ams][front] the desktop could not be asked");
        }
        return None;
    }
    let helper = gtk::Window::new(gtk::WindowType::Toplevel);
    helper.set_transient_for(Some(exam));
    helper.set_decorated(false);
    helper.set_default_size(1, 1);
    helper.set_app_paintable(true);
    helper.set_visual(clear_visual(&helper).as_ref());
    helper.show();
    Some(helper)
}

/// Nothing is painted in it, so it cannot be seen.
fn clear_visual(window: &gtk::Window) -> Option<gdk::Visual> {
    GtkWindowExt::screen(window)?.rgba_visual()
}

fn close(helper: gtk::Window) {
    // SAFETY: made here, and nothing else holds it.
    unsafe { helper.destroy() }
}

fn ask_as_a_taskbar(window: xlib::Window) -> bool {
    let Ok(x) = xlib::Xlib::open() else {
        return false;
    };
    // SAFETY: the connection is our own and closed here. The message is a
    // complete XClientMessageEvent in 32-bit format, which has five longs.
    unsafe {
        let display = (x.XOpenDisplay)(std::ptr::null());
        if display.is_null() {
            return false;
        }
        let mut data = xlib::ClientMessageData::new();
        data.set_long(0, FROM_A_TASKBAR);
        let mut event = xlib::XEvent {
            client_message: xlib::XClientMessageEvent {
                type_: xlib::ClientMessage,
                serial: 0,
                send_event: xlib::True,
                display,
                window,
                message_type: (x.XInternAtom)(display, c"_NET_ACTIVE_WINDOW".as_ptr(), xlib::False),
                format: 32,
                data,
            },
        };
        let sent = (x.XSendEvent)(
            display,
            (x.XDefaultRootWindow)(display),
            xlib::False,
            xlib::SubstructureNotifyMask | xlib::SubstructureRedirectMask,
            &mut event,
        );
        (x.XSync)(display, xlib::False);
        (x.XCloseDisplay)(display);
        sent != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_asks_at_once_and_goes_on_more_slowly() {
        assert!((0..PATIENT).all(asks));
        let later = (PATIENT..PATIENT + 100).filter(|&look| asks(look)).count();
        assert_eq!(later, 10);
        assert!(asks(u32::MAX - 5));
    }

    /// The exam of `scripts/system-tests/gnome-overview`, which puts another
    /// program in front of it and looks what happens.
    #[test]
    #[ignore = "needs a GNOME Shell of its own"]
    fn an_exam_window_for_the_system_test() {
        gtk::init().unwrap();
        let exam = gtk::Window::new(gtk::WindowType::Toplevel);
        exam.set_title("exam");
        let list = gtk::ComboBoxText::new();
        list.append_text("C++");
        list.append_text("Python");
        exam.add(&list);
        exam.set_keep_above(true);
        exam.fullscreen();
        exam.show_all();
        let start = std::time::Instant::now();
        let kept = std::env::var_os("KEEP").is_some();
        let before = Duration::from_secs(2);
        keep(exam, || true, move || kept && start.elapsed() > before);
        gtk::main();
    }
}
