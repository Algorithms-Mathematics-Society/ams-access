//! What to do when another program is in front of the exam, decided without AppKit so
//! that every host can test it. `front` carries it out.
//!
//! Since macOS 14 an app that asks to come to the front may be refused, and it is not
//! told. So the exam asks, looks whether it helped, and goes on to the next way. Asking
//! costs nothing, so that comes first; hiding the other program is the last way.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// Who gets the keys.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum InFront {
    Exam,
    /// macOS itself asks or shows something that the exam must not push away.
    System,
    Program {
        may_be_hidden: bool,
    },
    /// The exam has the keys, but the screen shows a desktop without it: that of a program
    /// in full screen.
    ExamOutOfSight,
    /// macOS names nobody, as in the middle of a change.
    Nobody,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Act {
    /// The exam asks macOS for the front itself.
    Ask,
    /// Launch Services is asked to open the exam's app, as a click on its icon does.
    /// It brings a running app forward also when the app itself is refused.
    Open,
    /// The other program is hidden, and macOS gives the front to the next one, which is
    /// the exam on top of all ordinary windows.
    Hide,
    /// The screen goes back to the desktop of the exam.
    GoHome,
    /// Nothing: macOS is on the way there.
    Wait,
}

/// The ways one after the other, and how long each gets until the next look.
const WAYS: [(Act, u64); 7] = [
    (Act::Ask, 60),
    (Act::Ask, 80),
    (Act::Open, 140),
    (Act::Hide, 100),
    (Act::Ask, 150),
    (Act::Open, 250),
    (Act::Hide, 250),
];

/// The first of them that hides the other program.
const HIDE: usize = 3;

/// While macOS changes the desktop, how long until the next look.
const LOOK_FOR_HOME: Duration = Duration::from_millis(100);
/// So many looks wait for one change of the desktop. It takes well under a second.
const LOOKS: usize = 10;
/// How often the change is asked for.
const TIMES_HOME: usize = 2;

/// One return of the exam to the front.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Return {
    tried: usize,
    looked_for_home: usize,
    /// The other program keeps coming back, so it is hidden first of all.
    from_a_rival: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Next {
    Do(Act, Duration),
    /// The exam is in front, or a part of macOS that is left alone.
    Rest,
    /// Nothing helped. The slow watch starts again soon.
    GiveUp,
}

impl Return {
    pub fn from_a_rival() -> Self {
        Self {
            from_a_rival: true,
            ..Self::default()
        }
    }

    pub fn next(&mut self, front: InFront) -> Next {
        if front != InFront::ExamOutOfSight {
            // The change was given up with that, so the next one is asked for at once.
            self.looked_for_home = self.looked_for_home.next_multiple_of(LOOKS);
        }
        let may_be_hidden = match front {
            InFront::Exam | InFront::System => return Next::Rest,
            InFront::ExamOutOfSight => return self.go_home(),
            InFront::Program { may_be_hidden } => may_be_hidden,
            InFront::Nobody => false,
        };
        let way = match self.tried {
            0 if self.from_a_rival => HIDE,
            // The ways before it move back by one.
            tried if self.from_a_rival && tried <= HIDE => tried - 1,
            tried => tried,
        };
        let Some((act, pause)) = WAYS.get(way).copied() else {
            return Next::GiveUp;
        };
        self.tried += 1;
        let act = match act {
            Act::Hide if !may_be_hidden => Act::Ask,
            act => act,
        };
        Next::Do(act, Duration::from_millis(pause))
    }

    fn go_home(&mut self) -> Next {
        let look = self.looked_for_home;
        if look == LOOKS * TIMES_HOME {
            return Next::GiveUp;
        }
        self.looked_for_home += 1;
        let act = match look % LOOKS {
            0 => Act::GoHome,
            _ => Act::Wait,
        };
        Next::Do(act, LOOK_FOR_HOME)
    }

