//! Swipes from the edge of a touch screen, which open the notification centre,
//! the widgets or the taskbar over the exam.
//!
//! Windows lets a window switch them off for itself: only while it is full
//! screen, only for touch, and gone with the window. Taps, scrolling and the
//! pointer are not affected, and there is nothing to put back after a crash.
use windows::Win32::Foundation::HWND;
use windows::Win32::Storage::EnhancedStorage::PKEY_EdgeGesture_DisableTouchWhenFullscreen as OFF_IN_FULL_SCREEN;
use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};

fn switch_off(window: HWND) -> windows::core::Result<()> {
    // SAFETY: plain calls on a window of this process; the store is released
    // before COM is.
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreForWindow(window)?;
        store.SetValue(&OFF_IN_FULL_SCREEN, &PROPVARIANT::from(true))
    }
}

/// For the time that the exam window is full screen. Best effort: a computer
/// without a touch screen has no such swipes, and leaving the exam is recorded.
pub fn block_edge_swipes(hwnd_raw: isize) {
    // SAFETY: balanced below, and only where this call started COM.
    let started = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
    if let Err(error) = switch_off(HWND(hwnd_raw as *mut _)) {
        eprintln!("AMS Access: swipes from the screen's edge stay on: {error}");
    }
    if started {
        unsafe { CoUninitialize() };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::w;
    use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, WS_POPUP};

    #[test]
    fn a_window_keeps_edge_swipes_off() {
        let window = unsafe {
            CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                w!(""),
                WS_POPUP,
                0,
                0,
                10,
                10,
                None,
                None,
                None,
                None,
            )
        }
        .unwrap();
        block_edge_swipes(window.0 as isize);
        let started = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
        let kept = unsafe {
            SHGetPropertyStoreForWindow::<IPropertyStore>(window)
                .and_then(|store| store.GetValue(&OFF_IN_FULL_SCREEN))
        };
        // Windows gives the value back as text, so the types differ.
        let on = PROPVARIANT::from(true).to_string();
        assert_eq!(kept.unwrap().to_string(), on);
        if started {
            unsafe { CoUninitialize() };
        }
        unsafe { DestroyWindow(window) }.unwrap();
    }
}
