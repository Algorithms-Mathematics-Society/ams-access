//! What watches the exam window on Windows while the lockdown is on.
use crate::{
    exam_watch, lockdown_lifecycle, record_violation, record_watcher_event,
    request_windows_capture_protection, when_watching, LOCKDOWN_ENGAGED, LOCKDOWN_GENERATION,
    LOCKDOWN_REQUIRES_KEYBOARD,
};
use std::sync::atomic::Ordering;
use std::time::Instant;
use tauri::Manager;

fn execute_kiosk_action(
    app: &tauri::AppHandle,
    exam_hwnd: isize,
    action: platform_rs::kiosk::Action,
) {
    use platform_rs::kiosk::Action;
    use tauri::{Emitter, Manager};
    match action {
        // `FocusWatch` has told those to the record.
        Action::Left { .. } | Action::Back => {}
        Action::ReassertFullscreen => {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.set_fullscreen(true);
            }
            // Without effect while the window counts as full screen, also when
            // the display has another size by now.
            platform_rs::windows::cover_display(exam_hwnd);
        }
        Action::ReassertAlwaysOnTop => {
            // The window library does nothing when it believes the window is on
            // top already.
            platform_rs::windows::put_on_top(exam_hwnd);
        }
        Action::NudgeForeground => platform_rs::windows::set_exam_foreground(exam_hwnd),
        Action::Report { event, detail } => {
            // One record per incident. Both streams upload to the same
            // route, so writing to both sent every report twice.
            record_watcher_event(
                Some(app),
                event,
                detail,
                serde_json::json!({ "severity": "info", "source": "kiosk" }),
            );
            let _ = app.emit(
                "lockdown-event",
                serde_json::json!({ "kind": event, "detail": detail }),
            );
        }
    }
}

/// Records a change around the exam. Nothing here stops the candidate.
fn record_surroundings_change(app: &tauri::AppHandle, change: platform_rs::surroundings::Change) {
    use platform_rs::surroundings::Change;
    use tauri::Emitter;
    let (kind, detail, payload) = match change {
        // The Mac app tells the page the same way: it shows a notice, reports
        // the incident and asks the server for the time.
        Change::Slept { secs } => {
            let detail = format!("The computer was asleep for {secs}s during the exam");
            let _ = app.emit(
                "lockdown-event",
                serde_json::json!({
                    "kind": "system_woke",
                    "detail": detail,
                    "payload": { "slept_secs": secs, "computer": "The Windows computer" },
                }),
            );
            (
                "system_sleep",
                detail,
                serde_json::json!({ "slept_secs": secs, "source": "platform_power" }),
            )
        }
        Change::Displays { before, now } => (
            "display_configuration_changed",
            format!("Displays connected: {before} before, {now} now"),
            serde_json::json!({
                "severity": if now > before { "warning" } else { "info" },
                "before": before,
                "now": now,
            }),
        ),
        Change::Mirrored {
            before,
            now,
            certain,
        } => {
            let doubt = match certain {
                true => "",
                false => ". Windows is not sure that they are there",
            };
            let detail = format!(
                "Screens that repeat the picture of another one: {before} before, {now} now{doubt}"
            );
            (
                "display_configuration_changed",
                detail,
                serde_json::json!({
                    "severity": if now > before && certain { "warning" } else { "info" },
                    "mirrored_before": before,
                    "mirrored": now,
                }),
            )
        }
        Change::RemoteStarted => (
            "remote_session_started",
            "The exam is shown on another computer through Remote Desktop".to_owned(),
            serde_json::json!({ "severity": "high" }),
        ),
        Change::RemoteEnded => (
            "remote_session_ended",
            "The exam is shown on this computer again".to_owned(),
            serde_json::json!({ "severity": "info" }),
        ),
    };
    record_watcher_event(Some(app), kind, &detail, payload);
}