    pub fn has_tried(&self) -> bool {
        self.tried + self.looked_for_home > 0
    }
}

/// Keeps two programs that both want the front from taking turns as fast as they can. The
/// exam always comes back; after many returns in a short time it waits a moment first.
pub(super) struct Pace {
    returns: VecDeque<Instant>,
}

impl Pace {
    const MANY: usize = 6;
    const SHORT_TIME: Duration = Duration::from_secs(10);
    const MOMENT: Duration = Duration::from_millis(250);

    pub const fn new() -> Self {
        Self {
            returns: VecDeque::new(),
        }
    }

    /// Another program takes the front again and again.
    pub fn has_a_rival(&self, now: Instant) -> bool {
        let first = self.returns.front();
        self.returns.len() >= Self::MANY && first.is_some_and(|at| now - *at < Self::SHORT_TIME)
    }

    /// How long the next return has to wait.
    pub fn wait(&self, now: Instant) -> Duration {
        match self.returns.back() {
            Some(last) if self.has_a_rival(now) => {
                (*last + Self::MOMENT).saturating_duration_since(now)
            }
            _ => Duration::ZERO,
        }
    }

    pub fn returned(&mut self, now: Instant) {
        self.returns.push_back(now);
        if self.returns.len() > Self::MANY {
            self.returns.pop_front();
        }
    }
}

/// The parts of macOS that a person has to answer or that help a person: signing in and
/// the locked screen, passwords, permissions, reading aloud. Their files lie in folders
/// that only macOS can write to, so no other program can pass as one of them.
const LEFT_ALONE: &[&str] = &[
    "loginwindow",
    "ScreenSaverEngine",
    "SecurityAgent",
    "UserNotificationCenter",
    "VoiceOver",
    "coreautha",
    "universalAccessAuthWarn",
];

