//! Leaving the exam on Windows is one entry for staff: the one that says what it was left
//! for, or else the leaving itself.
//!
//! An entry only stands in for the leaving when it was really sent and weighs as much.
//! `program_watch` says that after each look. A name that is a guess, a program over the
//! limit and a window nobody could look at leave the leaving to be told. A program that
//! was in front for a moment only gets a note, and that later: such a leaving is told as
//! well once the exam is back.

use crate::kiosk::TickInput;
use crate::program_watch::IN_FRONT_MS;
use std::time::Duration;

/// The page waits a second and a half before it tells the leaving itself. An unknown
/// window needs three looks, and its signature may be read meanwhile.
pub const BETWEEN: Duration = Duration::from_millis(120);
const LOOKS: usize = 5;

/// Shorter than this, the entry about a program may have been too short for more than a
/// note. The looks are up to two and a quarter seconds apart from what they measure.
const SHORT_MS: u64 = IN_FRONT_MS + 2_250;

/// From the moment the exam loses the keyboard until it has it again.
#[derive(Default)]
pub struct Leaving {
    /// Staff have an entry that stands in for this leaving.
    told: bool,
    /// The leaving has an entry of its own.
    recorded: bool,
    /// What has the keyboard, and whether staff were told that.
    front: Option<(Option<String>, isize)>,
    front_told: bool,
    /// When it began, and the name of what it was left for.
    began: Option<(u64, Option<String>)>,
}

impl Leaving {
    /// Before each look: who has the keyboard. Says what the exam was left for when it is
    /// back and that leaving still needs an entry of its own.
    #[must_use]
    pub fn observed(&mut self, now: &TickInput) -> Option<String> {
        if now.exam_is_foreground {
            let over = std::mem::take(self);
            let (began, name) = over.began?;
            let short = now.now_ms.saturating_sub(began) < SHORT_MS;
            return (over.told && !over.recorded && short)
                .then(|| name.unwrap_or_else(|| "unknown".into()));
        }
        if now.foreground_is_null || now.foreground_is_secure_system {
            return None;
        }
        self.began
            .get_or_insert_with(|| (now.now_ms, now.foreground_process.clone()));
        let front = match &now.foreground_process {
            Some(name) => (Some(name.clone()), 0),
            None => (None, now.foreground_hwnd),
        };
        // Without one before it, the look that told staff was quicker than this.
        if self.front.as_ref().is_some_and(|before| *before != front) {
            self.front_told = false;
        }
        self.front = Some(front);
        None
    }

    /// Whether an entry about a window would stand in for the leaving, and so has to
    /// weigh as much. Not any more once the leaving was told.
    pub fn is_open(&self) -> bool {
        !self.recorded
    }

    /// After each look: whether it told staff what the exam was left for.
    pub fn looked(&mut self, staff_were_told: bool) {
        self.told |= staff_were_told;
        self.front_told |= staff_were_told;
    }

    /// The exam was left and nobody knows yet what for: looks again a few times. `look`
    /// waits before it looks, and says None when the exam is back or over.
    pub fn look_again(&mut self, mut look: impl FnMut(bool) -> Option<bool>) {
        for _ in 0..LOOKS {
            if self.told {
                return;
            }
            match look(self.is_open()) {
                Some(staff_were_told) => self.looked(staff_were_told),
                None => return,
            }
        }
    }

    /// Whether this is the leaving and it may still get an entry with a name.
    pub fn has_to_wait(&self, event: &str) -> bool {
        event == "focus_loss" && !self.told
    }

