//! Kiosk presentation for the exam window: the app-wide presentation options
//! that hide the Dock and menu bar and switch off process switching and force
//! quit; the window's level and Spaces behaviour; and the focus observers that
//! record whatever still gets past all of that.
//!
//! All of it is process-local and dies with the app, so a crash needs no
//! recovery; only the normal exit path has to put it back.
//!
//! Every AppKit call runs on the main thread inside an Objective-C exception
//! guard: AppKit raises for option combinations it dislikes, and an exception
//! unwinding into Rust aborts the process.

use super::kiosk_rules::{
    self, AUTO_HIDE_DOCK, AUTO_HIDE_MENU_BAR, FULL_SCREEN, HIDE_DOCK, HIDE_MENU_BAR,
};
use crate::leaving;
use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::{class, msg_send, MainThreadMarker};
use std::ffi::c_void;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

// NSApplicationPresentationOptions
const DISABLE_APPLE_MENU: usize = 1 << 4;
const DISABLE_PROCESS_SWITCHING: usize = 1 << 5;
const DISABLE_FORCE_QUIT: usize = 1 << 6;
const DISABLE_SESSION_TERMINATION: usize = 1 << 7;
const DISABLE_HIDE_APPLICATION: usize = 1 << 8;

// Session termination stays enabled: with it disabled the power key, Restart
// and Shut Down did nothing, so a candidate stuck on an exam that could not
// reach the server had only a hard power-off left, which skips the restore.
// A restart or shutdown quits the app normally, and its exit path restores
// every setting the lockdown changed.
const KIOSK_OPTIONS: usize = HIDE_DOCK
    | HIDE_MENU_BAR
    | DISABLE_APPLE_MENU
    | DISABLE_PROCESS_SWITCHING
    | DISABLE_FORCE_QUIT
    | DISABLE_HIDE_APPLICATION;
// Fallbacks if AppKit rejects the full set on some release.
const REDUCED_OPTIONS: usize =
    HIDE_DOCK | HIDE_MENU_BAR | DISABLE_PROCESS_SWITCHING | DISABLE_FORCE_QUIT;
const MINIMAL_OPTIONS: usize = HIDE_DOCK | HIDE_MENU_BAR;
// While the Dock takes the screen back to the desktop of the exam, see `loosen`.
const ON_THE_WAY_HOME: usize = 0;
// Bits only kiosk mode sets; nothing else in the app uses them. Session
// termination is still cleared so options saved by an older release go too.
const KIOSK_ONLY: usize = DISABLE_APPLE_MENU
    | DISABLE_PROCESS_SWITCHING
    | DISABLE_FORCE_QUIT
    | DISABLE_SESSION_TERMINATION
    | DISABLE_HIDE_APPLICATION;

// NSWindowCollectionBehavior, by the mutually exclusive groups AppKit
// enforces: two members of one group raise.
const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
const SPACE_BITS: usize = (1 << 0) | (1 << 1);
const MANAGED: usize = 1 << 2;
const STATIONARY: usize = 1 << 4;
const EXPOSE_BITS: usize = (1 << 2) | (1 << 3) | (1 << 4);
const IGNORES_CYCLE: usize = 1 << 6;
const CYCLE_BITS: usize = (1 << 5) | (1 << 6);
const FULL_SCREEN_NONE: usize = 1 << 9;
const FULL_SCREEN_BITS: usize = (1 << 7) | (1 << 8) | (1 << 9);
const TILING_BITS: usize = (1 << 11) | (1 << 12);

// NSStatusWindowLevel: above the Dock (20), below pop-up menus (101) so the
// exam's own dropdowns and context menus stay visible.
const KIOSK_WINDOW_LEVEL: isize = 25;

// NSWindowStyleMask
const STYLE_TITLED: usize = 1 << 0;
const STYLE_CLOSABLE: usize = 1 << 1;
const STYLE_MINIATURIZABLE: usize = 1 << 2;
const STYLE_RESIZABLE: usize = 1 << 3;
const STYLE_FULL_SCREEN: usize = 1 << 14;
// Everything that lets the candidate change the window's size or get it out
// of the way. Hiding the Dock and raising the level did nothing about any of
// them: the exam floated on top at whatever size it happened to be, with the
// desktop and every other app usable around it.
const STYLE_ESCAPES: usize = STYLE_CLOSABLE | STYLE_MINIATURIZABLE | STYLE_RESIZABLE;

// Options in force before the first apply; a re-apply never overwrites them.
static PRESENTATION: Mutex<Option<usize>> = Mutex::new(None);
// (NSWindow pointer, original level, original collection behaviour).
static WINDOW: Mutex<Option<(usize, isize, usize)>> = Mutex::new(None);
// The style mask and frame as they were before the kiosk took them, so the
// window can be given back on a normal exit. Separate from WINDOW so the
// existing save/restore pairing is left exactly as it was.
static WINDOW_SHAPE: Mutex<Option<(usize, usize, Rect)>> = Mutex::new(None);
// (notification center, +1 observer token) as raw addresses.
static OBSERVERS: Mutex<Vec<(usize, usize)>> = Mutex::new(Vec::new());

/// The presentation options the exam wants, see `kiosk_rules::fitting`. What the app has
/// set at a moment may be something else.
static WANTED: Mutex<Option<usize>> = Mutex::new(None);
/// The app has set those of `loosen`.
static LOOSE: AtomicBool = AtomicBool::new(false);
/// The collection behaviour of the exam window from before `loosen`.
static FASTENED: Mutex<Option<usize>> = Mutex::new(None);
/// The last change of the desktop went to one without the exam.
static OUT_OF_SIGHT: Mutex<bool> = Mutex::new(false);

/// The exam window as the window server counts it; 0 while there is none.
static WINDOW_NUMBER: AtomicU32 = AtomicU32::new(0);