/// What a program in front is to the exam. `has_dock_icon`: an ordinary app, not a small
/// helper that lies over others, as tools for people with a disability do.
pub(super) fn program_in_front(path: Option<&str>, has_dock_icon: bool) -> InFront {
    let Some(path) = path else {
        return InFront::Program {
            may_be_hidden: false,
        };
    };
    // A folder of the candidate can be reached through the second one as well.
    let of_macos = path.starts_with("/System/") && !path.starts_with("/System/Volumes/Data/");
    let file = path.rsplit('/').next().unwrap_or(path);
    if of_macos && LEFT_ALONE.contains(&file) {
        return InFront::System;
    }
    // Safari and Terminal are apps like others, and so is the Finder. The rest of macOS
    // is not hidden.
    let ordinary = !of_macos
        || path.contains("/System/Applications/")
        || path.contains("/CoreServices/Finder.app/");
    InFront::Program {
        may_be_hidden: has_dock_icon && ordinary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const APP: InFront = InFront::Program {
        may_be_hidden: true,
    };
    const HELPER: InFront = InFront::Program {
        may_be_hidden: false,
    };

    /// A Mac on which only some ways work, each a moment after it was tried. The time
    /// until the exam is in front, and what was tried.
    fn come_back(front: InFront, works: &[Act], after_ms: u64) -> (Option<u64>, Vec<Act>) {
        let mut going_back = Return::default();
        let (mut now, mut back_at) = (0, None);
        let mut tried = Vec::new();
        loop {
            let seen = match back_at {
                Some(at) if at <= now => InFront::Exam,
                _ => front,
            };
            match going_back.next(seen) {
                Next::Rest => return (back_at, tried),
                Next::GiveUp => return (None, tried),
                Next::Do(act, pause) => {
                    if works.contains(&act) && back_at.is_none() {
                        back_at = Some(now + after_ms);
                    }
                    tried.push(act);
                    now += pause.as_millis() as u64;
                }
            }
        }
    }

    #[test]
    fn whichever_way_works_the_exam_is_back_within_half_a_second() {
        for works in [Act::Ask, Act::Open, Act::Hide] {
            let (back, tried) = come_back(APP, &[works], 50);
            let back = back.unwrap_or_else(|| panic!("{works:?} was not tried: {tried:?}"));
            assert!(back < 500, "{works:?} took {back} ms: {tried:?}");
        }
    }

    #[test]
    fn no_further_way_is_tried_once_the_exam_is_back() {
        assert_eq!(come_back(APP, &[Act::Ask], 50), (Some(50), vec![Act::Ask]));
        let (_, tried) = come_back(APP, &[Act::Open], 50);
        assert_eq!(tried, [Act::Ask, Act::Ask, Act::Open]);
    }

    #[test]
    fn a_mac_that_refuses_everything_is_not_asked_without_end() {
        let (back, tried) = come_back(APP, &[], 0);
        assert_eq!((back, tried.len()), (None, WAYS.len()));
        let lasts: u64 = WAYS.iter().map(|(_, pause)| pause).sum();
        assert!((500..=2_000).contains(&lasts), "{lasts} ms");
        assert!(WAYS.iter().all(|(_, pause)| *pause >= 50), "no busy loop");
    }

    #[test]
    fn from_the_desktop_of_another_program_the_screen_goes_home_once() {
        let (back, tried) = come_back(InFront::ExamOutOfSight, &[Act::GoHome], 700);
        assert_eq!(back, Some(700));
        // Asked once, and nothing disturbs the change until it is done.
        assert_eq!(tried[0], Act::GoHome);
        assert_eq!(tried[1..], [Act::Wait; 6]);

        // A Mac that does not go is asked again, and not without end.
        let (back, tried) = come_back(InFront::ExamOutOfSight, &[], 0);
        let asked = tried.iter().filter(|act| **act == Act::GoHome).count();
        assert_eq!(
            (back, asked, tried.len()),
            (None, TIMES_HOME, LOOKS * TIMES_HOME)
        );
    }

    #[test]
    fn a_program_that_went_to_full_screen_first_leaves_every_way_home() {
        let mut going_back = Return::default();
        while going_back.next(APP) != Next::GiveUp {}
        let home = going_back.next(InFront::ExamOutOfSight);
        assert!(matches!(home, Next::Do(Act::GoHome, _)), "{home:?}");
    }

    #[test]
    fn a_change_of_the_desktop_that_was_broken_off_is_asked_for_again_at_once() {
        let mut going_back = Return::default();
        let mut sees = |front| match going_back.next(front) {
            Next::Do(act, _) => Some(act),
            _ => None,
        };
        // For one look macOS names nobody, and that look switches the Dock off again.
        assert_eq!(sees(InFront::ExamOutOfSight), Some(Act::GoHome));
        assert_eq!(sees(InFront::ExamOutOfSight), Some(Act::Wait));
        assert_eq!(sees(InFront::Nobody), Some(Act::Ask));
        assert_eq!(sees(InFront::ExamOutOfSight), Some(Act::GoHome));
        for _ in 1..LOOKS {
            assert_eq!(sees(InFront::ExamOutOfSight), Some(Act::Wait));
        }
        // Not more often than before.
        assert_eq!(sees(InFront::ExamOutOfSight), None);
        assert_eq!(sees(APP), Some(Act::Ask));
        assert_eq!(sees(InFront::ExamOutOfSight), None);
    }

    #[test]
    fn a_program_that_keeps_coming_back_is_hidden_first_and_nothing_is_left_out() {
        let ways = |mut going_back: Return, front| {
            let mut tried = Vec::new();
            while let Next::Do(act, pause) = going_back.next(front) {
                tried.push((act, pause));
            }
            tried
        };
        let (usual, rival) = (Return::default(), Return::from_a_rival());
        let mut early = ways(rival, APP);
        assert_eq!(early[0].0, Act::Hide);
        let hide = early.remove(0);
        early.insert(HIDE, hide);
        assert_eq!(early, ways(usual, APP));
        // Whatever may not be hidden is asked, as ever.
        assert!(ways(rival, HELPER).iter().all(|(act, _)| *act != Act::Hide));
        // The same time for a Mac on which only the question helps.
        assert_eq!(ways(rival, HELPER).len(), ways(usual, HELPER).len());
    }

    #[test]
    fn helpers_and_unknown_programs_are_never_hidden() {
        for front in [HELPER, InFront::Nobody] {
            let (_, tried) = come_back(front, &[], 0);
            assert!(!tried.contains(&Act::Hide), "{front:?}: {tried:?}");
            assert!(come_back(front, &[Act::Ask], 50).0.is_some());
            assert!(come_back(front, &[Act::Open], 50).0.is_some());
        }
    }

    #[test]
    fn what_macos_asks_a_person_is_left_alone() {
        for path in [
            "/System/Library/CoreServices/loginwindow.app/Contents/MacOS/loginwindow",
            "/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent",
            "/System/Library/CoreServices/UserNotificationCenter.app/Contents/MacOS/UserNotificationCenter",
            "/System/Library/CoreServices/VoiceOver.app/Contents/MacOS/VoiceOver",
        ] {
            let front = program_in_front(Some(path), false);
            assert_eq!(front, InFront::System, "{path}");
            assert_eq!(come_back(front, &[], 0), (None, vec![]), "{path}");
        }
        // The name alone is worth nothing.
        for path in [
            "/Applications/SecurityAgent.app/Contents/MacOS/SecurityAgent",
            "/Users/me/System/loginwindow",
            "/System/Volumes/Data/Users/me/loginwindow",
        ] {
            assert_eq!(program_in_front(Some(path), true), APP, "{path}");
        }
    }

    #[test]
    fn a_question_that_appears_meanwhile_ends_the_return() {
        let mut going_back = Return::default();
        assert!(matches!(going_back.next(APP), Next::Do(Act::Ask, _)));
        assert_eq!(going_back.next(InFront::System), Next::Rest);
    }

    #[test]
    fn only_ordinary_apps_may_be_hidden() {
        for path in [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
            "/System/Volumes/Preboot/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari",
            "/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder",
        ] {
            assert_eq!(program_in_front(Some(path), true), APP, "{path}");
            assert_eq!(program_in_front(Some(path), false), HELPER, "{path}");
        }
        let dock = "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock";
        assert_eq!(program_in_front(Some(dock), true), HELPER);
        assert_eq!(program_in_front(None, true), HELPER);
    }

    #[test]
    fn a_program_that_always_comes_back_does_not_make_the_exam_flicker_or_stay_away() {
        let mut pace = Pace::new();
        let start = Instant::now();
        let mut now = start;
        let mut returns = 0;
        // The other program takes the front again 10 ms after each return.
        while now - start < Duration::from_secs(30) {
            let wait = pace.wait(now);
            assert!(wait < Duration::from_millis(300), "{wait:?}");
            assert_eq!(pace.has_a_rival(now), returns >= Pace::MANY as u32);
            now += wait;
            pace.returned(now);
            returns += 1;
            now += Duration::from_millis(10);
        }
        assert!((100..=130).contains(&returns), "{returns} returns in 30 s");
    }

    #[test]
    fn a_few_returns_are_never_held_up() {
        let mut pace = Pace::new();
        let start = Instant::now();
        for second in 0..60 {
            let now = start + Duration::from_secs(second * 3);
            assert_eq!(pace.wait(now), Duration::ZERO);
            pace.returned(now);
        }
        for quick in 0..5 {
            let now = start + Duration::from_secs(600 + quick);
            assert_eq!(pace.wait(now), Duration::ZERO, "{quick}");
            assert!(!pace.has_a_rival(now), "{quick}");
            pace.returned(now);
        }
    }
}
