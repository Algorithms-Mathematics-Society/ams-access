//! System sleep and wake during an exam.
//!
//! `caffeinate` only holds off idle sleep: closing the lid, the power key or
//! an Apple-menu Sleep still put the Mac to sleep, and until now the only
//! trace was the network dropping, indistinguishable from a Wi-Fi outage.
//! NSWorkspace posts will-sleep before the machine sleeps and lets observers
//! delay it while they run, so the violation is handed to the host from inside
//! that window, while the disk is still there; it uploads after wake.
//!
//! The observers live for the whole app and check the lockdown themselves, so
//! the lock and unlock paths stay untouched. Nothing is reported outside one.

use super::kiosk_window::{guarded, on_main};
use super::power_registration::{register_pair, Phase, Registration};
use crate::process_runner::CommandDeadlineExt;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};
use std::panic::catch_unwind;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[link(name = "AppKit", kind = "framework")]
extern "C" {
    static NSWorkspaceWillSleepNotification: *mut AnyObject;
    static NSWorkspaceDidWakeNotification: *mut AnyObject;
}

/// `callback(kind, detail, payload)`: `system_sleep` is a violation,
/// `system_woke` the notice that follows it with the time asleep.
type PowerEventCallback = Box<dyn Fn(&str, &str, serde_json::Value) + Send + Sync>;
static POWER_EVENT_CALLBACK: OnceLock<PowerEventCallback> = OnceLock::new();
// Raw retained addresses are only used on the AppKit main thread. The state
// owns them for the process lifetime, including any failed rollback.
struct ObserverToken {
    center: usize,
    observer: usize,
}
static REGISTRATION: Mutex<Registration<ObserverToken>> = Mutex::new(Registration::new());

fn registration() -> std::sync::MutexGuard<'static, Registration<ObserverToken>> {
    REGISTRATION
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
// Wall-clock seconds at will-sleep; 0 when no exam sleep is outstanding.
// Wall clock, because the monotonic clock on macOS stops while asleep.
static SLEPT_AT: AtomicU64 = AtomicU64::new(0);

/// Register the host sink for sleep/wake events. Called on the main thread
/// while the system waits to sleep, so the host may block briefly to persist.
/// Only the first registration per process wins.
pub fn set_power_event_callback<F>(callback: F)
where
    F: Fn(&str, &str, serde_json::Value) + Send + Sync + 'static,
{
    let _ = POWER_EVENT_CALLBACK.set(Box::new(callback));
}

fn emit(kind: &str, detail: &str, payload: serde_json::Value) {
    eprintln!("AMS Access: {kind}: {detail}");
    if let Some(callback) = POWER_EVENT_CALLBACK.get() {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            callback(kind, detail, payload)
        }));
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// Read at will-sleep, the lid is still reported closed when it caused it.
/// Bounded: this runs on the main thread with the system waiting on us.
fn lid_closed() -> bool {
    Command::new("/usr/sbin/ioreg")
        .args(["-r", "-k", "AppleClamshellState", "-d", "1"])
        .bounded_output_with_timeout(Duration::from_secs(1))
        .map(|out| {
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .any(|line| line.contains("\"AppleClamshellState\" = Yes"))
        })
        .unwrap_or(false)
}

fn will_sleep() {
    if !super::lockdown_active() {
        return;
    }
    SLEPT_AT.store(now_secs().max(1), Ordering::SeqCst);
    let (cause, detail) = if lid_closed() {
        (
            "lid_closed",
            "The lid was closed and the Mac went to sleep during the exam",
        )
    } else {
        ("system_sleep", "The Mac went to sleep during the exam")
    };
    emit(
        "system_sleep",
        detail,
        serde_json::json!({ "cause": cause }),
    );
}

fn did_wake() {
    // Only a sleep that was recorded during the exam gets a wake record.
    let slept_at = SLEPT_AT.swap(0, Ordering::SeqCst);
    if slept_at == 0 {
        return;
    }
    let slept_secs = now_secs().saturating_sub(slept_at);
    emit(
        "system_woke",
        &format!("The Mac woke after {slept_secs}s asleep"),
        serde_json::json!({ "slept_secs": slept_secs }),
    );
    if super::lockdown_active() {
        super::refocus_our_app();
    }
}

