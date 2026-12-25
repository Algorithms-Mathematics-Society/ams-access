//! Brings the exam back when another program gets the front, that is, the keys.
//!
//! The exam window lies on top of ordinary windows by its level, whoever is in front. But
//! the keys go to the program in front, and the Dock, the menu bar and the ways to switch
//! programs are off only while the exam is that program.
//!
//! What to do and when is decided in `front_rules`, and `front_calls` has the thread that
//! waits in between. Here is what is done, always on the main thread: AppKit called on
//! another one raises an exception that no `catch_unwind` holds, and the app once ended
//! two seconds into every exam that way.

use super::front_calls::{Calls, Exam};
use super::front_rules::{program_in_front, Act, InFront, Next, Return};
use super::kiosk_window::{self, guarded, on_main, shared_app};
use super::overlay_scan;
use objc2::rc::autoreleasepool;
use objc2::runtime::{AnyObject, Bool};
use objc2::{class, msg_send, sel};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// The main thread is busy when it does not get to one step in this time.
const MAIN_THREAD: Duration = Duration::from_millis(500);
/// Whoever took the front longer ago than this has nothing to do with a new leaving.
const LATELY: Duration = Duration::from_secs(1);

static CALLS: Calls = Calls::new();
/// The program that took the front the last time.
static TAKEN_BY: Mutex<Option<(i32, Instant)>> = Mutex::new(None);

struct ThisExam;

impl Exam for ThisExam {
    fn is_on(&self, generation: u64) -> bool {
        super::owns_desktop(generation)
    }

    fn step(&self, generation: u64, mut so_far: Return) -> Option<(Return, Next)> {
        on_main(MAIN_THREAD, move || {
            // It may have ended while this waited for its turn.
            if !super::owns_desktop(generation) {
                return (so_far, Next::GiveUp);
            }
            let next = so_far.next(look());
            match next {
                Next::Do(way, _) => act(way),
                Next::GiveUp => kiosk_window::fasten(),
                Next::Rest => {}
            }
            (so_far, next)
        })
    }

    fn settle(&self, generation: u64) {
        let _ = on_main(MAIN_THREAD, move || {
            if super::owns_desktop(generation) && look() == InFront::Exam {
                put_in_order();
            }
        });
    }
}

/// The front changed, or may have: see to it that the exam gets it back. Returns at once.
pub(super) fn call_back(generation: u64) {
    if !CALLS.call(&ThisExam, generation) {
        // No thread to be had: ask at least once.
        let _ = ThisExam.step(generation, Return::default());
    }
}

/// The slow watch, for whatever macOS did not tell. Costs one look while all is well.
pub(super) fn watch(generation: u64) {
    if on_main(MAIN_THREAD, look) != Some(InFront::Exam) {
        call_back(generation);
    }
}

/// Main thread only, when the front changed: remember who has it. The exam may have it
/// back before the look that tells staff what it was left for.
pub(super) fn remember_who_took_it(taken_by: Option<i32>) {
    let own = std::process::id() as i32;
    let taken_by = taken_by.or_else(overlay_scan::active_app);
    if let Some(pid) = taken_by.filter(|pid| *pid != own) {
        *TAKEN_BY.lock().unwrap_or_else(PoisonError::into_inner) = Some((pid, Instant::now()));
    }
}

pub(super) fn just_taken_by() -> Option<i32> {
    TAKEN_BY
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .filter(|(_, when)| when.elapsed() < LATELY)
        .map(|(pid, _)| pid)
}

/// Main thread only: who is in front. An exam that is there again is told as that, and is
/// only looser than usual on its way home.
fn look() -> InFront {
    let front = in_front();
    if front == InFront::Exam {
        kiosk_window::is_back();
    }
    if front != InFront::ExamOutOfSight {
        kiosk_window::fasten();
    }
    front
}

/// Main thread only.
fn in_front() -> InFront {
    autoreleasepool(|_| {
        let Some(pid) = overlay_scan::active_app() else {
            return InFront::Nobody;
        };
        if pid == std::process::id() as i32 {
            let ready = shared_app().and_then(|app| {
                guarded(|| unsafe {
                    let active: Bool = msg_send![app, isActive];
                    let hidden: Bool = msg_send![app, isHidden];
                    active.as_bool() && !hidden.as_bool()
                })
            });
            return match ready {
                Some(true) if on_another_space() => InFront::ExamOutOfSight,
                Some(true) => InFront::Exam,
                _ => InFront::Nobody,
            };
        }
        program_in_front(
            overlay_scan::path_of(pid).as_deref(),
            has_dock_icon(overlay_scan::app_of(pid)),
        )
    })
}

/// The exam window is on every desktop, but not on that of a program in full screen.
pub(super) fn on_another_space() -> bool {
    kiosk_window::main_window()
        .and_then(|window| guarded(|| unsafe { msg_send![window, isOnActiveSpace] }))
        .is_some_and(|here: Bool| !here.as_bool())
}

