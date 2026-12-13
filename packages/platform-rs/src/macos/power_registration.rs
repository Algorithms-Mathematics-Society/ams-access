//! Transactional ownership for the process-wide pair of power observers.
use std::panic::{catch_unwind, AssertUnwindSafe};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Phase {
    Idle,
    Queued,
    Running,
    Installed,
    Failed,
}

pub(super) struct Failure<T> {
    pub reason: &'static str,
    pub retained: Vec<T>,
}

pub(super) struct Registration<T> {
    phase: Phase,
    attempts: u8,
    reported_failure: u8,
    tokens: Vec<T>,
    reason: Option<&'static str>,
}

impl<T> Registration<T> {
    pub const fn new() -> Self {
        Self {
            phase: Phase::Idle,
            attempts: 0,
            reported_failure: 0,
            tokens: Vec::new(),
            reason: None,
        }
    }
    pub fn begin(&mut self) -> Option<u8> {
        if !matches!(self.phase, Phase::Idle | Phase::Failed)
            || self.attempts >= 2
            || !self.tokens.is_empty()
        {
            return None;
        }
        self.attempts += 1;
        self.phase = Phase::Queued;
        self.reason = None;
        Some(self.attempts)
    }
    pub fn start(&mut self, ticket: u8) -> bool {
        if ticket != self.attempts || self.phase != Phase::Queued {
            return false;
        }
        self.phase = Phase::Running;
        true
    }
    pub fn complete(&mut self, ticket: u8, result: Result<Vec<T>, Failure<T>>) {
        // Only the callback that won start may complete. A running timeout
        // never changes its phase or ticket, so ownership cannot be superseded.
        assert_eq!(ticket, self.attempts);
        assert_eq!(self.phase, Phase::Running);
        match result {
            Ok(tokens) => {
                assert_eq!(tokens.len(), 2);
                self.tokens = tokens;
                self.phase = Phase::Installed;
                self.reason = None;
            }
            Err(failure) => {
                self.tokens = failure.retained;
                self.phase = Phase::Failed;
                self.reason = Some(failure.reason);
            }
        }
    }
    pub fn timed_out(&mut self, ticket: u8) {
        if ticket == self.attempts && self.phase == Phase::Queued {
            self.phase = Phase::Failed;
            self.reason = Some("observer dispatch timed out");
        }
    }
    pub fn take_failure_notice(&mut self) -> bool {
        if self.phase != Phase::Failed || self.reported_failure == self.attempts {
            return false;
        }
        self.reported_failure = self.attempts;
        true
    }
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn reason(&self) -> Option<&'static str> {
        self.reason
    }
}

