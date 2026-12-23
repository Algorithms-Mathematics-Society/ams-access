//! What changes around an exam on Windows that is not a matter of windows and
//! focus: the computer slept, a display came or went, or someone took over the
//! session from another computer. Decided here without Windows, so that every
//! host can test it. Nothing here stops anyone; it is for the record.

/// What Windows says at one moment.
#[derive(Clone, Copy, Debug)]
pub struct Moment {
    /// Since the computer started, the time asleep included.
    pub up_ms: u64,
    /// The same without the time asleep.
    pub awake_ms: u64,
    /// Displays that belong to the desktop, or 0 when Windows does not say.
    pub displays: u32,
    /// Screens that show the same picture as one of these.
    pub mirrored: u32,
    /// Whether the session is shown on another computer.
    pub remote: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Change {
    /// The computer slept, or stood still so long that nothing ran on it.
    Slept {
        secs: u64,
    },
    Displays {
        before: u32,
        now: u32,
    },
    /// Another number of screens repeats the picture of the exam. Also when
    /// there are some at the start.
    Mirrored {
        before: u32,
        now: u32,
    },
    RemoteStarted,
    RemoteEnded,
}

/// How many screens repeat a picture that is in the list already.
pub fn shown_again<T: PartialEq>(pictures: &[T]) -> u32 {
    let again = |&(place, picture): &(usize, &T)| pictures[..place].contains(picture);
    pictures.iter().enumerate().filter(again).count() as u32
}

/// Both clocks move in steps, so a small difference is no sleep.
const ASLEEP_MS: u64 = 2_000;
/// Modern Standby does not count as sleep for either clock, but no program runs
/// meanwhile. A slow computer never lets a short pause get this long.
const STOOD_STILL_MS: u64 = 30_000;
/// While a display is plugged in, Windows reports every state in between.
const SAME_COUNT: u32 = 3;

pub struct Surroundings {
    asleep_ms: u64,
    displays: Settling,
    mirrored: Settling,
    remote: bool,
}

impl Surroundings {
    pub fn new(now: Moment) -> Self {
        Self {
            asleep_ms: asleep(now),
            displays: Settling::from(now.displays),
            mirrored: Settling::from(0),
            remote: now.remote,
        }
    }

    /// `paused_ms` is how long the pause before this look really took.
    pub fn look(&mut self, now: Moment, paused_ms: u64) -> Vec<Change> {
        let mut changes = Vec::new();
        let slept = asleep(now).saturating_sub(self.asleep_ms);
        self.asleep_ms = asleep(now);
        let gone = if slept >= ASLEEP_MS { slept } else { 0 };
        let gone = gone.max(if paused_ms >= STOOD_STILL_MS {
            paused_ms
        } else {
            0
        });
        if gone > 0 {
            changes.push(Change::Slept { secs: gone / 1000 });
        }
        // 0 is no count of displays, and an unknown one at the start is nothing
        // to compare with.
        if now.displays != 0 {
            match self.displays.settle(now.displays) {
                None | Some(0) => {}
                Some(before) => changes.push(Change::Displays {
                    before,
                    now: now.displays,
                }),
            }
        }
        if let Some(before) = self.mirrored.settle(now.mirrored) {
            changes.push(Change::Mirrored {
                before,
                now: now.mirrored,
            });
        }
        if std::mem::replace(&mut self.remote, now.remote) != now.remote {
            changes.push(if now.remote {
                Change::RemoteStarted
            } else {
                Change::RemoteEnded
            });
        }
        changes
    }
}

/// A count that only changes once another one was seen several times in a row.
struct Settling {
    count: u32,
    other: (u32, u32),
}

impl Settling {
    fn from(count: u32) -> Self {
        Self {
            count,
            other: (count, 0),
        }
    }