    /// Whether this event of the focus watch has to be recorded.
    pub fn has_to_be_recorded(&mut self, event: &str) -> bool {
        match event {
            "focus_loss" => {
                self.recorded |= !self.told;
                !self.told
            }
            "focus_loss_persistent" => !self.front_told,
            _ => true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::kiosk::{decide, Action, KioskState};
    use crate::program_watch::{event::Now, list, Look, Place, Sighting, Watch};

    /// The focus watch of Windows without Windows, with the real rules.
    #[derive(Default)]
    struct Exam {
        ms: u64,
        rounds: u32,
        kiosk: KioskState,
        leaving: Leaving,
        watch: Watch,
        away: bool,
        /// Kind and severity of what staff read as beginning, in order.
        staff: Vec<(String, String)>,
    }

    type Front<'a> = Option<(&'a str, Sighting)>;

    impl Exam {
        fn look(&mut self, front: &Front) -> bool {
            let mut look = Look::default();
            if let Some((_, window)) = front {
                let mut window = window.clone();
                window.instead_of_leaving = self.leaving.is_open();
                look.found.push(window);
            }
            let now = Now {
                unix_ms: self.ms,
                from_server: false,
                steady_ms: self.ms,
            };
            for event in self.watch.look(look, now) {
                if event.evidence["state"] == "end" {
                    continue;
                }
                let severity = event.evidence["severity"].as_str().expect("text");
                self.staff.push((event.kind.into(), severity.into()));
            }
            self.watch.left_for().is_some()
        }

        /// One round of the focus watch. `back`: the exam has the keyboard again after so
        /// many of the quick looks.
        fn round(&mut self, front: &Front, back: usize) {
            self.ms += 750;
            self.rounds += 1;
            let input = TickInput {
                now_ms: self.ms,
                exam_is_foreground: front.is_none(),
                foreground_is_null: false,
                foreground_hwnd: 7,
                foreground_is_secure_system: false,
                foreground_process: front.as_ref().map(|(name, _)| name.to_string()),
                is_fullscreen: true,
                is_always_on_top: true,
            };
            if self.leaving.observed(&input).is_some() {
                self.staff.push(("focus_loss".into(), "own".into()));
            }
            let left = front.is_some() && !self.away;
            self.away = front.is_some();
            if left || self.rounds.is_multiple_of(2) {
                let told = self.look(front);
                self.leaving.looked(told);
            }
            let mut waiting = false;
            for action in decide(&mut self.kiosk, input) {
                let Action::Report { event, .. } = action else {
                    continue;
                };
                if self.leaving.has_to_wait(event) {
                    waiting = true;
                } else {
                    self.record(event);
                }
            }
            if waiting {
                let mut leaving = std::mem::take(&mut self.leaving);
                let mut looks = 0;
                leaving.look_again(|open| {
                    assert!(open);
                    looks += 1;
                    self.ms += 120;
                    (looks <= back).then(|| self.look(front))
                });
                self.leaving = leaving;
                self.record("focus_loss");
            }
        }

        fn record(&mut self, event: &str) {
            if self.leaving.has_to_be_recorded(event) {
                self.staff.push((event.into(), "own".into()));
            }
        }

        /// Leaves the exam for so many rounds and comes back for longer than a minute.
        fn leave(&mut self, front: Front, rounds: usize) -> Vec<(String, String)> {
            self.staff.clear();
            (0..rounds).for_each(|_| self.round(&front, 9));
            (0..90).for_each(|_| self.round(&None, 9));
            self.staff.clone()
        }
    }

    fn listed(confirmed: bool) -> Sighting {
        let listed = list::PROGRAMS
            .iter()
            .find(|listed| listed.confirmed == confirmed && !listed.category.works_unseen());
        Sighting::listed(listed.expect("on the list"), Place::Front)
    }

    fn unknown() -> Sighting {
        Sighting::unlisted("/x", "x", Place::Front)
    }

    fn own(kind: &str) -> (String, String) {
        (kind.into(), "own".into())
    }

    fn told(kind: &str, severity: &str) -> (String, String) {
        (kind.into(), severity.into())
    }

    #[test]
    fn a_known_program_in_front_is_one_entry() {
        let mut exam = Exam::default();
        let staff = exam.leave(Some(("chrome.exe", listed(true))), 40);
        assert_eq!(staff, [told("program_in_front", "warning")]);
    }

    /// The exam comes back by itself within moments. The program then only gets a note, so
    /// the leaving is told itself, each time.
    #[test]
    fn a_known_program_that_was_in_front_for_a_moment_does_not_hide_the_leaving() {
        for rounds in 1..=4 {
            let mut exam = Exam::default();
            let front = Some(("chrome.exe", listed(true)));
            for _ in 0..3 {
                exam.staff.clear();
                (0..rounds).for_each(|_| exam.round(&front, 0));
                exam.round(&None, 9);
                // Often enough, and the program has its entry as well.
                let itself = exam.staff.iter().filter(|it| **it == own("focus_loss"));
                assert_eq!(itself.count(), 1, "{rounds}: {:?}", exam.staff);
            }
        }
    }

    #[test]
    fn an_unknown_window_in_front_is_one_entry_that_weighs_as_much() {
        let mut exam = Exam::default();
        let staff = exam.leave(Some(("x.exe", unknown())), 40);
        assert_eq!(staff, [told("unknown_window_over_exam", "warning")]);
    }

    #[test]
    fn over_the_limit_the_leaving_is_told_every_time() {
        for window in [listed(true), unknown()] {
            let mut exam = Exam::default();
            let mut leavings = 0;
            for _ in 0..30 {
                let staff = exam.leave(Some(("x.exe", window.clone())), 40);
                let named = staff.iter().any(|(_, severity)| severity == "warning");
                let itself = staff.contains(&own("focus_loss"));
                assert!(named != itself, "{staff:?}");
                // Nobody told what it is, so it is also told that it stays away.
                assert_eq!(itself, staff.contains(&own("focus_loss_persistent")));
                leavings += usize::from(itself);
            }
            assert!(leavings > 0, "the limit was reached");
        }
    }

    #[test]
    fn a_name_that_is_a_guess_leaves_the_leaving_beside_it() {
        let mut exam = Exam::default();
        let staff = exam.leave(Some(("x.exe", listed(false))), 8);
        assert!(staff.contains(&own("focus_loss")), "{staff:?}");
        assert!(
            staff.contains(&told("program_in_front", "info")),
            "{staff:?}"
        );
    }

    #[test]
    fn back_before_staff_were_told_of_the_window_is_a_leaving() {
        for looks in [0, 1] {
            let mut exam = Exam::default();
            exam.round(&Some(("x.exe", unknown())), looks);
            (0..90).for_each(|_| exam.round(&None, 9));
            assert_eq!(exam.staff, [own("focus_loss")], "{looks}");
        }
    }

    /// Its signature was not read in time, so the leaving was told already.
    #[test]
    fn a_window_that_is_told_after_the_leaving_is_a_note() {
        let mut exam = Exam::default();
        let front = Some(("x.exe", unknown()));
        exam.round(&front, 1);
        assert_eq!(exam.staff, [own("focus_loss")]);
        (0..6).for_each(|_| exam.round(&front, 9));
        let expected = [own("focus_loss"), told("unknown_window_over_exam", "info")];
        assert_eq!(exam.staff[..2], expected);
    }

    #[test]
    fn another_program_in_front_is_not_covered_by_the_first() {
        let at = |now_ms, name: &str| TickInput {
            now_ms,
            exam_is_foreground: false,
            foreground_is_null: false,
            foreground_hwnd: 1,
            foreground_is_secure_system: false,
            foreground_process: Some(name.into()),
            is_fullscreen: true,
            is_always_on_top: true,
        };
        let mut leaving = Leaving::default();
        // The look was quicker than the watch over the keyboard.
        leaving.looked(true);
        assert_eq!(leaving.observed(&at(1, "a.exe")), None);
        assert!(!leaving.has_to_be_recorded("focus_loss_persistent"));
        assert_eq!(leaving.observed(&at(2, "b.exe")), None);
        assert!(leaving.has_to_be_recorded("focus_loss_persistent"));
        // It is still the same leaving, and other events are never held back.
        assert!(!leaving.has_to_be_recorded("focus_loss"));
        assert!(leaving.has_to_be_recorded("workstation_locked"));
        // Back in the exam, what was told is over.
        let back = TickInput {
            exam_is_foreground: true,
            ..at(3, "")
        };
        assert_eq!(leaving.observed(&back), Some("a.exe".into()));
        assert_eq!(leaving.observed(&back), None, "once");
        assert!(leaving.has_to_be_recorded("focus_loss"));
    }
}
