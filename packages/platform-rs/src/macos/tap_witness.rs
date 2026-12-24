//! Whether macOS really sends the keys to the tap. When the app is taken off the
//! Accessibility list, instead of switched off there, macOS can go on saying that
//! the app is trusted and the tap is on, while no key arrives. macOS also counts
//! the keys that go down. So keys that are counted, and never reach the tap, show
//! that it is not called.
//!
//! No key pressed proves nothing. In a password field macOS keeps keys from every
//! tap on purpose; that is not held against it.

/// Keys that must pass the tap before that means anything.
const PASSED: u32 = 3;
/// Looks in a row without a call before that means anything. A key can be
/// counted a moment before the tap gets it, and later on a busy Mac.
const LOOKS: u32 = 4;

#[derive(Clone, Copy, Default)]
pub(super) struct Look {
    /// Keys the tap was called for so far.
    pub called: u32,
    /// Keys macOS counted so far.
    pub counted: u32,
    /// Keys are kept from every tap at this moment.
    pub secure: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum News {
    Nothing,
    /// Keys go past the tap. Said once.
    Passing,
    /// The tap gets keys again.
    Arriving,
}

pub(super) struct Witness {
    last: Look,
    passed: u32,
    looks: u32,
    passing: bool,
}

impl Witness {
    pub fn new(now: Look) -> Self {
        Self {
            last: now,
            passed: 0,
            looks: 0,
            passing: false,
        }
    }

    pub fn look(&mut self, now: Look) -> News {
        let last = std::mem::replace(&mut self.last, now);
        if now.called != last.called {
            self.passed = 0;
            self.looks = 0;
            return if std::mem::take(&mut self.passing) {
                News::Arriving
            } else {
                News::Nothing
            };
        }
        if now.secure || last.secure {
            self.passed = 0;
            self.looks = 0;
            return News::Nothing;
        }
        self.passed = self
            .passed
            .saturating_add(now.counted.wrapping_sub(last.counted));
        self.looks = if self.passed == 0 { 0 } else { self.looks + 1 };
        if self.passing || self.passed < PASSED || self.looks < LOOKS {
            return News::Nothing;
        }
        self.passing = true;
        News::Passing
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Desk(Witness, Look);

    impl Desk {
        fn new() -> Self {
            // The count began long before this app.
            let start = Look {
                counted: u32::MAX - 1,
                ..Look::default()
            };
            Self(Witness::new(start), start)
        }

        fn press(&mut self, keys: u32, called: bool) -> News {
            self.1.counted = self.1.counted.wrapping_add(keys);
            if called {
                self.1.called += keys;
            }
            self.0.look(self.1)
        }
    }

    #[test]
    fn keys_that_go_past_the_tap_are_told_once_and_so_is_their_return() {
        let mut desk = Desk::new();
        assert_eq!(desk.press(5, true), News::Nothing);
        let news: Vec<_> = (0..20).map(|_| desk.press(2, false)).collect();
        assert_eq!(
            news.iter().filter(|news| **news == News::Passing).count(),
            1
        );
        assert_eq!(news[LOOKS as usize - 1], News::Passing);
        assert_eq!(desk.press(1, true), News::Arriving);
        assert_eq!(desk.press(1, true), News::Nothing);
    }

    #[test]
    fn a_tap_that_is_late_and_a_candidate_who_reads_are_nothing() {
        let mut desk = Desk::new();
        for _ in 0..50 {
            // Counted now, brought to the tap a second later.
            for _ in 0..3 {
                assert_eq!(desk.press(4, false), News::Nothing);
            }
            desk.1.called += 12;
            assert_eq!(desk.press(0, false), News::Nothing);
            for _ in 0..100 {
                assert_eq!(desk.press(0, false), News::Nothing);
            }
        }
    }

    #[test]
    fn a_password_field_is_not_held_against_the_tap() {
        let mut desk = Desk::new();
        desk.1.secure = true;
        for _ in 0..20 {
            assert_eq!(desk.press(3, false), News::Nothing);
        }
        desk.1.secure = false;
        for _ in 0..20 {
            assert_eq!(desk.press(0, false), News::Nothing);
        }
    }
}