fn has_dock_icon(app: *mut AnyObject) -> bool {
    // NSApplicationActivationPolicyRegular
    const REGULAR: isize = 0;
    guarded(|| unsafe {
        if app.is_null() {
            return false;
        }
        let policy: isize = msg_send![app, activationPolicy];
        policy == REGULAR
    })
    .unwrap_or(false)
}

/// Main thread only.
fn act(way: Act) {
    autoreleasepool(|_| {
        match way {
            Act::Wait => return,
            Act::Ask => {}
            Act::GoHome => kiosk_window::loosen(),
            Act::Open => open_own_app(),
            Act::Hide => hide_who_is_in_front(),
        }
        // Whatever else was done, the exam asks as well: once the other program is
        // hidden, for example, nobody stands in the way of the question.
        ask();
    });
}

fn ask() {
    let Some(app) = shared_app() else {
        return;
    };
    // "Hide Others" in the menu of another program hides the exam too.
    guarded(|| unsafe {
        let hidden: Bool = msg_send![app, isHidden];
        if hidden.as_bool() {
            let _: () = msg_send![app, unhideWithoutActivation];
        }
    });
    // Not `activateWithOptions:` of NSRunningApplication: its option to ignore other apps
    // has no effect since macOS 14. This one of NSApplication is still in force, and
    // the new one is asked as well, because each has been seen refused where the other
    // was granted.
    guarded(|| unsafe {
        let _: () = msg_send![app, activateIgnoringOtherApps: Bool::YES];
    });
    guarded(|| unsafe {
        let macos_14: Bool = msg_send![app, respondsToSelector: sel!(activate)];
        if macos_14.as_bool() {
            let _: () = msg_send![app, activate];
        }
    });
    let Some(window) = kiosk_window::main_window() else {
        return;
    };
    guarded(|| unsafe {
        let minimized: Bool = msg_send![window, isMiniaturized];
        if minimized.as_bool() {
            let _: () = msg_send![window, deminiaturize: std::ptr::null::<AnyObject>()];
        }
        // On top also when the question is refused.
        let _: () = msg_send![window, orderFrontRegardless];
    });
    take_the_keys(app, window);
}

/// The exam window gets the keys of this app, unless this app shows a question itself.
fn take_the_keys(app: *mut AnyObject, window: *mut AnyObject) {
    guarded(|| unsafe {
        let question: *mut AnyObject = msg_send![app, modalWindow];
        let holder: *mut AnyObject = msg_send![app, keyWindow];
        // Making it the one with the keys also leads back to its desktop.
        if question.is_null() && (holder.is_null() || on_another_space()) {
            let _: () = msg_send![window, makeKeyAndOrderFront: std::ptr::null::<AnyObject>()];
        }
    });
}

/// As a click on the exam's icon does. The app runs, so macOS starts nothing: it brings
/// this one forward and tells it that it was opened again, which it ignores.
fn open_own_app() {
    guarded(|| unsafe {
        let bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
        let place: *mut AnyObject = msg_send![bundle, bundleURL];
        let kind: *mut AnyObject = match place.is_null() {
            true => return,
            false => msg_send![place, pathExtension],
        };
        // A development build has no app; its folder would open in the Finder.
        if overlay_scan::text(kind.cast()).as_deref() != Some("app") {
            return;
        }
        let how: *mut AnyObject = msg_send![class!(NSWorkspaceOpenConfiguration), configuration];
        let _: () = msg_send![how, setActivates: Bool::YES];
        let _: () = msg_send![how, setCreatesNewApplicationInstance: Bool::NO];
        let _: () = msg_send![how, setAddsToRecentItems: Bool::NO];
        let _: () = msg_send![how, setPromptsUserIfNeeded: Bool::NO];
        let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
        let nobody = std::ptr::null_mut::<block2::Block<dyn Fn(*mut AnyObject, *mut AnyObject)>>();
        let _: () = msg_send![
            workspace,
            openApplicationAtURL: place,
            configuration: how,
            completionHandler: nobody
        ];
    });
}

/// Its windows go, nothing in it is lost, and a click on its icon shows them again.
fn hide_who_is_in_front() {
    // Asked anew: only the program that is in front at this moment.
    if !matches!(
        in_front(),
        InFront::Program {
            may_be_hidden: true
        }
    ) {
        return;
    }
    let Some(pid) = overlay_scan::active_app() else {
        return;
    };
    let app = overlay_scan::app_of(pid);
    guarded(|| unsafe {
        if !app.is_null() {
            let _: Bool = msg_send![app, hide];
        }
    });
}

/// The exam is back: its window has the keys, and what the exam switches off is off.
fn put_in_order() {
    autoreleasepool(|_| {
        if let (Some(app), Some(window)) = (shared_app(), kiosk_window::main_window()) {
            take_the_keys(app, window);
        }
        kiosk_window::keep_presentation();
    });
}
