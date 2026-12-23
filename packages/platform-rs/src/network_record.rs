//! Whether an exam's network rules are in force, what its record says about them,
//! and when there is something to add to it. macOS and Linux share this.

use std::time::Duration;

/// What a look at the live rules found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Found {
    Fine,
    /// The rules have no effect. Loading them again helps.
    Gone(String),
    /// Traffic does not get to the rules. Loading them again changes nothing.
    Bypassed(String),
    /// Something looks odd. It can also be harmless.
    Odd(String),
    /// The helper gave no answer.
    Unknown,
}

impl Found {
    /// `answer` is the helper's. An older one cannot look and rejects the question.
    pub fn from_answer(answer: Result<(), String>) -> Self {
        let Err(error) = answer else {
            return Self::Fine;
        };
        let told = |begin| error.strip_prefix(begin).map(str::to_string);
        if let Some(why) = told("not_enforced: ") {
            Self::Gone(why)
        } else if let Some(why) = told("bypassed: ") {
            Self::Bypassed(why)
        } else if let Some(why) = told("unconfirmed: ") {
            Self::Odd(why)
        } else if error.starts_with("invalid request") {
            Self::Fine
        } else {
            Self::Unknown
        }
    }
}

/// What to add to the exam's record.
#[derive(Debug, PartialEq, Eq)]
pub enum News {
    Open(String),
    Holds,
    /// For the logs. It says nothing against the candidate.
    Odd(String),
}

/// How a piece of news is recorded.
pub struct Entry {
    pub kind: &'static str,
    pub detail: String,
    /// Whether an invigilator should weigh it, or it is only good to know.
    pub violation: bool,
}

impl News {
    /// `waited` is the time since the lockdown was asked for.
    pub fn entry(self, waited: Duration) -> Entry {
        let (kind, detail, violation) = match self {
            Self::Open(why) => (
                "network_lockdown_degraded",
                format!("The network may be open: {why}"),
                true,
            ),
            Self::Holds => (
                "network_lockdown_restored",
                format!(
                    "The network protection holds, {} s after it was asked for",
                    waited.as_secs()
                ),
                false,
            ),
            Self::Odd(why) => (
                "network_lockdown_unconfirmed",
                format!("The rules are loaded. {why}. Security software or a VPN can cause this"),
                false,
            ),
        };
        Entry {
            kind,
            detail,
            violation,
        }
    }
}

pub struct Record<Rules> {
    /// The rules in force, which the follower keeps current. `None` until they are.
    pub live: Option<Rules>,
    /// The record says that the network is open.
    open: bool,
    /// The record said since the start that the rules hold.
    held: bool,
    odd: bool,
}

impl<Rules> Default for Record<Rules> {
    fn default() -> Self {
        Self {
            live: None,
            open: false,
            held: false,
            odd: false,
        }
    }
}

impl<Rules> Record<Rules> {
    /// The page no longer waits for the start, or was told that it failed, and has
    /// recorded an open network. It says so once when it stops waiting and once
    /// more when the start has ended, which can be after the rules hold. True when
    /// there may be something of a failed start to lift: rules in force stay.
    pub fn given_back(&mut self) -> bool {
        self.open |= !self.held;
        self.live.is_none()
    }

    pub fn wants_another_try(&self) -> bool {
        self.open && self.live.is_none()
    }

    /// Whether to look again soon.
    pub fn unsettled(&self) -> bool {
        self.open
    }

