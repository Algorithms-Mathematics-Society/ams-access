//! Whether Windows really calls the keyboard hook. Windows can accept a hook
//! and never call it, or drop it later, and says neither. But it also keeps
//! which keys are held down, and it calls every hook before it notes a key
//! there. So a key that goes down in the exam window without any call shows
//! that the hook is not called.
//!
//! No key pressed proves nothing and is not reported. Keys of an on-screen
//! keyboard and of other programs come to the hook as well, so they are no
//! exception. Letters that never were keys (some input methods) are not noted
//! as held down, so they are not seen here either.

/// A key can be noted some time after the hook was called for it, because
/// hooks of other programs come in between. Windows gives each at most one
/// second. Also the time a new hook gets before anything is held against it.
pub(super) const QUIET_MS: u64 = 2_000;
/// Keys that must pass the hook before that means anything.
pub(super) const PASSED: u32 = 3;

/// What Windows says at one moment.
#[derive(Clone, Copy, Default)]
pub(super) struct Look {
    /// How often the hook was called so far.
    pub calls: u64,
    /// One bit for each key held down, or `None` while another window has the
    /// focus: Windows treats the hook differently there.
    pub keys: Option<u64>,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Finding {
    Nothing,
    Called,
    /// Keys passed the hook. Windows may have dropped it: install it again.
    Passed,
    /// Keys also passed the new one.
    PassedAgain,
}

#[derive(Default)]
pub(super) struct Witness {
    calls: u64,
    quiet_since: u64,
    keys: Option<u64>,
    passed: u32,
    replaced: bool,
}

impl Witness {
    pub fn new(now_ms: u64) -> Self {
        Self {
            quiet_since: now_ms,
            ..Self::default()
        }
    }

    pub fn look(&mut self, now_ms: u64, look: Look) -> Finding {
        let before = std::mem::replace(&mut self.keys, look.keys);
        let called = look.calls != self.calls;
        if called {
            self.calls = look.calls;
            self.quiet_since = now_ms;
        }
        let (Some(before), Some(keys)) = (before, look.keys) else {
            self.passed = 0;
            return Finding::Nothing;
        };
        if called {
            self.passed = 0;
            self.replaced = false;
            return Finding::Called;
        }
        if now_ms.saturating_sub(self.quiet_since) < QUIET_MS {
            return Finding::Nothing;
        }
        self.passed += (keys & !before).count_ones();
        if self.passed < PASSED {
            return Finding::Nothing;
        }
        self.passed = 0;
        self.quiet_since = now_ms;
        if std::mem::replace(&mut self.replaced, true) {
            Finding::PassedAgain
        } else {
            Finding::Passed
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A person who types, 100 ms for each step.
    struct Desk {
        witness: Witness,
        now: u64,
        calls: u64,
        in_front: bool,
    }

    impl Desk {
        fn new() -> Self {
            Self {
                witness: Witness::new(0),
                now: 0,
                calls: 0,
                in_front: true,
            }
        }

        fn look(&mut self, keys: u64) -> Finding {
            self.now += 100;
            let look = Look {
                calls: self.calls,
                keys: self.in_front.then_some(keys),
            };
            self.witness.look(self.now, look)
        }

        /// Presses keys one after the other and says what was found.
        fn press(&mut self, times: usize, hook_called: bool) -> Vec<Finding> {
            let mut found = Vec::new();
            for turn in 0..times {
                for keys in [1 << (turn % 7), 0] {
                    self.calls += u64::from(hook_called);
                    found.push(self.look(keys));
                }
            }
            found.retain(|finding| *finding != Finding::Nothing);
            found
        }

        fn wait(&mut self, ms: u64) {
            for _ in 0..ms / 100 {
                assert_eq!(self.look(0), Finding::Nothing);
            }
        }
    }

    #[test]
    fn keys_that_pass_the_hook_are_found_after_a_second_chance() {
        let mut desk = Desk::new();
        desk.wait(QUIET_MS);
        assert_eq!(desk.press(PASSED as usize, false), [Finding::Passed]);
        desk.wait(QUIET_MS);
        assert_eq!(desk.press(PASSED as usize, false), [Finding::PassedAgain]);
        // It works again, and the next loss starts from the beginning.
        assert!(desk.press(2, true).contains(&Finding::Called));
        desk.wait(QUIET_MS);
        assert_eq!(desk.press(PASSED as usize, false), [Finding::Passed]);
    }

    #[test]
    fn a_hook_windows_dropped_once_is_replaced_and_not_reported() {
        let mut desk = Desk::new();
        desk.press(10, true);
        desk.wait(QUIET_MS);
        assert_eq!(desk.press(PASSED as usize, false), [Finding::Passed]);
        let after = desk.press(50, true);
        assert!(after.iter().all(|finding| *finding == Finding::Called));
    }

    #[test]
    fn nobody_types_and_a_key_held_for_long_are_nothing() {
        let mut desk = Desk::new();
        desk.wait(60_000);
        desk.look(0b1);
        for _ in 0..600 {
            assert_eq!(desk.look(0b1), Finding::Nothing);
        }
        // Letting go and pressing one key again now and then is typing.
        assert_eq!(desk.press(1, false), []);
    }

    /// The hook is called first, and the key is noted after hooks of other
    /// programs took their time. On its own that looks like a key without a call.
    #[test]
    fn a_key_noted_late_is_not_held_against_the_hook() {
        let mut desk = Desk::new();
        desk.wait(QUIET_MS);
        for _ in 0..50 {
            desk.calls += 1;
            assert_eq!(desk.look(0), Finding::Called);
            for keys in [0, 0, 0, 0b1, 0, 0b10, 0] {
                assert_eq!(desk.look(keys), Finding::Nothing);
            }
        }
    }

    #[test]
    fn typing_in_another_window_says_nothing() {
        let mut desk = Desk::new();
        desk.wait(QUIET_MS);
        desk.in_front = false;
        assert_eq!(desk.press(20, false), []);
        // Calls there do not prove that the exam window is covered.
        assert_eq!(desk.press(20, true), []);
        desk.in_front = true;
        // Two keys before and two after another window are not three in a row.
        desk.wait(QUIET_MS);
        assert_eq!(desk.press(2, false), []);
        desk.in_front = false;
        desk.look(0);
        desk.in_front = true;
        assert_eq!(desk.press(2, false), []);
    }
}
