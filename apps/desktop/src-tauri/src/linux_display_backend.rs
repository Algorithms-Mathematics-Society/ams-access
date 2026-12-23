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
    fn installed_packages_keep_the_choice_gtk_makes() {
        assert_eq!(required_backend(None), None);
        assert_eq!(required_backend(Some(OsStr::new(""))), None);
    }
}
