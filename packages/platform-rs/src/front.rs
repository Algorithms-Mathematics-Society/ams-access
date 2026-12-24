//! How the exam comes back when another program has the keyboard on Windows. Decided
//! here without any system, from who has it at each look.
//!
//! Windows may refuse a program that asks to come to the front while somebody uses
//! another one, and then nothing happens however often it asks. So the exam asks once,
//! and if the other window is still there at the next look it is minimised, which
//! everybody may do. Windows then goes on to the next window: the exam, or one more that
//! is minimised as well. What cannot be minimised is asked for its place.

/// Time between two looks.
pub const LOOK_MS: u64 = 50;
/// So many tries follow each other at every look. Then the pauses begin.
const QUICK_TRIES: u32 = 10;
const FIRST_PAUSE_MS: u64 = 750;
const LONGEST_PAUSE_MS: u64 = 6_000;
/// While one window goes, nobody may have the keyboard for a moment. Longer than this
/// it is something else, such as a locked screen.
const BETWEEN_WINDOWS_MS: u64 = 1_000;
/// A program that comes back again and again is answered more slowly after so many
/// times, so that the screen does not flicker. A calm while and it starts anew.
const FREE_RETURNS: u32 = 12;
const LONGEST_WAIT_MS: u64 = 1_500;
const CALM_MS: u64 = 10_000;

/// Who has the keyboard.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Holder {
    Exam,
    Nobody,
    /// A question of Windows, a locked screen, or help for a person. Never fought.
    LeftAlone,
    Other {
        window: isize,
        /// False for parts of the desktop itself, which cannot be minimised.
        can_be_put_away: bool,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Wait,
    /// Ask Windows to bring the exam to the front.
    Ask,
    /// Minimise this window, then ask.
    PutAway(isize),
    /// Ask in the name of the program that has the keyboard, which Windows does not
    /// refuse. Last, because it waits for that program.
    AskAsOther,
}

#[derive(Debug)]
struct Away {
    window: isize,
    tries: u32,
    next_ms: u64,
    seen_ms: u64,
}

#[derive(Debug, Default)]
pub struct Front {
    away: Option<Away>,
    returns: u32,
    back_ms: u64,
    answered_ms: u64,
}

impl Front {
    pub fn look(&mut self, now_ms: u64, holder: Holder) -> Step {
        match holder {
            Holder::Exam => {
                if self.away.take().is_some() {
                    self.back_ms = now_ms;
                }
                if now_ms.saturating_sub(self.back_ms) >= CALM_MS {
                    self.returns = 0;
                }
                Step::Wait
            }
            Holder::LeftAlone => {
                self.away = None;
                Step::Wait
            }
            Holder::Nobody => match &self.away {
                Some(away) if now_ms.saturating_sub(away.seen_ms) < BETWEEN_WINDOWS_MS => Step::Ask,
                _ => Step::Wait,
            },
            Holder::Other {
                window,
                can_be_put_away,
            } => self.other(now_ms, window, can_be_put_away),
        }
    }

    fn other(&mut self, now_ms: u64, window: isize, can_be_put_away: bool) -> Step {
        if self.away.as_ref().is_none_or(|away| away.window != window) {
            self.returns = self.returns.saturating_add(1);
            // Counted from the last answer, so that windows that take turns cannot
            // put it off.
            let next_ms = self.answered_ms + wait_ms(self.returns);
            self.away = Some(Away {
                window,
                // One window went and the next one came: asking was not enough.
                tries: u32::from(self.away.is_some()),
                next_ms,
                seen_ms: now_ms,
            });
        }
        let Some(away) = &mut self.away else {
            return Step::Wait;
        };
        away.seen_ms = now_ms;
        if now_ms < away.next_ms {
            return Step::Wait;
        }
        // The first try only asks: often that is enough, and no window is touched.
        // A plain question comes after each stronger try, once the window is gone.
        let step = match away.tries % 4 {
            0 | 2 if away.tries < QUICK_TRIES => Step::Ask,
            1 | 2 if can_be_put_away => Step::PutAway(window),
            _ => Step::AskAsOther,
        };
        away.next_ms = now_ms + pause_ms(away.tries);
        away.tries = away.tries.saturating_add(1);
        self.answered_ms = now_ms;
        step
    }
}

