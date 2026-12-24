//! Brings the exam back at once when another program has the keyboard. `crate::front`
//! decides, this file looks and acts, on a thread of its own.
//!
//! It asks who has the keyboard twenty times a second instead of waiting to be told: that
//! costs next to nothing and cannot be missed. Nothing in the exam waits for this
//! thread, and it waits for no other program. No setting of Windows is changed.
//!
//! The leaving is over before the watch over the focus looks again. So each one is kept
//! here until that watch has taken it for the record.

use super::overlay_rules::{is_windows_helper, Standing};
use super::program_identity::{self as identity, in_system_folder};
use super::window_watch::{put_on_top, standing_of};
use super::{cover_display, observe_foreground, process_of, set_exam_foreground, window_list};
use super::{EXAM_BROWSER, SHIELD_ACTIVE, VIRTUAL_DESKTOP_GUARD_EPOCH};
use crate::front::{Front, Holder, Step, LOOK_MS};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::WindowsAndMessaging::{
    GetAncestor, GetForegroundWindow, GetWindowLongPtrW, GetWindowThreadProcessId, IsHungAppWindow,
    IsIconic, PeekMessageW, SetForegroundWindow, ShowWindowAsync, GA_ROOT, GA_ROOTOWNER, GWL_STYLE,
    MSG, PM_NOREMOVE, SW_MINIMIZE, WS_MINIMIZEBOX,
};

/// So many windows wait for the record. The watch takes one at each of its looks.
const WAITING: usize = 4;

/// What the exam was left for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Left {
    /// As `observe_foreground` gave it, before anything was done.
    pub observed: (bool, bool, isize, bool, Option<String>),
    /// The window in the list of windows, and how much of the exam it covered.
    pub(super) window: isize,
    pub(super) covers: Option<u8>,
}

#[derive(Clone, Default)]
pub struct Leavings(Arc<Mutex<VecDeque<Left>>>);

impl Leavings {
    /// The oldest one that is not recorded yet.
    pub fn take(&self) -> Option<Left> {
        let mut waiting = self.0.lock().unwrap_or_else(|error| error.into_inner());
        waiting.pop_front()
    }

    fn add(&self, left: Left) {
        let mut waiting = self.0.lock().unwrap_or_else(|error| error.into_inner());
        let known = waiting.iter().any(|one| one.window == left.window);
        if !known && waiting.len() < WAITING {
            waiting.push_back(left);
        }
    }
}

pub(super) struct FrontWatch {
    exam: isize,
    front: Front,
    leavings: Leavings,
    /// The window with the keyboard at the look before, to keep each leaving once.
    before: isize,
    /// The question to Windows. A test puts one here that Windows refuses.
    pub(super) ask: fn(isize),
}

impl FrontWatch {
    pub(super) fn new(exam: isize, leavings: Leavings) -> Self {
        Self {
            exam,
            front: Front::default(),
            leavings,
            before: 0,
            ask: set_exam_foreground,
        }
    }

    pub(super) fn look(&mut self, now_ms: u64) -> Step {
        let window = unsafe { GetForegroundWindow() };
        let holder = self.holder(window);
        let step = self.front.look(now_ms, holder);
        if step == Step::Wait {
            return step;
        }
        // Also over a window that stays above all others, whoever has the keyboard. Before
        // that one goes, because Windows goes on to the window below.
        if window_list::is_topmost(root_of(window).0 as isize) {
            put_on_top(self.exam);
        }
        if let Step::PutAway(other) = step {
            // Refused for a program with more rights than ours. The exam then lies over
            // it, and goes on asking.
            let _ = unsafe { ShowWindowAsync(HWND(other as *mut _), SW_MINIMIZE) };
        }
        if unsafe { IsIconic(HWND(self.exam as *mut _)) }.as_bool() {
            cover_display(self.exam);
        }
        (self.ask)(self.exam);
        if step == Step::AskAsOther {
            ask_as_other(self.exam, window);
        }
        step
    }

    fn holder(&mut self, window: HWND) -> Holder {
        if window.0.is_null() {
            return Holder::Nobody;
        }
        let before = std::mem::replace(&mut self.before, window.0 as isize);
        if window_list::exam_has_keyboard(self.exam) {
            return Holder::Exam;
        }
        let pid = process_of(window);
        if pid == 0 || self.is_left_alone(pid) {
            return Holder::LeftAlone;
        }
        if before != window.0 as isize {
            self.keep(window);
        }
        // Minimising a dialog would leave its program behind it.
        let whole = unsafe { GetAncestor(window, GA_ROOTOWNER) };
        let whole = if whole.0.is_null() { window } else { whole };
        Holder::Other {
            window: whole.0 as isize,
            can_be_put_away: can_be_put_away(whole, pid),
        }
    }

