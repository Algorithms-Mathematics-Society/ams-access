//! Looks at the programs, windows and screens during an exam, and once before it.
//! Asks this computer only, with no rights beyond those of the candidate.

use super::overlay_rules::{judge, listed, Windows};
use super::program_list::{running, Program};
use super::screens::{on_any_desktop, on_x11, Change, ScreenWatch};
use super::window_list::Desktop;
use super::{detect_display_server, emit_lockdown_record, shield_generation_active};
use crate::program_watch::list::Listed;
use crate::program_watch::{ask_to_close, Check, Look, Place, Reason, Sighting};
use core_rs::exam::OpenProgram;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

type LookCallback = Box<dyn Fn(Look, bool) -> bool + Send + Sync>;
static LOOK_CALLBACK: OnceLock<LookCallback> = OnceLock::new();
type ClosedCallback = Box<dyn Fn(Sighting) + Send + Sync>;
static CLOSED_CALLBACK: OnceLock<ClosedCallback> = OnceLock::new();

/// Takes each look of an exam, and whether somebody else is signed in as well.
/// It says whether staff are told what the exam has just been left for. Called on a
/// thread of its own.
pub fn set_look_callback(callback: impl Fn(Look, bool) -> bool + Send + Sync + 'static) {
    let _ = LOOK_CALLBACK.set(Box::new(callback));
}

/// Takes each program the app has ended, once per exam.
pub fn set_closed_program_callback(callback: impl Fn(Sighting) + Send + Sync + 'static) {
    let _ = CLOSED_CALLBACK.set(Box::new(callback));
}

/// How many screens the exam page counted the last time. It records a second one.
static PAGE_COUNT: AtomicUsize = AtomicUsize::new(0);

pub fn page_counted_displays(count: usize) {
    PAGE_COUNT.store(count, Ordering::SeqCst);
}

const PAUSE: Duration = Duration::from_secs(5);
/// `Watch` counts a look for three pauses at most.
const LONGEST_PAUSE: Duration = Duration::from_secs(15);

/// After the exam was left for a program: when that has lasted long enough for staff.
const LEFT_PAUSE: Duration = Duration::from_millis(3_200);
/// The page waits a second and a half for a word about the leaving. Half a second of
/// it is gone before it is noticed here.
const ANSWER: Duration = Duration::from_millis(700);

/// Staff are told about an unknown window after three looks. Where it took the keyboard
/// they follow each other this fast, so that it is known in time what the exam was left for.
const LOOKS: usize = 3;
const BETWEEN: Duration = Duration::from_millis(120);

enum Ask {
    /// The exam window does not have the keyboard any more.
    Left {
        /// When it still had it.
        since: Instant,
        told: Sender<bool>,
    },
    /// It has it again. Seen by a look, the next leaving is a new one, also for the same
    /// program.
    Back,
}

/// Asks the watch for a look out of turn.
pub(super) struct Asks(Sender<Ask>);

impl Asks {
    /// Whether staff are told what the exam was left for. If not, or if there is no
    /// answer in time, the leaving itself has to be told.
    pub(super) fn left(&self, since: Instant) -> bool {
        let (told, answer) = channel();
        self.0.send(Ask::Left { since, told }).is_ok()
            && answer.recv_timeout(ANSWER).unwrap_or(false)
    }

    pub(super) fn back(&self) {
        let _ = self.0.send(Ask::Back);
    }
}

/// Waits for the next look, or for one out of turn. `Err`: the exam is over.
fn wait(
    until: Instant,
    asked: &Receiver<Ask>,
    goes_on: impl Fn() -> bool,
) -> Result<Option<Ask>, ()> {
    loop {
        let left = until.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(None);
        }
        let question = asked.recv_timeout(left.min(Duration::from_millis(500)));
        if !goes_on() {
            return Err(());
        }
        if let Ok(question) = question {
            return Ok(Some(question));
        }
    }
}

/// The pause after a look: never more than a hundredth of the time goes into looking.
fn pause_after(took: Duration) -> Duration {
    (took * 100).clamp(PAUSE, LONGEST_PAUSE)
}

#[derive(Default)]
pub(super) struct Eyes {
    desktop: Option<Desktop>,
    /// The last thing that went wrong, so that it is written down once.
    trouble: String,
}