    /// One piece of news for each change.
    pub fn found(&mut self, found: Found) -> Option<News> {
        self.live.as_ref()?;
        match found {
            Found::Gone(why) | Found::Bypassed(why) => {
                (!std::mem::replace(&mut self.open, true)).then_some(News::Open(why))
            }
            Found::Odd(why) if !std::mem::replace(&mut self.odd, true) => Some(News::Odd(why)),
            Found::Fine | Found::Odd(_) => {
                let news = std::mem::take(&mut self.open).then_some(News::Holds);
                self.held |= news.is_some();
                news
            }
            Found::Unknown => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gone() -> Found {
        Found::Gone("pf is switched off".into())
    }

    fn told(why: &str) -> Option<News> {
        Some(News::Open(why.into()))
    }

    fn in_force() -> Record<()> {
        Record {
            live: Some(()),
            ..Record::default()
        }
    }

    #[test]
    fn a_loss_is_recorded_at_once_and_once_and_so_is_its_end() {
        let mut record = in_force();
        assert_eq!(record.found(Found::Fine), None);
        assert_eq!(record.found(gone()), told("pf is switched off"));
        assert_eq!(record.found(gone()), None);
        // No answer is no news, and above all not that the rules hold.
        assert_eq!(record.found(Found::Unknown), None);
        assert_eq!(record.found(Found::Fine), Some(News::Holds));
        assert_eq!(record.found(Found::Fine), None);
        assert_eq!(record.found(Found::Bypassed("x".into())), told("x"));
    }

    #[test]
    fn something_odd_is_noted_once_and_never_as_an_open_network() {
        let mut record = in_force();
        let odd = || Found::Odd("nothing counted".into());
        assert_eq!(
            record.found(odd()),
            Some(News::Odd("nothing counted".into()))
        );
        for _ in 0..5 {
            assert_eq!(record.found(odd()), None);
            assert_eq!(record.found(Found::Fine), None);
        }
        assert!(!record.unsettled());
    }

    /// The page gives up while the first start still waits for the helper.
    #[test]
    fn a_start_that_ends_late_is_recorded_as_holding_exactly_once() {
        let mut record: Record<()> = Record::default();
        assert!(record.given_back(), "nothing is in force yet");
        assert!(record.wants_another_try());
        assert_eq!(record.found(Found::Fine), None, "not in force yet");

        record.live = Some(());
        assert!(!record.wants_another_try());
        // The follower looks before the page gives back the second time, or after.
        for looks_first in [true, false] {
            let mut record = Record {
                live: Some(()),
                open: true,
                ..Record::default()
            };
            let mut news = Vec::new();
            for looks in [looks_first, !looks_first, true, true] {
                if looks {
                    news.extend(record.found(Found::Fine));
                } else {
                    assert!(!record.given_back(), "rules in force are not lifted");
                }
            }
            assert_eq!(news, [News::Holds]);
        }
    }

    /// The page gives up, and its lift waits until the start has the rules in force.
    #[test]
    fn rules_that_came_into_force_meanwhile_stay_and_are_followed() {
        let mut record = in_force();
        assert!(!record.given_back());
        assert!(record.live.is_some());
        assert!(!record.wants_another_try());
        assert_eq!(record.found(Found::Fine), Some(News::Holds));
    }

    #[test]
    fn a_failed_start_is_lifted_and_tried_again() {
        let mut record: Record<()> = Record::default();
        assert!(!record.wants_another_try(), "the start still runs");
        assert!(record.given_back());
        assert!(record.wants_another_try());
        assert!(record.given_back());
        assert!(record.wants_another_try());
        record.live = Some(());
        assert_eq!(record.found(gone()), None, "already recorded");
        assert_eq!(record.found(Found::Fine), Some(News::Holds));
        assert_eq!(record.found(Found::Fine), None);
    }

    #[test]
    fn only_a_clear_answer_of_the_helper_counts() {
        let answer = |text: &str| Found::from_answer(Err(text.into()));
        assert_eq!(Found::from_answer(Ok(())), Found::Fine);
        assert_eq!(answer("not_enforced: off"), Found::Gone("off".into()));
        assert_eq!(answer("bypassed: x"), Found::Bypassed("x".into()));
        assert_eq!(answer("unconfirmed: x"), Found::Odd("x".into()));
        assert_eq!(answer("helper_busy"), Found::Unknown);
        assert_eq!(answer("connect to helper: refused"), Found::Unknown);
        assert_eq!(
            answer("invalid request: unknown variant `check`"),
            Found::Fine
        );
    }
}
