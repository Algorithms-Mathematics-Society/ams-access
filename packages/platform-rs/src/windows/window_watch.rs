//! Looks at the windows around the exam about every 1.5 seconds, from the thread
//! that watches the focus.

use super::front_watch::Left;
use super::overlay_rules::{Above, OnTop, Order, Place, Signature, Standing, Window};
use super::program_identity::{self as identity, FileIdentity};
use super::{program_scan, window_list};
use crate::program_watch::{Check, Look, Place as InExam, Reason};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::{
    IsIconic, SetWindowPos, HWND_TOPMOST, SWP_ASYNCWINDOWPOS, SWP_NOACTIVATE, SWP_NOMOVE,
    SWP_NOOWNERZORDER, SWP_NOSIZE,
};

/// So long one look may read files it has not seen.
const READING: Duration = Duration::from_millis(200);

pub struct WindowWatch {
    exam: isize,
    on_top: OnTop,
}

/// What one look saw.
#[derive(Default)]
pub struct Seen {
    /// Where the exam window belongs now. Nothing was changed yet.
    pub order: Order,
    pub programs: Look,
    /// Somebody else is signed in on this computer as well.
    pub other_account: bool,
}

impl WindowWatch {
    pub fn new(exam: isize) -> Self {
        Self {
            exam,
            on_top: OnTop::default(),
        }
    }

    /// `leaving_open`: the exam was left and staff do not know it yet, so an entry about
    /// the window it was left for stands in for that. See `leaving`.
    /// `left`: a window that had the keyboard since the last look. By now the exam is back
    /// and the window minimised; for the record it counts as it was.
    pub fn look(&mut self, now_ms: u64, leaving_open: bool, left: Option<&Left>) -> Seen {
        let until = Instant::now() + READING;
        let (processes, windows) = (
            super::running_programs(),
            window_list::look(Some(self.exam)),
        );
        let (Ok(processes), Some(mut windows)) = (processes, windows) else {
            let failed = [Check::Programs, Check::WindowsAbove, Check::CaptureMark];
            return Seen {
                programs: Look {
                    failed: failed.map(|check| (check, Reason::Unknown)).into(),
                    ..Look::default()
                },
                ..Seen::default()
            };
        };
        // What lies over the exam is read first.
        let order = self.order(now_ms, &windows, until);
        if let Some(left) = left {
            for window in windows.iter_mut().filter(|it| it.id == left.window) {
                window.place = Place::Front;
                window.covers = left.covers;
            }
        }
        let mut programs = Look::default();
        if !windows.is_empty() && windows.iter().all(|window| window.hides.is_none()) {
            programs.failed.push((Check::CaptureMark, Reason::Unknown));
        }
        let running = program_scan::running(&processes, &windows, until);
        programs.found = program_scan::sightings(&running, signature_of);
        for one in &mut programs.found {
            one.instead_of_leaving = leaving_open && one.place == InExam::Front;
        }
        Seen {
            order,
            programs,
            other_account: program_scan::other_account(&processes),
        }
    }

    fn order(&mut self, now_ms: u64, windows: &[Window], until: Instant) -> Order {
        // Another program has the keyboard: `front_watch` answers that.
        let minimised = unsafe { IsIconic(HWND(self.exam as *mut _)) }.as_bool();
        if minimised || !window_list::exam_has_keyboard(self.exam) {
            return Order::Leave;
        }
        let above: Vec<Above> = windows
            .iter()
            .filter(|window| window.is_over_exam())
            .map(|window| Above {
                id: window.id,
                keep: window.must_stay_visible(standing_of(window.pid, until)),
            })
            .collect();
        self.on_top.decide(now_ms, &above)
    }

    pub fn put(&self, order: Order) {
        match order {
            Order::Leave => {}
            Order::Top => raise(self.exam, HWND_TOPMOST),
            Order::Below(window) => raise(self.exam, HWND(window as *mut _)),
        }
    }
}

/// Whether the exam really is among the windows that stay on top. The answer of
/// the window library is only what it was told to do last.
pub fn is_on_top(exam: isize) -> bool {
    window_list::is_topmost(exam)
}

pub fn put_on_top(exam: isize) {
    raise(exam, HWND_TOPMOST);
}

/// Neither gives the window the keyboard nor waits for its thread.
fn raise(exam: isize, below: HWND) {
    let how = SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE | SWP_NOOWNERZORDER | SWP_ASYNCWINDOWPOS;
    let exam = HWND(exam as *mut _);
    if let Err(error) = unsafe { SetWindowPos(exam, Some(below), 0, 0, 0, 0, how) } {
        eprintln!("AMS Access: the exam window stays where it is: {error}");
    }
}

/// None until the program is known.
pub(super) fn standing_of(pid: u32, until: Instant) -> Option<Standing> {
    let program = identity::identity(&identity::path_of(pid)?, until)?;
    Some(program.standing(signature_of(&program)?))
}

type Checks = HashMap<PathBuf, (Arc<FileIdentity>, Option<Signature>)>;
static CHECKS: Mutex<Option<Checks>> = Mutex::new(None);

/// The signature of a program, checked once. Windows reads the whole file for
/// that, seconds on a slow disk, and the thread that watches the focus cannot
/// stand still so long. So a thread of its own does it and ends. None meanwhile.
pub(super) fn signature_of(program: &Arc<FileIdentity>) -> Option<Signature> {
    let mut checks = CHECKS.lock().unwrap_or_else(|error| error.into_inner());
    let checks = checks.get_or_insert_default();
    if let Some((checked, signature)) = checks.get(&program.path) {
        // Another file in the same place is read again, and is another identity.
        if Arc::ptr_eq(checked, program) {
            return signature.clone();
        }
    }
    checks.insert(program.path.clone(), (program.clone(), None));
    let path = program.path.clone();
    let program = program.clone();
    let started = std::thread::Builder::new()
        .name("signature".into())
        .spawn(move || remember(&program, identity::signature(&program.path)));
    if let Err(error) = started {
        eprintln!("AMS Access: a signature was not checked: {error}");
        // So that the next look tries again.
        checks.remove(&path);
    }
    None
}

fn remember(program: &Arc<FileIdentity>, signature: Signature) {
    let mut checks = CHECKS.lock().unwrap_or_else(|error| error.into_inner());
    let checks = checks.get_or_insert_default();
    let place: &Path = &program.path;
    if let Some((checked, answer)) = checks.get_mut(place) {
        if Arc::ptr_eq(checked, program) {
            *answer = Some(signature);
        }
    }
}