    /// The count from before, once `seen` has settled.
    fn settle(&mut self, seen: u32) -> Option<u32> {
        if seen == self.count {
            self.other = (seen, 0);
            return None;
        }
        self.other = match self.other {
            (same, times) if same == seen => (same, times + 1),
            _ => (seen, 1),
        };
        (self.other.1 >= SAME_COUNT).then(|| std::mem::replace(&mut self.count, seen))
    }
}

fn asleep(now: Moment) -> u64 {
    now.up_ms.saturating_sub(now.awake_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TICK: u64 = 750;

    /// An exam computer that is looked at every 750 ms.
    struct Computer {
        now: Moment,
        watch: Surroundings,
    }

    impl Computer {
        fn new() -> Self {
            let now = Moment {
                up_ms: 900_000,
                awake_ms: 600_000,
                displays: 1,
                mirrored: 0,
                remote: false,
            };
            Self {
                now,
                watch: Surroundings::new(now),
            }
        }

        fn pause(&mut self, ms: u64) -> Vec<Change> {
            self.now.up_ms += ms;
            self.now.awake_ms += ms;
            self.watch.look(self.now, ms)
        }
    }

    #[test]
    fn a_quiet_exam_reports_nothing_and_sleep_before_it_does_not_count() {
        let mut computer = Computer::new();
        for _ in 0..1000 {
            assert_eq!(computer.pause(TICK), []);
        }
    }

    #[test]
    fn sleep_is_reported_once_with_its_length() {
        let mut computer = Computer::new();
        computer.now.up_ms += 95_000;
        assert_eq!(computer.pause(TICK), [Change::Slept { secs: 95 }]);
        assert_eq!(computer.pause(TICK), []);
    }

    #[test]
    fn standby_counts_as_sleep_and_a_slow_computer_does_not() {
        let mut computer = Computer::new();
        assert_eq!(computer.pause(12_000), []);
        assert_eq!(computer.pause(300_000), [Change::Slept { secs: 300 }]);
        // Asleep in the middle of a pause: one report, not two.
        computer.now.up_ms += 60_000;
        assert_eq!(
            computer.watch.look(computer.now, 60_750),
            [Change::Slept { secs: 60 }]
        );
    }

    /// The two clocks are read one after the other and move in steps.
    #[test]
    fn clocks_that_differ_a_little_or_run_apart_slowly_are_no_sleep() {
        let mut computer = Computer::new();
        for _ in 0..10_000 {
            computer.now.up_ms += 16;
            assert_eq!(computer.pause(TICK), []);
        }
        computer.now.awake_ms += 5_000;
        assert_eq!(computer.pause(TICK), []);
    }

    #[test]
    fn a_display_is_reported_when_it_stays() {
        let mut computer = Computer::new();
        let mut look = |displays| {
            computer.now.displays = displays;
            computer.pause(TICK)
        };
        // Plugging in: gone, two, one, and then two for good.
        for displays in [0, 2, 1, 2, 2] {
            assert_eq!(look(displays), []);
        }
        assert_eq!(look(2), [Change::Displays { before: 1, now: 2 }]);
        assert_eq!(look(2), []);
        for displays in [1, 1] {
            assert_eq!(look(displays), []);
        }
        assert_eq!(look(1), [Change::Displays { before: 2, now: 1 }]);
    }

    #[test]
    fn a_mirrored_screen_is_reported_also_when_it_was_there_before() {
        let mut computer = Computer::new();
        computer.now.mirrored = 1;
        computer.watch = Surroundings::new(computer.now);
        assert_eq!(computer.pause(TICK), []);
        assert_eq!(computer.pause(TICK), []);
        assert_eq!(
            computer.pause(TICK),
            [Change::Mirrored { before: 0, now: 1 }]
        );
        assert_eq!(computer.pause(TICK), []);
        computer.now.mirrored = 0;
        assert_eq!(computer.pause(TICK), []);
        assert_eq!(computer.pause(TICK), []);
        assert_eq!(
            computer.pause(TICK),
            [Change::Mirrored { before: 1, now: 0 }]
        );
    }

    #[test]
    fn only_a_repeated_picture_is_mirrored() {
        assert_eq!(shown_again::<u32>(&[]), 0);
        assert_eq!(shown_again(&[1, 2, 3]), 0);
        assert_eq!(shown_again(&[1, 2, 1, 1]), 2);
    }

    #[test]
    fn an_unknown_count_at_the_start_is_not_a_change() {
        let mut computer = Computer::new();
        computer.now.displays = 0;
        computer.watch = Surroundings::new(computer.now);
        computer.now.displays = 2;
        for _ in 0..10 {
            assert_eq!(computer.pause(TICK), []);
        }
    }

    #[test]
    fn a_session_taken_over_and_given_back_is_reported_each_time() {
        let mut computer = Computer::new();
        computer.now.remote = true;
        assert_eq!(computer.pause(TICK), [Change::RemoteStarted]);
        assert_eq!(computer.pause(TICK), []);
        computer.now.remote = false;
        assert_eq!(computer.pause(TICK), [Change::RemoteEnded]);
    }
}