    /// Everything the other watch answers in its own time, as before: the app itself,
    /// questions of Windows, locked screens and programs that help people.
    fn is_left_alone(&self, pid: u32) -> bool {
        if pid == std::process::id() || pid == EXAM_BROWSER.load(Ordering::SeqCst) {
            return true;
        }
        let Some(path) = identity::path_of(pid) else {
            return true;
        };
        let name = super::file_name(&path);
        let question = super::is_secure_or_system_process(name.as_deref())
            || name.is_some_and(|name| is_windows_helper(&name) || name == "lockapp.exe");
        // A name is nothing: only Windows itself writes there.
        (question && in_system_folder(&path)) || identity::may_be_a_helper(&path)
    }

    fn keep(&self, window: HWND) {
        let observed = observe_foreground(self.exam);
        // Another window came meanwhile. The next look sees that one.
        if observed.2 != window.0 as isize {
            return;
        }
        let root = root_of(window);
        self.leavings.add(Left {
            observed,
            window: root.0 as isize,
            covers: window_list::covers(self.exam, root),
        });
    }
}

fn root_of(window: HWND) -> HWND {
    unsafe { GetAncestor(window, GA_ROOT) }
}

/// Asks as a part of the program that has the keyboard, which may always hand it on. For
/// that a thread shares the input of the other program for a moment, and Windows makes
/// it wait until that program has answered. A window of ours must never do so: it would
/// hang together with the other one. So a thread without any window does it and ends.
/// While one waits there is no second.
pub(super) fn ask_as_other(exam: isize, window: HWND) {
    static ASKING: AtomicBool = AtomicBool::new(false);
    if window.0.is_null()
        || unsafe { IsHungAppWindow(window) }.as_bool()
        || ASKING.swap(true, Ordering::SeqCst)
    {
        return;
    }
    let window = window.0 as isize;
    let started = std::thread::Builder::new()
        .name("ams-front-ask".into())
        .spawn(move || {
            unsafe {
                // Gives this thread the queue that it needs for sharing.
                let _ = PeekMessageW(&mut MSG::default(), None, 0, 0, PM_NOREMOVE);
                let own = GetCurrentThreadId();
                let other = GetWindowThreadProcessId(HWND(window as *mut _), None);
                if AttachThreadInput(own, other, true).as_bool() {
                    let _ = SetForegroundWindow(HWND(exam as *mut _));
                    let _ = AttachThreadInput(own, other, false);
                }
            }
            ASKING.store(false, Ordering::SeqCst);
        });
    if started.is_err() {
        ASKING.store(false, Ordering::SeqCst);
    }
}

/// Only the window of a program: not the taskbar, the start menu or the overview of
/// open windows, and no notice of a virus scanner.
fn can_be_put_away(window: HWND, pid: u32) -> bool {
    let Some(path) = identity::path_of(pid) else {
        return false;
    };
    let of_windows = in_system_folder(&path);
    if of_windows && super::file_name(&path).is_some_and(|name| name == "explorer.exe") {
        let style = unsafe { GetWindowLongPtrW(window, GWL_STYLE) } as u32;
        return style & WS_MINIMIZEBOX.0 != 0;
    }
    if window_list::is_store_content(window) {
        return false;
    }
    window_list::is_ordinary(window)
        || matches!(
            standing_of(pid, Instant::now() + Duration::from_millis(LOOK_MS)),
            Some(Standing::Unknown | Standing::FalseName)
        )
}

/// Watches until the exam is over. Gives what the exam was left for.
pub fn spawn_front_watch(exam: isize) -> Leavings {
    let leavings = Leavings::default();
    let epoch = VIRTUAL_DESKTOP_GUARD_EPOCH.load(Ordering::SeqCst);
    let mut watch = FrontWatch::new(exam, leavings.clone());
    let started = std::thread::Builder::new()
        .name("ams-front".into())
        .spawn(move || {
            let start = Instant::now();
            loop {
                std::thread::sleep(Duration::from_millis(LOOK_MS));
                if !SHIELD_ACTIVE.load(Ordering::SeqCst)
                    || VIRTUAL_DESKTOP_GUARD_EPOCH.load(Ordering::SeqCst) != epoch
                {
                    break;
                }
                watch.look(start.elapsed().as_millis() as u64);
            }
        });
    if let Err(error) = started {
        // The watch over the focus still asks, only later.
        eprintln!("AMS Access: the quick watch over the front window did not start: {error}");
    }
    leavings
}