pub(super) fn exam_window_number() -> Option<u32> {
    Some(WINDOW_NUMBER.load(Ordering::SeqCst)).filter(|number| *number != 0)
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

// ── Main-thread dispatch ──────────────────────────────────────────────────────

#[repr(C)]
struct DispatchQueue {
    _private: [u8; 0],
}

extern "C" {
    static _dispatch_main_q: DispatchQueue;
    fn dispatch_async_f(
        queue: *const DispatchQueue,
        context: *mut c_void,
        work: extern "C" fn(*mut c_void),
    );
}

type Job = Box<dyn FnOnce() + Send>;

extern "C" fn run_job(context: *mut c_void) {
    // SAFETY: `context` is the Box<Job> leaked by `on_main`, delivered once.
    let job = unsafe { Box::from_raw(context as *mut Job) };
    // A panic must not unwind into libdispatch.
    let _ = catch_unwind(AssertUnwindSafe(job));
}

/// Run `f` on the main thread and wait up to `timeout` for its result. On the
/// main thread it runs inline.
///
/// Asynchronous dispatch plus a bounded wait, never `dispatch_sync`: the main
/// thread may itself be waiting on the caller during shutdown. On timeout the
/// queued job is cancelled before it can start. An already-running AppKit call
/// cannot be interrupted; callers still treat `None` as "not verified".
pub(super) fn on_main<R: Send + 'static>(
    timeout: Duration,
    f: impl FnOnce() -> R + Send + 'static,
) -> Option<R> {
    if MainThreadMarker::new().is_some() {
        return catch_unwind(AssertUnwindSafe(f)).ok();
    }
    let (sender, receiver) = mpsc::sync_channel(1);
    let pending = Arc::new(super::deferred_job::DeferredJob::default());
    let queued = Arc::clone(&pending);
    let job: Job = Box::new(move || {
        if queued.start() {
            let _ = sender.send(f());
        }
    });
    let context = Box::into_raw(Box::new(job)) as *mut c_void;
    // SAFETY: the main queue lives for the whole process; `run_job` takes
    // ownership of `context` exactly once.
    unsafe { dispatch_async_f(std::ptr::addr_of!(_dispatch_main_q), context, run_job) };
    let result = receiver.recv_timeout(timeout).ok();
    if result.is_none() {
        pending.cancel();
    }
    result
}

/// Run `f` on the main thread after what it is doing now, and do not wait for it.
fn after_this_turn(f: impl FnOnce() + Send + 'static) {
    let job: Job = Box::new(f);
    let context = Box::into_raw(Box::new(job)) as *mut c_void;
    // SAFETY: as in `on_main`.
    unsafe { dispatch_async_f(std::ptr::addr_of!(_dispatch_main_q), context, run_job) };
}

/// Run an AppKit call behind a panic guard and an Objective-C exception
/// guard. `None` means it raised.
pub(super) fn guarded<R>(f: impl FnOnce() -> R) -> Option<R> {
    match catch_unwind(AssertUnwindSafe(|| {
        objc2::exception::catch(AssertUnwindSafe(f))
    })) {
        Ok(Ok(value)) => Some(value),
        _ => None,
    }
}

pub(super) fn shared_app() -> Option<*mut AnyObject> {
    guarded(|| unsafe {
        let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
        app as usize
    })
    .filter(|app| *app != 0)
    .map(|app| app as *mut AnyObject)
}

fn set_presentation(app: *mut AnyObject, options: usize) -> bool {
    guarded(|| unsafe {
        let _: () = msg_send![app, setPresentationOptions: options];
        let applied: usize = msg_send![app, presentationOptions];
        applied == options
    })
    .unwrap_or(false)
}