impl Eyes {
    /// The connection to an X11 desktop. On a Wayland desktop only if XWayland runs:
    /// asking would start it.
    fn desktop(&mut self, wayland: bool, programs: &[Program]) -> Result<&Desktop, Reason> {
        if self.desktop.is_none() {
            let there = std::env::var_os("DISPLAY").is_some_and(|name| !name.is_empty());
            let runs = || programs.iter().any(|program| program.file == "xwayland");
            if !there || (wayland && !runs()) {
                return Err(Reason::NotSupported);
            }
            match Desktop::open() {
                Ok(desktop) => self.desktop = Some(desktop),
                Err(error) => return Err(self.trouble(error, Reason::StartFailed)),
            }
        }
        self.desktop.as_ref().ok_or(Reason::Unknown)
    }

    fn trouble(&mut self, error: String, reason: Reason) -> Reason {
        if self.trouble != error {
            eprintln!("AMS Access: the look at the windows failed: {error}");
            self.trouble = error;
        }
        self.desktop = None;
        reason
    }

    fn windows(&mut self, programs: &[Program]) -> Windows {
        let wayland = !super::watchdogs_supported(&detect_display_server());
        let windows = match self.desktop(wayland, programs) {
            Ok(desktop) => desktop.windows(),
            Err(_) if wayland => return Windows::Partly(Vec::new()),
            Err(reason) => return Windows::Failed(reason),
        };
        match windows {
            Ok(windows) if wayland => Windows::Partly(windows),
            Ok(windows) => Windows::All(windows),
            Err(error) => {
                let reason = self.trouble(error, Reason::StoppedAnswering);
                match wayland {
                    true => Windows::Partly(Vec::new()),
                    false => Windows::Failed(reason),
                }
            }
        }
    }

    pub(super) fn look(&mut self) -> Look {
        let Some(programs) = running() else {
            let checks = [Check::Programs, Check::WindowsAbove, Check::CaptureMark];
            return Look {
                found: Vec::new(),
                failed: checks.map(|check| (check, Reason::Unknown)).into(),
            };
        };
        let windows = self.windows(&programs);
        judge(std::process::id(), &programs, windows)
    }

    fn screens(&self) -> core_rs::exam::Screens {
        let kernel = on_any_desktop();
        match &self.desktop {
            Some(desktop) if super::watchdogs_supported(&detect_display_server()) => {
                on_x11(desktop).unwrap_or(kernel)
            }
            _ => kernel,
        }
    }
}

/// The listed programs that have a window, and those that nobody starts an exam
/// with. During one the window part is left to the watch.
pub(super) fn open_programs(
    during_the_exam: bool,
) -> (Option<Vec<OpenProgram>>, Vec<&'static Listed>) {
    let Some(programs) = running() else {
        return (None, Vec::new());
    };
    let mut have_to_close: Vec<&'static Listed> = Vec::new();
    for program in programs.iter().filter(|program| !program.of_another) {
        let known = listed(Some(program), &[], false).filter(|known| known.has_to_be_closed());
        have_to_close.extend(known.filter(|known| !have_to_close.contains(known)));
    }
    let x11 = super::watchdogs_supported(&detect_display_server());
    if during_the_exam || !x11 {
        return (None, have_to_close);
    }
    // Nobody waits for a desktop that does not answer.
    let (send, answer) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let windows = Eyes::default().windows(&programs);
        let _ = send.send((programs, windows));
    });
    let open = match answer.recv_timeout(Duration::from_secs(2)) {
        Ok((programs, windows @ Windows::All(_))) => Some(ask_to_close(
            judge(std::process::id(), &programs, windows).found,
        )),
        _ => None,
    };
    (open, have_to_close)
}

/// Whether a person with another account has a session here as well. No name is read.
fn other_account_signed_in(sessions: &std::path::Path, own: u32) -> bool {
    let sessions = std::fs::read_dir(sessions).into_iter().flatten().flatten();
    sessions.into_iter().any(|session| {
        // Between the sessions there are pipes, and reading one would wait for ever.
        if !session.file_type().is_ok_and(|kind| kind.is_file()) {
            return false;
        }
        let session = std::fs::read_to_string(session.path()).unwrap_or_default();
        let is = |line: &str| session.lines().any(|it| it == line);
        let uid = session.lines().find_map(|line| line.strip_prefix("UID="));
        is("CLASS=user")
            && !is("STATE=closing")
            && uid
                .and_then(|uid| uid.parse().ok())
                .is_some_and(|uid: u32| uid != own)
    })
}