/// How long the exam waits before it answers a program that came to the front so often.
fn wait_ms(returns: u32) -> u64 {
    match returns.checked_sub(FREE_RETURNS + 1) {
        Some(more) => (250 << more.min(4)).min(LONGEST_WAIT_MS),
        None => 0,
    }
}

fn pause_ms(tries: u32) -> u64 {
    match (tries + 1).checked_sub(QUICK_TRIES) {
        Some(more) => (FIRST_PAUSE_MS << more.min(4)).min(LONGEST_PAUSE_MS),
        // The next look, also if it comes a little early.
        None => LOOK_MS / 2,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A computer with one other program in front of the exam.
    struct Desk {
        front: Front,
        now_ms: u64,
        holder: Holder,
        /// Whether Windows lets the exam come forward when it only asks.
        lets_ask: bool,
        /// Whether the window can be minimised by us at all.
        lets_put_away: bool,
        lets_ask_as_other: bool,
        steps: Vec<(u64, Step)>,
    }

    fn other(window: isize) -> Holder {
        Holder::Other {
            window,
            can_be_put_away: true,
        }
    }

    impl Desk {
        fn with(holder: Holder) -> Self {
            Self {
                front: Front::default(),
                now_ms: 1_000,
                holder,
                lets_ask: false,
                lets_put_away: true,
                lets_ask_as_other: true,
                steps: Vec::new(),
            }
        }

        fn look(&mut self) {
            self.now_ms += LOOK_MS;
            let step = self.front.look(self.now_ms, self.holder);
            if step == Step::Wait {
                return;
            }
            self.steps.push((self.now_ms, step));
            // Windows only refuses while somebody has the keyboard.
            let asked = self.lets_ask || self.holder == Holder::Nobody;
            let put_away = matches!(step, Step::PutAway(_)) && self.lets_put_away;
            let as_other = step == Step::AskAsOther && self.lets_ask_as_other;
            if asked || put_away || as_other {
                self.holder = Holder::Exam;
            }
        }

        /// Looks until the exam is back and says how long that took.
        fn back_after(&mut self) -> Option<u64> {
            let from = self.now_ms;
            for _ in 0..1_200 {
                self.look();
                if self.holder == Holder::Exam {
                    self.look();
                    return Some(self.now_ms - LOOK_MS - from);
                }
            }
            None
        }

        fn steps(&self) -> Vec<Step> {
            self.steps.iter().map(|(_, step)| *step).collect()
        }
    }

    #[test]
    fn where_windows_lets_the_exam_come_back_no_window_is_touched() {
        let mut desk = Desk::with(other(7));
        desk.lets_ask = true;
        assert_eq!(desk.back_after(), Some(LOOK_MS));
        assert_eq!(desk.steps(), [Step::Ask]);
    }

    /// The case of the taskbar and of a click: Windows refuses, whoever asks.
    #[test]
    fn a_refusal_is_answered_by_putting_the_window_away() {
        let mut desk = Desk::with(other(7));
        for _ in 0..FREE_RETURNS {
            desk.holder = other(7);
            desk.steps.clear();
            assert!(desk.back_after().unwrap() <= 2 * LOOK_MS);
            assert_eq!(desk.steps(), [Step::Ask, Step::PutAway(7)]);
        }
    }

    /// Behind the first window another one waits, and behind that a third.
    #[test]
    fn every_next_window_is_answered_as_well() {
        let mut desk = Desk::with(other(1));
        for window in 1..=4 {
            desk.holder = other(window);
            assert!(desk.back_after().unwrap() <= 2 * LOOK_MS);
        }
    }

    #[test]
    fn a_part_of_the_desktop_is_never_minimised() {
        let mut desk = Desk::with(Holder::Other {
            window: 7,
            can_be_put_away: false,
        });
        assert_eq!(desk.back_after(), Some(2 * LOOK_MS));
        assert_eq!(desk.steps(), [Step::Ask, Step::AskAsOther]);
        // The taskbar, the start menu and the overview stay as they are for as long as
        // it takes.
        desk.holder = Holder::Other {
            window: 7,
            can_be_put_away: false,
        };
        desk.lets_ask_as_other = false;
        assert_eq!(desk.back_after(), None);
        let put_away = |step: &Step| matches!(step, Step::PutAway(_));
        assert!(!desk.steps().iter().any(put_away));
    }

    /// A program with more rights than the exam.
    #[test]
    fn a_window_that_cannot_be_minimised_is_asked_for_its_place() {
        let mut desk = Desk::with(other(7));
        desk.lets_put_away = false;
        assert!(desk.back_after().unwrap() <= 4 * LOOK_MS);
        assert_eq!(desk.steps.last().unwrap().1, Step::AskAsOther);
    }

    #[test]
    fn a_window_that_stays_is_tried_for_ever_without_a_busy_loop() {
        let mut desk = Desk::with(other(7));
        desk.lets_put_away = false;
        desk.lets_ask_as_other = false;
        assert_eq!(desk.back_after(), None);
        let at: Vec<u64> = desk.steps.iter().map(|(at, _)| *at).collect();
        let quick = at.iter().filter(|at| **at < 2_000).count();
        assert!((8..=13).contains(&quick), "{at:?}");
        let gaps = at.windows(2).map(|two| two[1] - two[0]);
        assert_eq!(gaps.max(), Some(LONGEST_PAUSE_MS));
        // A minute of looks.
        assert!((18..=30).contains(&at.len()), "{at:?}");
        assert!(desk.now_ms - at.last().unwrap() <= LONGEST_PAUSE_MS);
        // After the pauses began no try is a mere question.
        assert!(!desk.steps()[QUICK_TRIES as usize..].contains(&Step::Ask));
    }

    #[test]
    fn questions_of_windows_and_help_for_people_are_never_fought() {
        let mut desk = Desk::with(Holder::LeftAlone);
        assert_eq!(desk.back_after(), None);
        assert_eq!(desk.steps, []);
        // Also when it came over a window the exam was just taking back.
        desk.holder = other(7);
        desk.look();
        desk.holder = Holder::LeftAlone;
        desk.steps.clear();
        (0..40).for_each(|_| desk.look());
        desk.holder = Holder::Nobody;
        (0..40).for_each(|_| desk.look());
        assert_eq!(desk.steps, []);
    }

    #[test]
    fn nobody_is_only_answered_right_after_a_window_went() {
        let mut desk = Desk::with(Holder::Nobody);
        (0..100).for_each(|_| desk.look());
        assert_eq!(desk.steps, [], "a locked screen is left alone");

        desk.holder = other(7);
        desk.look();
        desk.holder = Holder::Nobody;
        assert_eq!(desk.back_after(), Some(LOOK_MS));

        // A screen that is locked while another program is in front.
        let mut front = Front::default();
        front.look(0, other(7));
        assert_eq!(
            front.look(BETWEEN_WINDOWS_MS - 1, Holder::Nobody),
            Step::Ask
        );
        assert_eq!(front.look(BETWEEN_WINDOWS_MS, Holder::Nobody), Step::Wait);
        assert_eq!(front.look(60_000, Holder::Nobody), Step::Wait);
    }

    /// Two programs that both want to be first.
    #[test]
    fn a_program_that_keeps_coming_back_does_not_make_the_screen_flicker() {
        let mut desk = Desk::with(Holder::Exam);
        let start = desk.now_ms;
        let mut times = 0;
        while desk.now_ms < start + 60_000 {
            desk.holder = other(7);
            let took = desk.back_after().expect("it still comes back every time");
            assert!(took <= LONGEST_WAIT_MS + 3 * LOOK_MS, "{took}");
            times += 1;
        }
        assert!(times < 60, "{times} times in a minute");
        // After a calm while it is as quick as at first.
        (0..CALM_MS / LOOK_MS + 1).for_each(|_| desk.look());
        desk.holder = other(7);
        assert!(desk.back_after().unwrap() <= 2 * LOOK_MS);
    }

    /// Two windows that take turns without the exam in between.
    #[test]
    fn windows_that_take_turns_are_slowed_down_and_still_put_away() {
        let mut front = Front::default();
        let mut steps = Vec::new();
        for look in 0..1_200u64 {
            let now_ms = 1_000 + look * LOOK_MS;
            match front.look(now_ms, other(1 + (look % 2) as isize)) {
                Step::Wait => {}
                step => steps.push(step),
            }
        }
        // About every second and a half, for a minute.
        assert!((30..=60).contains(&steps.len()), "{steps:?}");
        let put_away = |step: &&Step| matches!(step, Step::PutAway(_));
        assert_eq!(steps.iter().filter(put_away).count(), steps.len() - 1);
    }
}