/// Register one observer on the main thread and retain its removal handle.
fn register_observer(index: usize) -> Result<ObserverToken, &'static str> {
    guarded(|| unsafe {
        let (name, action): (*mut AnyObject, fn()) = if index == 0 {
            (NSWorkspaceWillSleepNotification, will_sleep)
        } else {
            (NSWorkspaceDidWakeNotification, did_wake)
        };
        let shared: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        if shared.is_null() {
            return Err("workspace unavailable");
        }
        let center: *mut AnyObject = msg_send![shared, notificationCenter];
        let queue: *mut AnyObject = msg_send![class!(NSOperationQueue), mainQueue];
        if center.is_null() || queue.is_null() || name.is_null() {
            return Err("power notification center unavailable");
        }
        let center = Retained::retain(center).ok_or("power notification center unavailable")?;
        // Objective-C invokes this block. No Rust panic may cross that boundary.
        let block = RcBlock::new(move |_notification: *mut AnyObject| {
            let _ = catch_unwind(action);
        });
        let token: *mut AnyObject = msg_send![
            &*center,
            addObserverForName: name,
            object: std::ptr::null_mut::<AnyObject>(),
            queue: queue,
            usingBlock: &*block
        ];
        let observer = Retained::retain(token).ok_or("nil power observer token")?;
        Ok(ObserverToken {
            center: Retained::into_raw(center) as usize,
            observer: Retained::into_raw(observer) as usize,
        })
    })
    .unwrap_or(Err("power observer registration raised"))
}

fn remove_observer(token: &ObserverToken) -> bool {
    guarded(|| unsafe {
        let center = token.center as *mut AnyObject;
        let observer = token.observer as *mut AnyObject;
        let _: () = msg_send![center, removeObserver: observer];
        // Release only after confirmed removal. On exception the registration
        // state keeps the addresses and disables retries rather than duplicating.
        drop(Retained::from_raw(observer));
        drop(Retained::from_raw(center));
    })
    .is_some()
}

/// Observe sleep/wake for the process lifetime. At most one retry is permitted.
/// A timeout while AppKit is running stays pending until that callback finishes.
pub fn install_power_observers() {
    // begin is serialized before dispatch; reentrant and concurrent callers do
    // not queue another registration. Each actual failure consumes one attempt.
    loop {
        let Some(ticket) = registration().begin() else {
            return;
        };
        let completed = on_main(Duration::from_secs(2), move || {
            if !registration().start(ticket) {
                return;
            }
            let result = register_pair(register_observer, remove_observer);
            let (failed, report, reason) = {
                let mut state = registration();
                state.complete(ticket, result);
                (
                    state.phase() == Phase::Failed,
                    state.take_failure_notice(),
                    state.reason(),
                )
            };
            // Claim the diagnostic with completion before another caller retries.
            // Invoke the host only after releasing the registration lock.
            if failed {
                eprintln!(
                    "AMS Access: power monitoring unavailable: {}",
                    reason.unwrap_or("unknown registration failure")
                );
                if report {
                    super::emit_lockdown_notice(
                        "power_monitoring_unavailable",
                        "Could not watch for sleep and wake during the contest",
                    );
                }
                install_power_observers();
            }
        });
        if completed.is_none() {
            let mut state = registration();
            state.timed_out(ticket);
            // Completion may win just after on_main reports its timeout.
            if state.phase() == Phase::Installed {
                return;
            }
            eprintln!(
                "AMS Access: power monitoring registration {:?}: {}",
                state.phase(),
                state.reason().unwrap_or("AppKit completion pending")
            );
            let failed = state.phase() == Phase::Failed;
            let report = state.take_failure_notice();
            drop(state);
            if !failed {
                return;
            }
            if report {
                super::emit_lockdown_notice(
                    "power_monitoring_unavailable",
                    "Could not watch for sleep and wake during the contest",
                );
            }
        }
        // A queued timeout can retry, but an already-running callback retains
        // its ticket and tokens until completion. begin enforces the total cap.
    }
}
