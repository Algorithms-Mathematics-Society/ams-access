//! The display protocol of the AppImage.
//!
//! On a Wayland desktop the exam window can only stay above other windows as
//! an X11 client, through XWayland: Wayland itself has no such request, and GTK
//! ignores it there. AppImages always ran that way, because the script Tauri's
//! bundler puts in them chose X11. Since Tauri 2.12 the script leaves the choice
//! to GTK, which prefers Wayland, so the app makes it instead.
use std::ffi::OsStr;

/// Set by the AppImage's own start script to the folder it is mounted on.
const APPIMAGE_ROOT: &str = "APPDIR";
const GDK_BACKEND: &str = "GDK_BACKEND";

fn required_backend(appimage_root: Option<&OsStr>) -> Option<&'static str> {
    appimage_root.filter(|root| !root.is_empty()).map(|_| "x11")
}

/// Must run before GTK starts, and before the first thread: it changes the
/// environment, which WebKit's own processes inherit.
pub(crate) fn select() {
    if let Some(backend) = required_backend(std::env::var_os(APPIMAGE_ROOT).as_deref()) {
        std::env::set_var(GDK_BACKEND, backend);
    }
}

/// The window library reads the keyboard of an X11 desktop on a thread of its
/// own. Xlib allows a second thread only after this call, which must be the
/// first one to it. From libX11 1.8 on Xlib does it by itself; Ubuntu 22.04
/// has 1.7.
pub(crate) fn allow_x11_threads() {
    // Without the library this is a Wayland desktop, and nothing uses X11.
    if let Ok(xlib) = x11_dl::xlib::Xlib::open() {
        // SAFETY: takes nothing, and may be called again. GTK keeps the library
        // loaded, so the setting stays when `xlib` goes.
        unsafe { (xlib.XInitThreads)() };
    }
}

/// Ends the start with an explanation when an AppImage cannot draw at all: on a
/// Wayland desktop without XWayland it would end without a word. To be called
/// after the two above, and before anything is changed on the computer.
pub(crate) fn require_x11() {
    if std::env::var_os(GDK_BACKEND).as_deref() != Some(OsStr::new("x11")) || x11_answers() {
        return;
    }
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|name| !name.is_empty());
    let reason = without_x11(wayland);
    eprintln!("AMS Access could not start: {reason}");
    if wayland {
        // Only this message may use Wayland. The app ends with it.
        std::env::set_var(GDK_BACKEND, "wayland");
        if !crate::show_linux_message(reason) {
            notify(reason);
        }
    }
    std::process::exit(1);
}

fn without_x11(wayland: bool) -> &'static str {
    if wayland {
        "This desktop runs without XWayland, which the AppImage of AMS Access needs to keep the exam window in front.\n\nInstall the package \"xwayland\" (on Fedora \"xorg-x11-server-Xwayland\"), log out and in again, then open AMS Access. Or install AMS Access from its .deb or .rpm package instead, or choose an X11 session when you log in."
    } else {
        "No desktop was found. Open AMS Access from the desktop of this computer, not from a remote or text session."
    }
}

/// Asks as GTK will. Starts XWayland where the desktop does so on demand.
fn x11_answers() -> bool {
    // Without the library nothing is known: GTK decides, as before.
    let Ok(xlib) = x11_dl::xlib::Xlib::open() else {
        return true;
    };
    // SAFETY: opens the display the environment names, and closes only that one.
    unsafe {
        let display = (xlib.XOpenDisplay)(std::ptr::null());
        if display.is_null() {
            return false;
        }
        (xlib.XCloseDisplay)(display);
    }
    true
}

/// A notification of the desktop, which needs no window. Best effort.
fn notify(text: &str) {
    use gtk::gio::prelude::*;
    use gtk::glib::{Variant, VariantDict};
    let Ok(session) =
        gtk::gio::bus_get_sync(gtk::gio::BusType::Session, gtk::gio::Cancellable::NONE)
    else {
        return;
    };
    let message: Variant = (
        "AMS Access",
        0u32,
        "dialog-error",
        "AMS Access could not start",
        text,
        Vec::<String>::new(),
        VariantDict::new(None),
        0i32,
    )
        .to_variant();
    let sent = session.call_sync(
        Some("org.freedesktop.Notifications"),
        "/org/freedesktop/Notifications",
        "org.freedesktop.Notifications",
        "Notify",
        Some(&message),
        None,
        gtk::gio::DBusCallFlags::NONE,
        3000,
        gtk::gio::Cancellable::NONE,
    );
    if let Err(error) = sent {
        eprintln!("The desktop took no notification: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_appimage_draws_through_x11() {
        assert_eq!(
            required_backend(Some(OsStr::new("/tmp/.mount_AMSabc"))),
            Some("x11")
        );
    }

    #[test]
    fn a_start_without_x11_says_what_to_do() {
        assert!(without_x11(true).contains("Install the package \"xwayland\""));
        assert!(without_x11(false).contains("from the desktop of this computer"));
    }

    #[test]
    fn installed_packages_keep_the_choice_gtk_makes() {
        assert_eq!(required_backend(None), None);
        assert_eq!(required_backend(Some(OsStr::new(""))), None);
    }
}