fn record(change: Change) {
    let (before, now) = (change.before.connected, change.now.connected);
    let copy = match change.now.mirrored {
        true => ", one shows the same picture as another",
        false => "",
    };
    emit_lockdown_record(
        "display_configuration_changed",
        &format!("Display configuration changed during the contest ({before} → {now}){copy}"),
        serde_json::json!({
            "severity": if change.more { "warning" } else { "info" },
            "source": "platform_lockdown",
            "before": before,
            "now": now,
            "mirrored": change.now.mirrored,
        }),
    );
}

/// Looks until the exam ends. Nothing here closes a program, takes the keyboard or
/// shows anything.
pub(super) fn spawn_overlay_watch(generation: u64) -> Asks {
    let (asks, asked) = channel();
    // Kept here as well: without anybody who could ask, waiting would not wait.
    let kept = asks.clone();
    let watch = move || {
        let _kept = kept;
        let start = Instant::now();
        let mut eyes = Eyes::default();
        let mut screens = ScreenWatch::default();
        let mut pause = Duration::from_secs(1);
        // The last look that told staff what the exam was left for.
        let mut told: Option<Instant> = None;
        loop {
            let goes_on = || shield_generation_active(generation);
            let Ok(ask) = wait(Instant::now() + pause, &asked, goes_on) else {
                return;
            };
            let asked_at = Instant::now();
            let mut looks = 0;
            let mut left_for = false;
            loop {
                let began = Instant::now();
                let look = eyes.look();
                if !goes_on() {
                    return;
                }
                let other_account = super::own_uid().is_ok_and(|own| {
                    other_account_signed_in(std::path::Path::new("/run/systemd/sessions"), own)
                });
                let took = began.elapsed();
                pause = pause_after(took);
                let callback = LOOK_CALLBACK.get();
                let answer = callback.and_then(|call| contain(|| call(look, other_account)));
                if answer == Some(true) {
                    told = Some(began);
                    left_for = true;
                }
                looks += 1;
                // The answer is due before the next one would be over.
                let late = asked_at.elapsed() + BETWEEN + took * 2 > ANSWER;
                // The look before this leaving was noticed may have come first.
                let open = |since: &Instant| told.is_none_or(|told| told < *since);
                let wants_more = matches!(&ask, Some(Ask::Left { since, .. }) if open(since));
                if !wants_more || looks == LOOKS || late {
                    break;
                }
                std::thread::sleep(BETWEEN);
            }
            if left_for {
                pause = LEFT_PAUSE;
            }
            if let Some(Ask::Left { since, told: say }) = ask {
                let _ = say.send(told.is_some_and(|told| told >= since));
            }
            let change = screens.look(
                eyes.screens(),
                PAGE_COUNT.load(Ordering::SeqCst),
                start.elapsed().as_millis() as u64,
            );
            if let Some(change) = change {
                record(change);
            }
        }
    };
    let name = "ams-overlay-watch".to_string();
    if let Err(error) = std::thread::Builder::new().name(name).spawn(watch) {
        eprintln!("AMS Access: the look at the windows did not start: {error}");
    }
    Asks(asks)
}

/// The app's side can panic when its window is gone. That must not end the app.
fn contain<T>(work: impl FnOnce() -> T) -> Option<T> {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(work)).ok()
}

/// The programs the app has ended in one exam, each told once.
#[derive(Default)]
pub(super) struct Closed {
    /// Told to end in the last round.
    ending: HashMap<u32, String>,
    told: HashSet<String>,
}

impl Closed {
    /// `ending`: the programs that are told to end now. Returns those of the round
    /// before that are gone, unless they were told already.
    pub(super) fn round(&mut self, ending: HashMap<u32, String>) -> Vec<String> {
        let before = std::mem::replace(&mut self.ending, ending);
        let mut gone = Vec::new();
        for (pid, name) in before {
            // One program can have several names, such as obs and obs-studio.
            let program = by_name(&name).map_or(name.as_str(), |listed| listed.key);
            if !self.ending.contains_key(&pid) && self.told.insert(program.to_string()) {
                gone.push(name);
            }
        }
        gone
    }
}

fn by_name(name: &str) -> Option<&'static Listed> {
    listed(None, &[name.to_string()], false)
}

pub(super) fn tell_closed(name: &str) {
    let program = match by_name(name) {
        Some(listed) => Sighting::listed(listed, Place::Unknown),
        None => Sighting::unlisted(name, name, Place::Unknown),
    };
    if let Some(callback) = CLOSED_CALLBACK.get() {
        contain(|| callback(program));
    }
}

#[cfg(test)]
#[path = "overlay_scan_tests.rs"]
mod tests;