fn prepare_window_on_main(app: *mut AnyObject, window: *mut AnyObject) -> bool {
    guarded(|| unsafe {
        let minimized: Bool = msg_send![window, isMiniaturized];
        if minimized.as_bool() {
            let _: () = msg_send![window, deminiaturize: std::ptr::null::<AnyObject>()];
        }
        let _: () = msg_send![app, activateIgnoringOtherApps: Bool::YES];
        let _: () = msg_send![window, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
        // Not isKeyWindow: activation lands a run-loop turn later, and a system
        // permission prompt can hold key status; neither means kiosk failed.
        let visible: Bool = msg_send![window, isVisible];
        let screen: *mut AnyObject = msg_send![window, screen];
        visible.as_bool() && !screen.is_null()
    })
    .unwrap_or(false)
}

// ── Kiosk presentation ────────────────────────────────────────────────────────

/// Hide the Dock and menu bar, disable process switching, force quit, Hide and
/// the Apple menu, and pin the exam window above other windows on every Space.
///
/// Partial success applies what it can and reports the rest as an error for
/// the caller to record; the keyboard tap remains the backstop.
pub fn apply_kiosk(ns_window: usize) -> Result<(), String> {
    if ns_window == 0 {
        return Err("Exam window handle unavailable".into());
    }
    let mut result = Err("Kiosk presentation was not verified".to_string());
    crate::kiosk::retry_until_verified(
        || {
            result = on_main(Duration::from_secs(1), move || {
                // A job that timed out can still run after unlock.
                if !super::lockdown_active() {
                    return Err("Lockdown is no longer active".to_string());
                }
                apply_on_main(ns_window)
            })
            .unwrap_or_else(|| {
                Err("The main thread did not apply the kiosk presentation in time".into())
            });
            result.is_ok()
        },
        std::thread::sleep,
    );
    result
}

fn apply_on_main(ns_window: usize) -> Result<(), String> {
    let app = shared_app().ok_or("NSApplication is unavailable")?;
    if !prepare_window_on_main(app, ns_window as *mut AnyObject) {
        return Err("The exam window is not visible".into());
    }
    let current: usize = guarded(|| unsafe { msg_send![app, presentationOptions] })
        .ok_or("Could not read the current presentation options")?;
    lock(&PRESENTATION).get_or_insert(current);
    let native_fullscreen = current & FULL_SCREEN != 0;

    let mut problems = Vec::new();
    let accepted = [KIOSK_OPTIONS, REDUCED_OPTIONS, MINIMAL_OPTIONS]
        .into_iter()
        .find(|options| set_presentation(app, kiosk_rules::fitting(*options, current)));
    match accepted {
        Some(options) => {
            *lock(&WANTED) = Some(options);
            LOOSE.store(false, Ordering::SeqCst);
        }
        None => {
            lock(&WANTED).get_or_insert(current);
        }
    }
    // This sets everything itself, also if it comes while the exam is loose.
    *lock(&FASTENED) = None;
    match accepted {
        Some(KIOSK_OPTIONS) => {}
        Some(_) => problems.push("only part of the kiosk presentation was accepted"),
        None => problems.push("the kiosk presentation options were rejected"),
    }

    let window = ns_window as *mut AnyObject;
    let original = guarded(|| unsafe {
        let level: isize = msg_send![window, level];
        let behavior: usize = msg_send![window, collectionBehavior];
        (level, behavior)
    });
    let number: Option<isize> = guarded(|| unsafe { msg_send![window, windowNumber] });
    let number = number.and_then(|number| u32::try_from(number).ok());
    WINDOW_NUMBER.store(number.unwrap_or(0), Ordering::SeqCst);
    if let Some((level, behavior)) = original {
        {
            let mut saved = lock(&WINDOW);
            if !matches!(*saved, Some((saved_window, _, _)) if saved_window == ns_window) {
                *saved = Some((ns_window, level, behavior));
            }
        }
        if guarded(|| unsafe {
            let _: () = msg_send![window, setLevel: KIOSK_WINDOW_LEVEL];
        })
        .is_none()
        {
            problems.push("the exam window could not be raised");
        }
        // Follow the candidate to any Space, stay out of Exposé and window
        // cycling, and refuse native fullscreen, which is a Space of its own.
        let base = behavior & !(SPACE_BITS | EXPOSE_BITS | CYCLE_BITS);
        let pinned = CAN_JOIN_ALL_SPACES | STATIONARY | IGNORES_CYCLE;
        let preferred = if native_fullscreen {
            base | pinned
        } else {
            (base & !(FULL_SCREEN_BITS | TILING_BITS)) | pinned | FULL_SCREEN_NONE
        };
        let set_behavior = |value: usize| {
            guarded(|| unsafe {
                let _: () = msg_send![window, setCollectionBehavior: value];
            })
            .is_some()
        };
        if !set_behavior(preferred) && (preferred == base | pinned || !set_behavior(base | pinned))
        {
            problems.push("the exam window could not be pinned to every Space");
        }
    } else {
        problems.push("the exam window could not be read");
    }

    // Take away the ways out of the window itself.
    //
    // Hiding the Dock, raising the level and pinning to every Space all
    // assumed the window already filled the screen. None of them stop a
    // candidate dragging a corner: the exam sat on top at whatever size it
    // was, with a PDF and a second app comfortably readable around it. The
    // resize, minimise and close controls go, and the frame is put to the
    // whole screen.
    if !lock_window_shape(window) {
        problems.push("the exam window could not be locked to the screen");
    }

    if guarded(|| unsafe {
        let _: () = msg_send![app, activateIgnoringOtherApps: Bool::YES];
    })
    .is_none()
    {
        problems.push("the exam could not be brought to the front");
    }
    wake_page_if_restyled();

    if problems.is_empty() {
        Ok(())
    } else {
        Err(format!("Kiosk mode incomplete: {}", problems.join("; ")))
    }
}

/// Apply the kiosk presentation again once the relaunched Dock is up.
///
/// `lock_desktop` ends by restarting the Dock, which is what honours HideDock
/// and DisableProcessSwitching; options set while it relaunches may never
/// reach the new instance. The checks run on the main thread after the
/// restore functions have taken their saved state, so a teardown that has
/// started is never undone.
pub fn reapply_kiosk_later(ns_window: usize) {
    if ns_window == 0 {
        return;
    }
    let generation = super::desktop_generation();
    let _ = std::thread::Builder::new()
        .name("ams-kiosk-reapply".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(1500));
            let _ = on_main(Duration::from_secs(3), move || {
                let window_saved = matches!(*lock(&WINDOW), Some((w, _, _)) if w == ns_window);
                if super::owns_desktop(generation) && lock(&PRESENTATION).is_some() && window_saved
                {
                    let _ = apply_on_main(ns_window);
                }
            });
        });
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Point {
    x: f64,
    y: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Size {
    width: f64,
    height: f64,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Rect {
    origin: Point,
    size: Size,
}

// SAFETY: identical layout and encoding to CGPoint / CGSize / CGRect.
unsafe impl objc2::Encode for Point {
    const ENCODING: objc2::Encoding =
        objc2::Encoding::Struct("CGPoint", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl objc2::Encode for Size {
    const ENCODING: objc2::Encoding =
        objc2::Encoding::Struct("CGSize", &[f64::ENCODING, f64::ENCODING]);
}
unsafe impl objc2::Encode for Rect {
    const ENCODING: objc2::Encoding =
        objc2::Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
}

impl From<Rect> for kiosk_rules::Frame {
    fn from(rect: Rect) -> Self {
        Self {
            x: rect.origin.x,
            y: rect.origin.y,
            width: rect.size.width,
            height: rect.size.height,
        }
    }
}
impl From<kiosk_rules::Frame> for Rect {
    fn from(frame: kiosk_rules::Frame) -> Self {
        Self {
            origin: Point {
                x: frame.x,
                y: frame.y,
            },
            size: Size {
                width: frame.width,
                height: frame.height,
            },
        }
    }
}

/// Wait until native fullscreen has really ended.
///
/// tao's `is_fullscreen()` turns false as soon as an exit is requested, while
/// the exit animation runs later; engaging simple fullscreen before it ends
/// let the animation restore the title bar and level. AppKit's own style and
/// presentation bits clear only when the transition is complete.
pub fn wait_native_fullscreen_exit(ns_window: usize, timeout: Duration) -> bool {
    if ns_window == 0 {
        return false;
    }
    let deadline = Instant::now() + timeout;
    loop {
        let cleared = on_main(Duration::from_millis(500), move || {
            let app = shared_app()?;
            let window = ns_window as *mut AnyObject;
            guarded(|| unsafe {
                let style: usize = msg_send![window, styleMask];
                let options: usize = msg_send![app, presentationOptions];
                style & STYLE_FULL_SCREEN == 0 && options & FULL_SCREEN == 0
            })
        })
        .flatten();
        if cleared == Some(true) {
            // Let `windowDidExitFullScreen` handlers run.
            std::thread::sleep(Duration::from_millis(300));
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Set and verify in the same main-thread turn, so Tauri cannot queue the setter
/// behind our AppKit query. Backoff leaves the main run loop free to settle.
pub fn engage_simple_fullscreen(
    ns_window: usize,
    set_fullscreen: impl Fn(bool) -> bool + Send + Sync + 'static,
) -> bool {
    if ns_window == 0 {
        return false;
    }
    let set_fullscreen = std::sync::Arc::new(set_fullscreen);
    crate::kiosk::retry_until_verified(
        || {
            let set_fullscreen = set_fullscreen.clone();
            let pending = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
            let queued = pending.clone();
            let verified = on_main(Duration::from_millis(500), move || {
                // A timed-out queued attempt must not engage after rollback.
                if !queued.swap(false, std::sync::atomic::Ordering::SeqCst) {
                    return false;
                }
                let window = ns_window as *mut AnyObject;
                let Some(app) = shared_app() else {
                    return false;
                };
                let ready = prepare_window_on_main(app, window);
                if !ready || guarded(|| set_fullscreen(true)) != Some(true) {
                    return false;
                }
                let confirmed = simple_fullscreen_engaged(ns_window)
                    && guarded(|| unsafe {
                        let visible: Bool = msg_send![window, isVisible];
                        let options: usize = msg_send![app, presentationOptions];
                        visible.as_bool()
                            && options & (HIDE_DOCK | AUTO_HIDE_DOCK) != 0
                            && options & (HIDE_MENU_BAR | AUTO_HIDE_MENU_BAR) != 0
                    })
                    .unwrap_or(false);
                if !confirmed {
                    // tao caches simple-fullscreen state; reset it before retrying.
                    let _ = guarded(|| set_fullscreen(false));
                    // There and back leaves the style as it was, but not the page.
                    SEEN_STYLE.store(0, Ordering::SeqCst);
                    wake_page_if_restyled();
                }
                confirmed
            })
            .unwrap_or(false);
            pending.store(false, std::sync::atomic::Ordering::SeqCst);
            verified
        },
        std::thread::sleep,
    )
}

/// Whether simple fullscreen actually took: no title bar, and the window
/// covers its screen. tao reports nothing when it declines the request.
pub fn simple_fullscreen_engaged(ns_window: usize) -> bool {
    if ns_window == 0 {
        return false;
    }
    on_main(Duration::from_secs(1), move || {
        let window = ns_window as *mut AnyObject;
        guarded(|| unsafe {
            let style: usize = msg_send![window, styleMask];
            if style & (STYLE_TITLED | STYLE_FULL_SCREEN) != 0 {
                return false;
            }
            let screen: *mut AnyObject = msg_send![window, screen];
            if screen.is_null() {
                return false;
            }
            let frame: Rect = msg_send![window, frame];
            let screen_frame: Rect = msg_send![screen, frame];
            let close = |a: f64, b: f64| (a - b).abs() <= 1.0;
            close(frame.origin.x, screen_frame.origin.x)
                && close(frame.origin.y, screen_frame.origin.y)
                && close(frame.size.width, screen_frame.size.width)
                && close(frame.size.height, screen_frame.size.height)
        })
        .unwrap_or(false)
    })
    .unwrap_or(false)
}

#[repr(C)]
#[derive(Clone, Copy)]
struct EdgeInsets {
    top: f64,
    left: f64,
    bottom: f64,
    right: f64,
}

// SAFETY: identical layout and encoding to NSEdgeInsets.
unsafe impl objc2::Encode for EdgeInsets {
    const ENCODING: objc2::Encoding = objc2::Encoding::Struct(
        "NSEdgeInsets",
        &[f64::ENCODING, f64::ENCODING, f64::ENCODING, f64::ENCODING],
    );
}

/// Height, in points, of the camera housing strip the window is drawn under.
///
/// Simple fullscreen sizes the window to the whole screen frame and kiosk
/// mode hides the menu bar, so on a notched MacBook the top of the page sits
/// behind the notch. Zero when the window is not in simple fullscreen, on a
/// screen without a notch, and before macOS 12 (no `safeAreaInsets`).
pub fn top_safe_inset(ns_window: usize) -> f64 {
    if !simple_fullscreen_engaged(ns_window) {
        return 0.0;
    }
    on_main(Duration::from_secs(1), move || {
        let window = ns_window as *mut AnyObject;
        guarded(|| unsafe {
            let screen: *mut AnyObject = msg_send![window, screen];
            if screen.is_null() {
                return 0.0;
            }
            let supported: Bool =
                msg_send![screen, respondsToSelector: objc2::sel!(safeAreaInsets)];
            if !supported.as_bool() {
                return 0.0;
            }
            let insets: EdgeInsets = msg_send![screen, safeAreaInsets];
            insets.top.max(0.0)
        })
        .unwrap_or(0.0)
    })
    .unwrap_or(0.0)
}

/// Put the exam window's level and Spaces behaviour back. Only touches the
/// saved window: a different pointer means the saved one may be gone.
/// Strip the window controls that resize or hide the exam, and put its frame
/// over the whole screen. Main thread only; callers are already there.
///
/// Returns false when AppKit refused any part, so the caller can report an
/// incomplete kiosk rather than a clean one.
fn lock_window_shape(window: *mut AnyObject) -> bool {
    let ns_window = window as usize;
    let Some(style) = guarded(|| unsafe {
        let style: usize = msg_send![window, styleMask];
        style
    }) else {
        return false;
    };

    // A window already in native fullscreen is a Space of its own and AppKit
    // owns its frame; changing either there is how the title bar comes back.
    if style & STYLE_FULL_SCREEN != 0 {
        return true;
    }

    let frame = guarded(|| unsafe {
        let frame: Rect = msg_send![window, frame];
        frame
    });

    {
        let mut saved = lock(&WINDOW_SHAPE);
        if let Some(frame) = frame {
            if !matches!(*saved, Some((saved_window, _, _)) if saved_window == ns_window) {
                *saved = Some((ns_window, style, frame));
            }
        }
    }

    let mut ok = true;
    if style & STYLE_ESCAPES != 0 {
        ok &= guarded(|| unsafe {
            let _: () = msg_send![window, setStyleMask: style & !STYLE_ESCAPES];
        })
        .is_some();
    }

    // The screen the exam is actually on, not the main one: a candidate who
    // dragged it to a second display should have it filled there as well,
    // and asking for the main screen's frame would move it under them.
    let screen: *mut AnyObject = match guarded(|| unsafe {
        let screen: *mut AnyObject = msg_send![window, screen];
        screen
    }) {
        Some(screen) if !screen.is_null() => screen,
        _ => return ok,
    };
    let Some(bounds) = guarded(|| unsafe {
        let bounds: Rect = msg_send![screen, frame];
        bounds
    }) else {
        return ok;
    };

    ok &= guarded(|| unsafe {
        let _: () = msg_send![window, setFrame: bounds, display: Bool::YES];
    })
    .is_some();
    ok
}

/// Give back what `lock_window_shape` took, where it still holds.
///
/// The shape was saved inside simple fullscreen: no title bar, the whole
/// screen. On exit the app leaves simple fullscreen first, and tao puts its
/// own saved title bar and frame back. Writing the saved shape back wholesale
/// after that made the window full screen again, and tao, no longer in simple
/// fullscreen, ignored every later request to leave it. So only the controls
/// taken here come back, and the frame moves only while it is still the
/// screen-sized one set here.
fn restore_window_shape(ns_window: usize) {
    let Some((window, style, frame)) = lock(&WINDOW_SHAPE).take() else {
        return;
    };
    if window != ns_window {
        return;
    }
    let window = ns_window as *mut AnyObject;
    guarded(|| unsafe {
        let current: usize = msg_send![window, styleMask];
        let _: () = msg_send![window, setStyleMask: current | (style & STYLE_ESCAPES)];
    });
    guarded(|| unsafe {
        let screen: *mut AnyObject = msg_send![window, screen];
        if screen.is_null() {
            return;
        }
        let bounds: Rect = msg_send![screen, frame];
        let current: Rect = msg_send![window, frame];
        let same = |a: f64, b: f64| (a - b).abs() < 1.0;
        if same(current.origin.x, bounds.origin.x)
            && same(current.origin.y, bounds.origin.y)
            && same(current.size.width, bounds.size.width)
            && same(current.size.height, bounds.size.height)
        {
            let _: () = msg_send![window, setFrame: frame, display: Bool::YES];
        }
    });
}

pub fn restore_kiosk_window(ns_window: usize) {
    let _ = on_main(Duration::from_secs(2), move || {
        // Taken here, not before the dispatch: a main thread too busy to run
        // this job cancels it, and the originals must still be there for the
        // next release instead of the pinned state being saved as original.
        *lock(&FASTENED) = None;
        let Some((window, level, behavior)) = lock(&WINDOW).take() else {
            return;
        };
        if ns_window == 0 || window != ns_window {
            return;
        }
        let window = ns_window as *mut AnyObject;
        guarded(|| unsafe {
            let _: () = msg_send![window, setCollectionBehavior: behavior];
        });
        guarded(|| unsafe {
            let _: () = msg_send![window, setLevel: level];
        });
        restore_window_shape(ns_window);
        wake_page_if_restyled();
    });
}

/// Restore the presentation options in force before the first apply. Never
/// touches the window, which may be destroyed by now.
///
/// Process switching, force quit and the rest are cleared whatever was saved:
/// while this app is frontmost they also switch off trackpad Spaces swipes,
/// and a saved value can carry them when a teardown ran out of order (tao
/// restores its own copy when simple fullscreen ends). Runs even when nothing
/// was saved, for the same reason.
pub(super) fn restore_kiosk_presentation() {
    let _ = on_main(Duration::from_secs(2), move || {
        // Taken here for the same reason as in `restore_kiosk_window`.
        *lock(&FASTENED) = None;
        *lock(&WANTED) = None;
        let loose = LOOSE.swap(false, Ordering::SeqCst);
        let saved = lock(&PRESENTATION).take();
        let Some(app) = shared_app() else {
            return;
        };
        let current: Option<usize> = guarded(|| unsafe { msg_send![app, presentationOptions] });
        // Those of `loosen` look like the end of full screen. Only the window tells then.
        let is_ours = loose && simple_fullscreen_engaged(MAIN_WINDOW.load(Ordering::SeqCst));
        let current = current.filter(|_| !is_ours);
        let Some(options) = kiosk_rules::options_after_kiosk(saved, current, KIOSK_ONLY) else {
            return;
        };
        // The fullscreen state may have changed since the save, which makes
        // the original set invalid.
        let _ = set_presentation(app, options)
            || set_presentation(app, options & !FULL_SCREEN)
            || set_presentation(app, 0);
    });
}

/// Main thread only, once the exam has the front again: whether the Dock, the menu bar
/// and the ways to switch programs are really off, and if not, switch them off again.
///
/// macOS does that by itself for the app in front, but apps have been seen without it
/// after they came back. AppKit may pass over a value it has already, so the options that
/// can go without anything appearing on the screen are taken out and put back.
pub(super) fn keep_presentation() {
    let (Some(wanted), Some(app)) = (*lock(&WANTED), shared_app()) else {
        return;
    };
    let options = guarded(|| unsafe {
        let current: usize = msg_send![app, presentationOptions];
        let in_force: usize = msg_send![app, currentSystemPresentationOptions];
        (kiosk_rules::fitting(wanted, current), in_force)
    });
    if let Some(wanted) = options.and_then(kiosk_rules::options_not_in_force) {
        let _ = set_presentation(app, wanted & !KIOSK_ONLY);
        let _ = set_presentation(app, wanted);
    }
}

/// Main thread only: for the way back from the desktop of a program in full screen.
///
/// The exam window belongs to every desktop, so macOS sees no reason to change the desktop
/// for it, although it shows no other window on that of a program in full screen. And the
/// Dock makes the change, which cannot do it while it is switched off. Without this the
/// screen stayed black, also after that program had ended. The exam has the keys all the
/// while, and `fasten` follows within moments.
pub(super) fn loosen() {
    if LOOSE.load(Ordering::SeqCst) || lock(&WANTED).is_none() {
        return;
    }
    let (Some(app), Some(window)) = (shared_app(), main_window()) else {
        return;
    };
    let before: Option<usize> = guarded(|| unsafe { msg_send![window, collectionBehavior] });
    let Some(behavior) = before else {
        return;
    };
    *lock(&FASTENED) = before;
    LOOSE.store(true, Ordering::SeqCst);
    let _ = set_presentation(app, ON_THE_WAY_HOME);
    let one_desktop = behavior & !(SPACE_BITS | EXPOSE_BITS | CYCLE_BITS) | MANAGED;
    guarded(|| unsafe {
        let _: () = msg_send![window, setCollectionBehavior: one_desktop];
    });
}

/// Main thread only: everything as it was before `loosen`.
pub(super) fn fasten() {
    if !LOOSE.load(Ordering::SeqCst) {
        return;
    }
    if let (Some(behavior), Some(window)) = (lock(&FASTENED).take(), main_window()) {
        guarded(|| unsafe {
            let _: () = msg_send![window, setCollectionBehavior: behavior];
        });
    }
    let (Some(wanted), Some(app)) = (*lock(&WANTED), shared_app()) else {
        return;
    };
    let current: Option<usize> = guarded(|| unsafe { msg_send![app, presentationOptions] });
    let options = kiosk_rules::fitting(wanted, current.unwrap_or(0));
    // If macOS refuses, the exam is still loose, and the next look does this again.
    LOOSE.store(!set_presentation(app, options), Ordering::SeqCst);
}

// ── Display changes ───────────────────────────────────────────────────────────

/// The app's window while it exists; 0 before and after.
static MAIN_WINDOW: AtomicUsize = AtomicUsize::new(0);
/// The app's window, while it exists.
pub(super) fn main_window() -> Option<*mut AnyObject> {
    Some(MAIN_WINDOW.load(Ordering::SeqCst))
        .filter(|window| *window != 0)
        .map(|window| window as *mut AnyObject)
}

/// The window's style when the page last got its input back.
static SEEN_STYLE: AtomicUsize = AtomicUsize::new(0);

/// Keep `ns_window` on a screen when displays come, go or change size, during
/// setup as well as the exam. Pass 0 once the window is being destroyed.
pub fn follow_display_changes(ns_window: usize) {
    MAIN_WINDOW.store(ns_window, Ordering::SeqCst);
    if ns_window != 0 {
        let _ = super::displays::register();
        watch_window_updates();
    }
}

/// AppKit updates its windows after every event. The page changes its window by
/// itself too, and not each of those changes moves or resizes it.
fn watch_window_updates() {
    static WATCHING: AtomicBool = AtomicBool::new(false);
    if WATCHING.swap(true, Ordering::SeqCst) {
        return;
    }
    let updated: Handler = RcBlock::new(|_notification: *mut AnyObject| {
        let _ = catch_unwind(wake_page_if_restyled);
    });
    // The app hears that its window is gone only after AppKit may have freed it.
    let closing: Handler = RcBlock::new(|notification: *mut AnyObject| {
        let window: Option<usize> = guarded(|| unsafe {
            let window: *mut AnyObject = msg_send![notification, object];
            window as usize
        });
        if let Some(window) = window.filter(|window| *window != 0) {
            let _ = MAIN_WINDOW.compare_exchange(window, 0, Ordering::SeqCst, Ordering::SeqCst);
        }
    });
    // For as long as the app runs: without a window there is nothing to do.
    for (name, block) in [
        (unsafe { NSWindowDidUpdateNotification }, updated),
        (unsafe { NSWindowWillCloseNotification }, closing),
    ] {
        guarded(|| unsafe {
            let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
            let _: *mut AnyObject = msg_send![
                center,
                addObserverForName: name,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: std::ptr::null_mut::<AnyObject>(),
                usingBlock: &*block
            ];
        });
    }
}

/// Main thread only: the window was moved or resized. Leaving simple
/// fullscreen restores the frame from before it, which may have been on a
/// display that has since been unplugged.
pub fn main_window_moved() {
    let window = MAIN_WINDOW.load(Ordering::SeqCst) as *mut AnyObject;
    if window.is_null() {
        return;
    }
    wake_page_if_restyled();
    let on_no_screen = guarded(|| unsafe {
        let screen: *mut AnyObject = msg_send![window, screen];
        screen.is_null()
    });
    if on_no_screen == Some(true) {
        refit_soon();
    }
}

/// Give the page its input back after the window's title bar went or came.
///
/// Two things are lost then. macOS sends the window no more pointer movement
/// while the pointer stays over it, only clicks (seen on macOS 26.7 with a bare
/// window and web view too). And the window library hands the keyboard to a view
/// that is not in the window any more, so it ends up with nobody.
///
/// Main thread only, like everything that changes the window.
fn wake_page_if_restyled() {
    fn style_now() -> Option<(*mut AnyObject, usize)> {
        let window = MAIN_WINDOW.load(Ordering::SeqCst) as *mut AnyObject;
        if window.is_null() {
            return None;
        }
        guarded(|| unsafe { msg_send![window, styleMask] }).map(|style| (window, style))
    }
    let restyled = |(_, style): &(_, usize)| *style != SEEN_STYLE.load(Ordering::SeqCst);
    if style_now().filter(restyled).is_none() {
        return;
    }
    // Not inside the change itself, which may have more steps to come.
    after_this_turn(|| {
        let Some((window, style)) = style_now() else {
            return;
        };
        if SEEN_STYLE.swap(style, Ordering::SeqCst) == style {
            return;
        }
        guarded(|| unsafe {
            let holder: *mut AnyObject = msg_send![window, firstResponder];
            if holder.is_null() || holder == window {
                if let Some(page) = page_of(window) {
                    let _: Bool = msg_send![window, makeFirstResponder: page];
                }
            }
        });
        guarded(|| unsafe { veil_pointer(window) });
    });
}

/// Lay a small window under the pointer for a moment. When it goes, the pointer
/// enters the exam window anew, and macOS sends the movement again. The exam
/// window itself stays where it is and stays the key one. Nobody sees the veil:
/// it darkens a small spot by 2 % for a tenth of a second.
unsafe fn veil_pointer(window: *mut AnyObject) {
    const SIDE: f64 = 40.0;
    const NONACTIVATING_PANEL: usize = 1 << 7;
    const BUFFERED: usize = 2;
    const FULL_SCREEN_AUXILIARY: usize = 1 << 8;
    /// One panel for as long as the app runs; main thread only.
    static VEIL: AtomicUsize = AtomicUsize::new(0);

    let pointer: Point = msg_send![class!(NSEvent), mouseLocation];
    let frame: Rect = msg_send![window, frame];
    let over = |at: f64, start: f64, length: f64| at >= start && at <= start + length;
    if !over(pointer.x, frame.origin.x, frame.size.width)
        || !over(pointer.y, frame.origin.y, frame.size.height)
    {
        return;
    }
    let spot = Rect {
        origin: Point {
            x: pointer.x - SIDE / 2.0,
            y: pointer.y - SIDE / 2.0,
        },
        size: Size {
            width: SIDE,
            height: SIDE,
        },
    };
    let mut veil = VEIL.load(Ordering::SeqCst) as *mut AnyObject;
    if veil.is_null() {
        let new: *mut AnyObject = msg_send![class!(NSPanel), alloc];
        veil = msg_send![
            new,
            initWithContentRect: spot,
            styleMask: NONACTIVATING_PANEL,
            backing: BUFFERED,
            defer: Bool::NO
        ];
        if veil.is_null() {
            return;
        }
        VEIL.store(veil as usize, Ordering::SeqCst);
        let shade: *mut AnyObject =
            msg_send![class!(NSColor), colorWithWhite: 0.0_f64, alpha: 0.02_f64];
        let _: () = msg_send![veil, setBackgroundColor: shade];
        let _: () = msg_send![veil, setOpaque: Bool::NO];
        let _: () = msg_send![veil, setHasShadow: Bool::NO];
        let _: () = msg_send![veil, setReleasedWhenClosed: Bool::NO];
        // Otherwise a panel shows only while the app is in front, and a permission
        // question can be there at this moment.
        let _: () = msg_send![veil, setHidesOnDeactivate: Bool::NO];
        let _: () = msg_send![veil, setExcludedFromWindowsMenu: Bool::YES];
        let everywhere = CAN_JOIN_ALL_SPACES | STATIONARY | IGNORES_CYCLE | FULL_SCREEN_AUXILIARY;
        let _: () = msg_send![veil, setCollectionBehavior: everywhere];
    }
    let level: isize = msg_send![window, level];
    let _: () = msg_send![veil, setLevel: level + 1];
    let _: () = msg_send![veil, setFrame: spot, display: Bool::YES];
    let _: () = msg_send![veil, orderFrontRegardless];

    let veil = veil as usize;
    let lift = move || {
        guarded(|| unsafe {
            let veil = veil as *mut AnyObject;
            let _: () = msg_send![veil, orderOut: std::ptr::null::<AnyObject>()];
        });
    };
    let later = std::thread::Builder::new()
        .name("ams-pointer-veil".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_millis(100));
            after_this_turn(lift);
        });
    if later.is_err() {
        lift();
    }
}

/// The web view in `window`: the library puts it into a view of its own.
unsafe fn page_of(window: *mut AnyObject) -> Option<*mut AnyObject> {
    let web_view = AnyClass::get(c"WKWebView")?;
    let content: *mut AnyObject = msg_send![window, contentView];
    if content.is_null() {
        return None;
    }
    let views: *mut AnyObject = msg_send![content, subviews];
    let count: usize = msg_send![views, count];
    (0..count).find_map(|index| {
        let view: *mut AnyObject = msg_send![views, objectAtIndex: index];
        let found: Bool = msg_send![view, isKindOfClass: web_view];
        found.as_bool().then_some(view)
    })
}

/// Refit once the change has settled: one unplugged cable produces a callback
/// per display, and AppKit updates its screen list after CoreGraphics.
pub(super) fn refit_soon() {
    static PENDING: AtomicBool = AtomicBool::new(false);
    if MAIN_WINDOW.load(Ordering::SeqCst) == 0 || PENDING.swap(true, Ordering::SeqCst) {
        return;
    }
    let spawned = std::thread::Builder::new()
        .name("ams-display-refit".into())
        .spawn(|| {
            std::thread::sleep(Duration::from_secs(1));
            // Cleared first: a change during the refit schedules another one.
            PENDING.store(false, Ordering::SeqCst);
            let _ = on_main(Duration::from_secs(10), refit_on_main);
        });
    if spawned.is_err() {
        PENDING.store(false, Ordering::SeqCst);
    }
}

fn refit_on_main() {
    let ns_window = MAIN_WINDOW.load(Ordering::SeqCst);
    let window = ns_window as *mut AnyObject;
    if window.is_null() {
        return;
    }
    let moved = guarded(|| unsafe {
        let style: usize = msg_send![window, styleMask];
        let movable: Bool = msg_send![window, isMovable];
        let minimized: Bool = msg_send![window, isMiniaturized];
        // Native fullscreen belongs to AppKit, which follows displays itself.
        if style & STYLE_FULL_SCREEN != 0 || minimized.as_bool() {
            return None;
        }
        let screens: *mut AnyObject = msg_send![class!(NSScreen), screens];
        let primary: *mut AnyObject = msg_send![screens, firstObject];
        if primary.is_null() {
            return None;
        }
        let screen: *mut AnyObject = msg_send![window, screen];
        let screen: Option<Rect> = if screen.is_null() {
            None
        } else {
            Some(msg_send![screen, frame])
        };
        let current: Rect = msg_send![window, frame];
        let primary_frame: Rect = msg_send![primary, frame];
        let primary_visible: Rect = msg_send![primary, visibleFrame];
        // What tao's simple fullscreen leaves: no title bar, not movable.
        let covering = style & STYLE_TITLED == 0 && !movable.as_bool();
        let target: Rect = kiosk_rules::frame_after_display_change(
            covering,
            current.into(),
            screen.map(Into::into),
            primary_frame.into(),
            primary_visible.into(),
        )?
        .into();
        let _: () = msg_send![window, setFrame: target, display: Bool::YES];
        covering.then_some(target)
    })
    .flatten();
    // The frame saved for the way out was the old screen's.
    if let (Some(target), Some((saved, _, frame))) = (moved, lock(&WINDOW_SHAPE).as_mut()) {
        if *saved == ns_window {
            *frame = target;
        }
    }
}

// ── Focus observers ───────────────────────────────────────────────────────────

#[link(name = "AppKit", kind = "framework")]
extern "C" {
    static NSApplicationDidBecomeActiveNotification: *mut AnyObject;
    static NSWorkspaceApplicationKey: *mut AnyObject;
    static NSApplicationDidResignActiveNotification: *mut AnyObject;
    static NSWindowDidUpdateNotification: *mut AnyObject;
    static NSWindowWillCloseNotification: *mut AnyObject;
    static NSWorkspaceActiveSpaceDidChangeNotification: *mut AnyObject;
    static NSWorkspaceSessionDidResignActiveNotification: *mut AnyObject;
}

type Handler = RcBlock<dyn Fn(*mut AnyObject)>;

/// The exam is in front.
pub(super) fn is_back() {
    leaving::back(Instant::now());
}

/// macOS says that a program came to the front. Main queue.
pub(super) fn app_came(notification: *mut AnyObject) {
    // SAFETY: a notification of NSWorkspace names its program under this key.
    let pid = guarded(|| unsafe {
        let facts: *mut AnyObject = msg_send![notification, userInfo];
        let app: *mut AnyObject = msg_send![facts, objectForKey: NSWorkspaceApplicationKey];
        let pid: i32 = msg_send![app, processIdentifier];
        pid
    });
    match pid {
        // Asked of nobody: no program is known.
        None | Some(0) => {}
        Some(pid) if pid == std::process::id() as i32 => {}
        Some(pid) => app_left(Some(pid)),
    }
}

/// The exam was left, for `taken_by` if that is known. Runs on the main queue, so it
/// waits for nothing: the exam comes back first.
fn app_left(taken_by: Option<i32>) {
    let _ = catch_unwind(|| {
        if !super::lockdown_active() {
            return;
        }
        super::front::remember_who_took_it(taken_by);
        // macOS says it in two ways, and leaves one of them out when the exam is back
        // within a moment. So both count; `leaving` knows what belongs together.
        let now = Instant::now();
        leaving::left(now, now, None);
        super::JUST_LEFT.push(());
        super::refocus_our_app();
    });
}

/// The screen shows another desktop. Main queue.
fn desktop_changed() {
    let _ = catch_unwind(|| {
        if !super::lockdown_active() {
            return;
        }
        let is_out_of_sight = super::front::on_another_space();
        if kiosk_rules::change_is_told(&mut lock(&OUT_OF_SIGHT), is_out_of_sight) {
            super::emit_lockdown_event(
                "space_changed",
                "The active desktop Space changed during the exam",
            );
        }
        super::refocus_our_app();
    });
}

/// The Mac was locked, or somebody else has the screen. Main queue.
fn session_resigned() {
    let _ = catch_unwind(|| {
        if super::lockdown_active() {
            super::emit_lockdown_event(
                "session_switched",
                "The Mac was locked or switched to another user during the exam",
            );
        }
    });
}

/// Record focus loss, Space changes and session switches during lockdown,
/// the fallback for whatever the presentation options and keyboard tap could
/// not block. Idempotent while installed. NSNotificationCenter is
/// thread-safe, and the handlers run on the main queue.
pub(super) fn install_focus_observers() {
    let mut observers = lock(&OBSERVERS);
    if !observers.is_empty() {
        return;
    }
    is_back();
    *lock(&OUT_OF_SIGHT) = false;
    let registrations = [
        (
            false,
            unsafe { NSApplicationDidBecomeActiveNotification },
            RcBlock::new(|_notification: *mut AnyObject| {
                let _ = catch_unwind(is_back);
            }) as Handler,
        ),
        (
            false,
            unsafe { NSApplicationDidResignActiveNotification },
            RcBlock::new(|_notification: *mut AnyObject| app_left(None)) as Handler,
        ),
        (
            true,
            unsafe { NSWorkspaceActiveSpaceDidChangeNotification },
            RcBlock::new(|_notification: *mut AnyObject| desktop_changed()) as Handler,
        ),
        (
            true,
            unsafe { NSWorkspaceSessionDidResignActiveNotification },
            RcBlock::new(|_notification: *mut AnyObject| session_resigned()) as Handler,
        ),
    ];
    for (workspace, name, block) in registrations {
        let registered = guarded(|| unsafe {
            let center: *mut AnyObject = if workspace {
                let shared: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
                msg_send![shared, notificationCenter]
            } else {
                msg_send![class!(NSNotificationCenter), defaultCenter]
            };
            let queue: *mut AnyObject = msg_send![class!(NSOperationQueue), mainQueue];
            if center.is_null() || queue.is_null() || name.is_null() {
                return None;
            }
            // The center copies the block. The returned token is +0; retain it
            // until removal.
            let token: *mut AnyObject = msg_send![
                center,
                addObserverForName: name,
                object: std::ptr::null_mut::<AnyObject>(),
                queue: queue,
                usingBlock: &*block
            ];
            let token = Retained::retain(token)?;
            Some((center as usize, Retained::into_raw(token) as usize))
        })
        .flatten();
        if let Some(entry) = registered {
            observers.push(entry);
        }
    }
}

/// Remove and release every observer `install_focus_observers` registered.
pub(super) fn remove_focus_observers() {
    let observers = std::mem::take(&mut *lock(&OBSERVERS));
    for (center, token) in observers {
        guarded(|| unsafe {
            let center = center as *mut AnyObject;
            let token = token as *mut AnyObject;
            let _: () = msg_send![center, removeObserver: token];
            // Balances the retain in `install_focus_observers`.
            drop(Retained::from_raw(token));
        });
    }
}