pub(super) fn register_pair<T>(
    mut register: impl FnMut(usize) -> Result<T, &'static str>,
    mut remove: impl FnMut(&T) -> bool,
) -> Result<Vec<T>, Failure<T>> {
    let mut tokens = Vec::with_capacity(2);
    for index in 0..2 {
        let reason = match catch_unwind(AssertUnwindSafe(|| register(index))) {
            Ok(Ok(token)) => {
                tokens.push(token);
                continue;
            }
            Ok(Err(reason)) => reason,
            Err(_) => "observer registration panicked",
        };
        // Keep ownership if removal cannot be confirmed. Retrying registration
        // in that state could install a duplicate callback.
        tokens.retain(|token| !catch_unwind(AssertUnwindSafe(|| remove(token))).unwrap_or(false));
        return Err(Failure {
            reason: if tokens.is_empty() {
                reason
            } else {
                "observer rollback failed"
            },
            retained: tokens,
        });
    }
    Ok(tokens)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn installed_requires_both_acknowledged_tokens() {
        let mut state = Registration::new();
        let ticket = state.begin().unwrap();
        assert_eq!(state.phase(), Phase::Queued);
        assert!(state.start(ticket));
        assert_eq!(state.phase(), Phase::Running);
        assert!(state.begin().is_none());
        state.complete(ticket, Ok(vec![1, 2]));
        assert_eq!(state.phase(), Phase::Installed);
        assert_eq!(state.tokens, vec![1, 2]);
        assert!(state.begin().is_none());
    }

    #[test]
    fn installed_phase_alone_rejects_a_second_install() {
        let mut state = Registration::new();
        let ticket = state.begin().unwrap();
        assert!(state.start(ticket));
        state.complete(ticket, Ok(vec![1, 2]));
        // Isolate the phase invariant from the independent retained-token guard.
        let tokens = std::mem::take(&mut state.tokens);
        assert!(state.begin().is_none());
        assert_eq!(state.phase(), Phase::Installed);
        assert_eq!(state.attempts, 1);
        state.tokens = tokens;
    }

    #[test]
    fn first_or_second_failure_rolls_back_and_can_retry_once() {
        for failing in 0..2 {
            let active = RefCell::new(Vec::new());
            let mut state = Registration::new();
            let ticket = state.begin().unwrap();
            assert!(state.start(ticket));
            let result = register_pair(
                |index| {
                    if index == failing {
                        return Err("nil observer token");
                    }
                    active.borrow_mut().push(index);
                    Ok(index)
                },
                |token| {
                    active.borrow_mut().retain(|value| value != token);
                    true
                },
            );
            state.complete(ticket, result);
            assert_eq!(state.phase(), Phase::Failed);
            assert_eq!(state.reason(), Some("nil observer token"));
            assert!(active.borrow().is_empty());
            let retry = state.begin().unwrap();
            assert!(state.start(retry));
            state.complete(retry, register_pair(Ok, |_| true));
            assert_eq!(state.phase(), Phase::Installed);
            assert!(state.begin().is_none());
        }
    }

    #[test]
    fn exceptions_roll_back_partial_registration() {
        let removed = RefCell::new(Vec::new());
        let result = register_pair(
            |index| {
                if index == 1 {
                    panic!("simulated callback exception");
                }
                Ok(index)
            },
            |token| {
                removed.borrow_mut().push(*token);
                true
            },
        );
        let failure = result.err().unwrap();
        assert_eq!(removed.into_inner(), vec![0]);
        assert!(failure.retained.is_empty());
        assert_eq!(failure.reason, "observer registration panicked");
    }

    #[test]
    fn failed_rollback_retains_token_and_prevents_duplicate_retry() {
        for panic_on_remove in [false, true] {
            let mut state = Registration::new();
            let ticket = state.begin().unwrap();
            assert!(state.start(ticket));
            state.complete(
                ticket,
                register_pair(
                    |index| {
                        if index == 1 {
                            Err("second registration failed")
                        } else {
                            Ok(index)
                        }
                    },
                    |_| {
                        if panic_on_remove {
                            panic!("remove failed");
                        }
                        false
                    },
                ),
            );
            assert_eq!(state.phase(), Phase::Failed);
            assert_eq!(state.tokens, vec![0]);
            assert_eq!(state.reason(), Some("observer rollback failed"));
            assert!(state.begin().is_none());
        }
    }

    #[test]
    fn queued_timeout_cancels_late_callback_without_affecting_retry() {
        let mut state = Registration::new();
        let first = state.begin().unwrap();
        state.timed_out(first);
        assert_eq!(state.phase(), Phase::Failed);
        assert_eq!(state.reason(), Some("observer dispatch timed out"));
        let second = state.begin().unwrap();
        assert!(!state.start(first));
        state.timed_out(first);
        assert_eq!(state.phase(), Phase::Queued);
        assert!(state.start(second));
        state.complete(second, Ok(vec![1, 2]));
        assert!(state.begin().is_none());
    }

    #[test]
    fn running_timeout_does_not_allow_replacement_or_discard_late_success() {
        let mut state = Registration::new();
        let ticket = state.begin().unwrap();
        assert!(state.start(ticket));
        state.timed_out(ticket);
        assert_eq!(state.phase(), Phase::Running);
        assert!(state.begin().is_none());
        assert!(!state.start(ticket));
        state.complete(ticket, Ok(vec![1, 2]));
        state.timed_out(ticket);
        assert_eq!(state.phase(), Phase::Installed);
        assert!(state.begin().is_none());
    }

    #[test]
    fn late_failed_completion_allows_only_the_remaining_retry() {
        let mut state = Registration::<usize>::new();
        let ticket = state.begin().unwrap();
        assert!(state.start(ticket));
        state.timed_out(ticket);
        assert!(state.begin().is_none());
        state.complete(
            ticket,
            Err(Failure {
                reason: "late registration failure",
                retained: vec![],
            }),
        );
        let retry = state.begin().unwrap();
        assert!(!state.start(ticket));
        assert!(state.start(retry));
        state.complete(retry, Ok(vec![1, 2]));
        assert!(state.begin().is_none());
    }

    #[test]
    fn concurrent_install_requests_own_one_ticket() {
        let state = std::sync::Arc::new(std::sync::Mutex::new(Registration::<usize>::new()));
        let callers: Vec<_> = (0..8)
            .map(|_| {
                let state = state.clone();
                std::thread::spawn(move || state.lock().unwrap().begin())
            })
            .collect();
        let tickets: Vec<_> = callers
            .into_iter()
            .filter_map(|caller| caller.join().unwrap())
            .collect();
        assert_eq!(tickets, vec![1]);
        let mut state = state.lock().unwrap();
        assert!(state.start(1));
        state.complete(1, register_pair(Ok, |_| true));
        assert_eq!(state.tokens, vec![0, 1]);
        assert!(state.begin().is_none());
    }

    #[test]
    fn failure_notice_is_claimed_once_per_confirmed_attempt() {
        let mut state = Registration::<usize>::new();
        assert!(!state.take_failure_notice());
        for _ in 0..2 {
            let ticket = state.begin().unwrap();
            assert!(!state.take_failure_notice());
            assert!(state.start(ticket));
            state.timed_out(ticket);
            assert!(!state.take_failure_notice());
            state.complete(
                ticket,
                Err(Failure {
                    reason: "no center",
                    retained: vec![],
                }),
            );
            assert!(state.take_failure_notice());
            assert!(!state.take_failure_notice());
        }
        assert!(state.begin().is_none());
        assert!(!state.take_failure_notice());
    }

    #[test]
    fn retries_are_bounded_even_for_repeated_failures_or_timeouts() {
        for timeout in [false, true] {
            let mut state = Registration::<usize>::new();
            for _ in 0..2 {
                let ticket = state.begin().unwrap();
                if timeout {
                    state.timed_out(ticket);
                } else {
                    assert!(state.start(ticket));
                    state.complete(
                        ticket,
                        Err(Failure {
                            reason: "no center",
                            retained: vec![],
                        }),
                    );
                }
            }
            assert!(state.begin().is_none());
            assert_eq!(state.phase(), Phase::Failed);
        }
    }
}
