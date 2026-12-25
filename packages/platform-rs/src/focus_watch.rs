//! The watch over the focus on Windows, without Windows: what has to be looked at when,
//! what of it goes to `leaving` for the record, and what has to be done. The app asks
//! Windows, does what is said here and nothing else.

use crate::kiosk::{decide, Action, KioskState, TickInput, KIOSK_TICK_MS};
use crate::leaving::{Change, Feed};
use std::collections::VecDeque;
use std::time::Duration;

/// Without anything new the windows are looked at in every second round.
const ROUNDS_PER_LOOK: u32 = 2;
/// So many windows that had the keyboard are looked up at once. The leavings beyond that
/// are told all the same, only without what a look says about the program.
const LOOKED_UP: usize = 4;
/// After looking up what the exam was left for there is a pause like this.
pub const BETWEEN_LOOKS: Duration = Duration::from_millis(120);

/// What is due now.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Due {
    /// Who has the keyboard and how the exam window lies.
    pub focus: bool,
    pub windows: bool,
}

pub struct FocusWatch {
    kiosk: KioskState,
    next_round: u64,
    rounds: u32,
    /// The record waits for another look at the windows.
    next_look: Option<u64>,
}

impl FocusWatch {
    /// All times are those of `leaving::steady_ms`.
    pub fn new(now: u64) -> Self {
        Self {
            kiosk: KioskState::default(),
            next_round: now + KIOSK_TICK_MS,
            rounds: 0,
            next_look: None,
        }
    }

    /// How long there is nothing to do, unless the exam is left.
    pub fn pause(&self, now: u64) -> Duration {
        let next = self
            .next_look
            .map_or(self.next_round, |look| look.min(self.next_round));
        Duration::from_millis(next.saturating_sub(now))
    }

    pub fn due(&mut self, now: u64) -> Due {
        let focus = now >= self.next_round;
        if focus {
            self.next_round = now + KIOSK_TICK_MS;
            self.rounds = self.rounds.wrapping_add(1);
        }
        let soon = self.next_look.take_if(|look| now >= *look).is_some();
        Due {
            focus,
            windows: soon || (focus && self.rounds.is_multiple_of(ROUNDS_PER_LOOK)),
        }
    }

    /// Who has the keyboard goes to the record, the rest has to be done. The quick watch
    /// has told most of it before; this one also sees what that one leaves alone.
    pub fn focus(&mut self, input: TickInput, changes: &Feed<Change>) -> Vec<Action> {
        let at = input.now_ms;
        let mut to_do = Vec::new();
        for action in decide(&mut self.kiosk, input) {
            match action {
                Action::Back => changes.push(Change::Back { at }),
                Action::Left { why, name } => changes.push(Change::Left {
                    since: at,
                    at,
                    why,
                    name,
                }),
                other => to_do.push(other),
            }
        }
        to_do
    }

    /// Of the windows that had the keyboard the last ones.
    pub fn to_look_up<T>(mut left: VecDeque<T>) -> VecDeque<T> {
        left.drain(..left.len().saturating_sub(LOOKED_UP));
        left
    }

    /// The record has the look, and may want another one soon.
    pub fn looked(&mut self, now: u64, wants: Option<Duration>) {
        self.next_look = wants.map(|wait| now + wait.as_millis() as u64);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn of_many_windows_the_last_ones_are_looked_up() {
        assert_eq!(FocusWatch::to_look_up((1..=9).collect()), [6, 7, 8, 9]);
        assert_eq!(FocusWatch::to_look_up((1..=2).collect()), [1, 2]);
    }

    #[test]
    fn a_wish_for_a_look_is_met_once_and_does_not_shift_the_rounds() {
        let mut watch = FocusWatch::new(0);
        watch.looked(100, Some(BETWEEN_LOOKS));
        assert_eq!(watch.pause(100), BETWEEN_LOOKS);
        let look = Due {
            focus: false,
            windows: true,
        };
        assert_eq!(watch.due(220), look);
        assert_eq!(watch.due(221), Due::default());
        assert_eq!(watch.pause(221).as_millis() as u64, KIOSK_TICK_MS - 221);
    }
}
