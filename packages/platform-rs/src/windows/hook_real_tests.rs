//! The keyboard hook on a real Windows desktop: a window of this test program in
//! front, and the key A pressed in it. Only where it is asked for, because it
//! takes the keyboard for some seconds.

use super::*;
use std::time::{Duration, Instant};
use windows::core::w;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    keybd_event, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_A, VK_F24, VK_MENU,
};
use windows::Win32::UI::Input::{
    RegisterRawInputDevices, RAWINPUTDEVICE, RAWINPUTDEVICE_FLAGS, RIDEV_DEVNOTIFY, RIDEV_REMOVE,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DestroyWindow, DispatchMessageW, PeekMessageW, SetForegroundWindow, MSG,
    PM_REMOVE, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
};

/// Like a window that works on its messages, for so long.
fn live(time: Duration) {
    let end = Instant::now() + time;
    while Instant::now() < end {
        let mut message = MSG::default();
        while unsafe { PeekMessageW(&mut message, None, 0, 0, PM_REMOVE) }.as_bool() {
            unsafe { DispatchMessageW(&message) };
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn press(key: u8) {
    for flags in [KEYBD_EVENT_FLAGS(0), KEYEVENTF_KEYUP] {
        unsafe { keybd_event(key, 0, flags, 0) };
        live(Duration::from_millis(100));
    }
}

/// Presses A until the hook is in this state.
fn press_until(expected: KeyboardHookHealth) {
    let started = Instant::now();
    while keyboard_hook_health() != expected {
        let seen = keyboard_hook_delivery_diagnostics();
        assert!(
            started.elapsed() < Duration::from_secs(20),
            "not {expected:?}: {seen:?}, in front: {}",
            exam_has_focus()
        );
        press(VK_A.0 as u8);
    }
    println!("{expected:?} after {:?}", started.elapsed());
}

/// F24 as fast as Windows takes it, over at least two renewals. No program uses it.
fn no_key_is_missed_while_the_hook_is_renewed() {
    let calls = || keyboard_hook_delivery_diagnostics().callback_count;
    let before = calls();
    let started = Instant::now();
    let mut sent = 0;
    while started.elapsed() < Duration::from_millis(2 * hook_lifecycle::RENEW_INTERVAL_MS + 500) {
        for flags in [KEYBD_EVENT_FLAGS(0), KEYEVENTF_KEYUP] {
            unsafe { keybd_event(VK_F24.0 as u8, 0, flags, 0) };
            sent += 1;
        }
        live(Duration::from_millis(1));
    }
    live(Duration::from_millis(1_000));
    let seen = calls() - before;
    println!("{sent} key movements, {seen} calls of the hook");
    assert!(
        seen >= sent,
        "{sent} key movements, {seen} calls of the hook"
    );
}

/// As the window library does by default. Windows then does not call hooks of
/// this program while its window has the focus.
fn ask_for_raw_keys(flags: RAWINPUTDEVICE_FLAGS, window: HWND) {
    let keyboard = RAWINPUTDEVICE {
        usUsagePage: 1,
        usUsage: 6,
        dwFlags: flags,
        hwndTarget: window,
    };
    let size = std::mem::size_of::<RAWINPUTDEVICE>() as u32;
    unsafe { RegisterRawInputDevices(&[keyboard], size) }.unwrap();
}

#[test]
fn a_hook_windows_does_not_call_is_noticed_and_a_working_one_is_not_suspected() {
    if std::env::var_os("AMS_TEST_REAL_KEYBOARD").is_none() {
        return;
    }
    let _sessions = hook_delivery::TEST_LOCK.lock().unwrap();
    // Another test's window would take the focus.
    let _desktop = window_real_tests::alone_on_the_desktop();
    let style = WS_POPUP | WS_VISIBLE;
    let (class, name) = (w!("STATIC"), w!("AMS test"));
    let window = unsafe {
        CreateWindowExW(
            WS_EX_TOPMOST,
            class,
            name,
            style,
            0,
            0,
            200,
            200,
            None,
            None,
            None,
            None,
        )
    }
    .unwrap();
    let started = Instant::now();
    while !exam_has_focus() {
        assert!(started.elapsed() < Duration::from_secs(10), "not in front");
        // Windows lets only the program with the last key press come forward.
        press(VK_MENU.0 as u8);
        let _ = unsafe { SetForegroundWindow(window) };
        live(Duration::from_millis(100));
    }

    assert!(enable_keyboard_intercept().active);
    let working = Instant::now();
    while working.elapsed() < Duration::from_secs(8) {
        press(VK_A.0 as u8);
        assert_eq!(keyboard_hook_health(), KeyboardHookHealth::Ready);
    }
    let seen = keyboard_hook_delivery_diagnostics();
    assert!(seen.callback_count >= 20, "{seen:?}");
    no_key_is_missed_while_the_hook_is_renewed();

    ask_for_raw_keys(RIDEV_DEVNOTIFY, window);
    press_until(KeyboardHookHealth::KeysPassed);
    assert!(keyboard_hook_ready(), "it keeps nobody out");
    let status = keyboard_hook_delivery_diagnostics().status;
    assert_eq!(status, DeliveryStatus::KeysPassed);

    ask_for_raw_keys(RIDEV_REMOVE, HWND::default());
    press_until(KeyboardHookHealth::Ready);
    disable_keyboard_intercept();
    let _ = unsafe { DestroyWindow(window) };
}