/// The record for a change of the keyboard hook during an exam.
fn keyboard_hook_event(
    before: platform_rs::windows::KeyboardHookHealth,
    now: platform_rs::windows::KeyboardHookHealth,
) -> (&'static str, &'static str) {
    use platform_rs::windows::KeyboardHookHealth::{KeysPassed, Ready, Unavailable};
    match (before, now) {
        (_, Unavailable) => (
            "keyboard_hook_degraded",
            "Keyboard hook unavailable or renewal failed; protection is degraded",
        ),
        (_, KeysPassed) => (
            "keyboard_hook_degraded",
            "Windows does not call the keyboard hook: keys pressed in the exam window passed it, also after it was installed again",
        ),
        (KeysPassed, Ready) => (
            "keyboard_hook_recovered",
            "Windows calls the keyboard hook again",
        ),
        (_, Ready) => (
            "keyboard_hook_recovered",
            "Keyboard hook installed again; callback delivery remains unverified",
        ),
    }
}

pub(crate) fn start_windows_monitors(app: &tauri::AppHandle, generation: u64) {
    // Capture affinity is advisory; log and publish its result even without an HWND.
    request_windows_capture_protection(app, "monitor_start");
    let policies = platform_rs::windows::other_policies();
    if !policies.is_empty() {
        record_watcher_event(
            Some(app),
            "webview_policy_present",
            "Policies on this computer change the webview of the exam",
            serde_json::json!({ "severity": "low", "policies": policies }),
        );
    }
    let kept = platform_rs::windows::take_kept_settings();
    if !kept.is_empty() {
        record_watcher_event(
            Some(app),
            "desktop_setting_kept",
            "Settings an earlier exam had changed were changed again by somebody, and stay so",
            serde_json::json!({ "severity": "info", "settings": kept }),
        );
    }
    if platform_rs::windows::take_unreadable_recovery() {
        record_watcher_event(
            Some(app),
            "desktop_recovery_unreadable",
            "The note of what an earlier exam had changed in Windows was damaged and is set aside; some of these settings may still be changed",
            serde_json::json!({ "severity": "info" }),
        );
    }
    // Start the virtual desktop guard for the exam window when an HWND exists.
    if let Some(win) = app.get_webview_window("main") {
        if let Ok(hwnd) = win.hwnd() {
            platform_rs::windows::spawn_virtual_desktop_guard(hwnd.0 as isize);
            platform_rs::windows::block_edge_swipes(hwnd.0 as isize);
            // Brings the exam back within moments. The watch below looks up what was
            // in front of it.
            let left_for = platform_rs::windows::spawn_front_watch(hwnd.0 as isize);

            // F6: native clipboard monitor. Subscribes to WM_CLIPBOARDUPDATE and
            // emits classified clipboard events (image capture / external write /
            // write) as proctoring audit events. Metadata only, never reads
            // clipboard contents. Register the callback once, then start the
            // message-only-window monitor for the exam HWND.
            let cb_app = app.clone();
            platform_rs::windows::set_clipboard_event_callback(move |kind, detail, payload| {
                let payload: serde_json::Value =
                    serde_json::from_str(&payload).unwrap_or_else(|_| serde_json::json!({}));
                record_watcher_event(Some(&cb_app), kind, detail, payload);
            });
            platform_rs::windows::start_clipboard_monitor(hwnd.0 as isize);

            // F11: injected-keystroke rejection. The LL keyboard hook swallows any
            // synthetic (SendInput/keybd_event) keystroke during lockdown and raises
            // this callback so the blocked attempt is recorded as a proctoring
            // violation. Emission is throttled (once/sec) inside platform-rs.
            let inj_app = app.clone();
            platform_rs::windows::set_injected_input_callback(move |kind, detail| {
                when_watching(|| {
                    record_violation(Some(&inj_app), kind, detail);
                    // An on-screen keyboard counts too. Without a word, whoever
                    // uses one only sees that nothing is typed. Not on this
                    // thread: Windows waits for it at every key.
                    let app = inj_app.clone();
                    tauri::async_runtime::spawn(async move {
                        use tauri::Emitter;
                        let _ = app.emit(
                            "lockdown-event",
                            serde_json::json!({ "kind": "injected_input", "detail": "" }),
                        );
                    });
                });
            });

            // F1 + kiosk: native focus watchdog. Re-asserts fullscreen/foreground
            // (drift-checked, flicker-safe) and says who has the keyboard.
            // Posture is DETECT-AND-REPORT: CAD/Win+L are unblockable from user
            // mode (see windows-fullscreen-kiosk spec §1); we never claim to block
            // them and never auto-end a contest. What is due and what has to be
            // done is decided in platform_rs::focus_watch, what is recorded in
            // platform_rs::leaving; this thread only observes and executes.
            // Each watchdog belongs to exactly one lifecycle generation.
            let app_handle = app.clone();
            let hwnd_raw = hwnd.0 as isize;
            std::thread::spawn(move || {
                use platform_rs::focus_watch::{FocusWatch, BETWEEN_LOOKS};
                use platform_rs::leaving::{changes, steady_ms, Change};
                use tauri::Manager;
                let clock = || steady_ms(Instant::now());
                let mut focus = FocusWatch::new(clock());
                let mut hook_health = platform_rs::windows::KeyboardHookHealth::Ready;
                let mut windows = platform_rs::windows::WindowWatch::new(hwnd_raw);
                let mut around = platform_rs::surroundings::Surroundings::new(
                    platform_rs::windows::surroundings(),
                );
                loop {
                    let paused_at = platform_rs::windows::surroundings().up_ms;
                    left_for.wait(focus.pause(clock()));
                    let due = focus.due(clock());
                    let changed = due.focus.then(|| {
                        let moment = platform_rs::windows::surroundings();
                        around.look(moment, moment.up_ms.saturating_sub(paused_at))
                    });
                    if !LOCKDOWN_ENGAGED.load(Ordering::SeqCst)
                        || LOCKDOWN_GENERATION.load(Ordering::SeqCst) != generation
                    {
                        break;
                    }
                    let input = due.focus.then(|| {
                        let now_ms = clock();
                        let (exam, null, window, secure, name) =
                            platform_rs::windows::observe_foreground(hwnd_raw);
                        let is_fullscreen = app_handle
                            .get_webview_window("main")
                            .map(|w| w.is_fullscreen().unwrap_or(true))
                            .unwrap_or(true)
                            && platform_rs::windows::exam_covers_display(hwnd_raw);
                        platform_rs::kiosk::TickInput {
                            now_ms,
                            exam_is_foreground: exam,
                            exam_has_keyboard: platform_rs::windows::exam_has_keyboard(hwnd_raw),
                            foreground_is_null: null,
                            foreground_hwnd: window,
                            foreground_is_secure_system: secure,
                            foreground_process: name,
                            is_fullscreen,
                            is_always_on_top: platform_rs::windows::is_on_top(hwnd_raw),
                        }
                    });
                    // What the exam was left for since the last time, then what is there now.
                    let left = FocusWatch::to_look_up(left_for.take());
                    let was_left = !left.is_empty();
                    let looks: Vec<_> = left
                        .iter()
                        .map(Some)
                        .chain(due.windows.then_some(None))
                        .map(|left| {
                            let began = Instant::now();
                            let seen = windows.look(clock(), left);
                            (began, left.map(|left| left.at), seen)
                        })
                        .collect();
                    // Serialize the final ownership check and mutations with
                    // teardown. An earlier observation may outlive its session.
                    let owner = lockdown_lifecycle()
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    if !owner.active || owner.generation != generation {
                        break;
                    }
                    for change in changed.into_iter().flatten() {
                        record_surroundings_change(&app_handle, change);
                    }
                    let to_do = input.map(|input| focus.focus(input, changes()));
                    for (began, about, seen) in looks {
                        windows.put(seen.order);
                        let (programs, other) = (seen.programs, seen.other_account);
                        let wants =
                            exam_watch::look(Some(&app_handle), programs, other, began, about);
                        focus.looked(clock(), wants);
                    }
                    for action in to_do.into_iter().flatten() {
                        execute_kiosk_action(&app_handle, hwnd_raw, action);
                    }
                    let health = platform_rs::windows::keyboard_hook_health();
                    if health != hook_health {
                        let (kind, detail) = keyboard_hook_event(hook_health, health);
                        record_watcher_event(
                            Some(&app_handle),
                            kind,
                            detail,
                            serde_json::json!({
                                "required": LOCKDOWN_REQUIRES_KEYBOARD.load(Ordering::SeqCst),
                                "diagnostics": platform_rs::windows::keyboard_hook_delivery_diagnostics(),
                            }),
                        );
                        hook_health = health;
                    }
                    drop(owner);
                    if was_left {
                        // A program that fights for the front does not keep this busy.
                        std::thread::sleep(BETWEEN_LOOKS);
                    }
                }
                changes().push(Change::Over { at: clock() });
            });
        }
    }
}
