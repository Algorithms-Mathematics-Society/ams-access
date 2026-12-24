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
    /// Whether Windows is sure that those are there: a dock or a driver may claim
    /// a screen that nobody has.
    pub mirrored_for_certain: bool,
    /// When the exam page last counted more than one display, on the clock of
    /// `up_ms`. It records a second display itself.
    pub page_saw_extra_ms: Option<u64>,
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
        certain: bool,
    },
    RemoteStarted,
    RemoteEnded,
}

/// How many screens repeat a picture that is in the list already.
pub fn shown_again<T: PartialEq>(pictures: &[T]) -> u32 {
    let again = |&(place, picture): &(usize, &T)| pictures[..place].contains(picture);
    pictures.iter().enumerate().filter(again).count() as u32
}

/// Connected screens, as far as a record is concerned.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ScreenCount {
    pub connected: u32,
    /// Those with a picture of their own. The exam page counts these.
    pub active: u32,
    pub mirrored: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScreenRecord {
    /// The page records a second screen when it looks the next time. Record it here
    /// only if the page did not look before the screen was gone again.
    UnlessThePageDoes,
    /// Nobody else notices it. `more`: a screen or a copy came, none went.
    Now { more: bool },
}

/// Who records a change of the screens, so that one plug-in is one record.
pub fn screen_record(before: ScreenCount, now: ScreenCount) -> ScreenRecord {
    if before.active <= 1 && now.active > 1 {
        return ScreenRecord::UnlessThePageDoes;
    }
    ScreenRecord::Now {
        more: now.connected > before.connected
            || now.active > before.active
            || (now.mirrored && !before.mirrored),
    }
}

/// Both clocks move in steps, so a small difference is no sleep.
const ASLEEP_MS: u64 = 2_000;
/// Modern Standby does not count as sleep for either clock, but no program runs
/// meanwhile. A slow computer never lets a short pause get this long.
const STOOD_STILL_MS: u64 = 30_000;
/// While a display is plugged in, Windows reports every state in between. One look
/// every 750 ms, so this is about five seconds.
const SAME_COUNT: u32 = 7;
/// How long before a count has settled the page can have seen it already.
const SETTLES_IN_MS: u64 = 10_000;

pub struct Surroundings {
    asleep_ms: u64,
    displays: Settling,
    told_displays: Told,
    mirrored: Settling,
    told_mirrored: Told,
    remote: bool,
}

impl Surroundings {
    pub fn new(now: Moment) -> Self {
        Self {
            asleep_ms: asleep(now),
            displays: Settling::from(now.displays),
            told_displays: Told::from(now.displays),
            mirrored: Settling::from(0),
            told_mirrored: Told::from(0),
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
        if now.displays != 0 && self.displays.settle(now.displays) == Some(0) {
            self.told_displays = Told::from(now.displays);
        }
        let page = Page::Records {
            saw_extra: now.page_saw_extra_ms,
        };
        let told = self
            .told_displays
            .follow(self.displays.count, now.up_ms, page);
        changes.extend(
            told.into_iter()
                .map(|(before, now)| Change::Displays { before, now }),
        );
        self.mirrored.settle(now.mirrored);
        let told = self
            .told_mirrored
            .follow(self.mirrored.count, now.up_ms, Page::CannotSee);
        changes.extend(told.into_iter().map(|(before, count)| Change::Mirrored {
            before,
            now: count,
            certain: now.mirrored_for_certain,
        }));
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

/// Who else records a change.
#[derive(Clone, Copy)]
enum Page {
    CannotSee,
    /// It counts the displays every ten seconds and records when there is a second
    /// one, with a message to the candidate.
    Records {
        saw_extra: Option<u64>,
    },
}

const PAGE_LOOKS_WITHIN_MS: u64 = 12_000;
/// A plug that comes loose again and again is one episode.
const SAME_EPISODE_MS: u64 = 60_000;

/// Which changes of a count were recorded, so that one plug-in is one record.
struct Told {
    told: u32,
    now: u32,
    since_ms: u64,
    quiet_until_ms: u64,
}

impl Told {
    fn from(count: u32) -> Self {
        Self {
            told: count,
            now: count,
            since_ms: 0,
            quiet_until_ms: 0,
        }
    }

    /// `count` has settled. Returns what to record: before and after.
    fn follow(&mut self, count: u32, now_ms: u64, page: Page) -> Vec<(u32, u32)> {
        let mut records = Vec::new();
        if count != self.now {
            // The last chance for what is over now.
            records.extend(self.record(now_ms, page, true));
            self.now = count;
            self.since_ms = now_ms;
        }
        records.extend(self.record(now_ms, page, false));
        records
    }

    fn record(&mut self, now_ms: u64, page: Page, is_over: bool) -> Option<(u32, u32)> {
        let (before, now) = (self.told, self.now);
        if before == now {
            return None;
        }
        if let (Page::Records { saw_extra }, true) = (page, before <= 1 && now > 1) {
            if saw_extra.is_some_and(|at| at + SETTLES_IN_MS >= self.since_ms) {
                self.told = now;
                return None;
            }
            if !is_over && now_ms < self.since_ms + PAGE_LOOKS_WITHIN_MS {
                return None;
            }
        }
        if now_ms < self.quiet_until_ms {
            return None;
        }
        if now < before {
            self.quiet_until_ms = now_ms + SAME_EPISODE_MS;
        }
        self.told = now;
        Some((before, now))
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
                mirrored_for_certain: true,
                page_saw_extra_ms: None,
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
    fn a_second_screen_is_recorded_by_the_page_and_everything_else_here() {
        let screens = |connected, active, mirrored| ScreenCount {
            connected,
            active,
            mirrored,
        };
        let one = screens(1, 1, false);
        let two = screens(2, 2, false);
        let copy = screens(2, 1, true);
        for (before, now, record) in [
            (one, two, ScreenRecord::UnlessThePageDoes),
            (copy, two, ScreenRecord::UnlessThePageDoes),
            // The page counts one screen, or has said it already.
            (one, copy, ScreenRecord::Now { more: true }),
            (two, screens(3, 3, false), ScreenRecord::Now { more: true }),
            (two, copy, ScreenRecord::Now { more: true }),
            (two, one, ScreenRecord::Now { more: false }),
            (copy, one, ScreenRecord::Now { more: false }),
        ] {
            assert_eq!(screen_record(before, now), record, "{before:?} {now:?}");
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

    impl Computer {
        /// Everything recorded while the count stays like this.
        fn with_displays(&mut self, displays: u32, secs: u64) -> Vec<Change> {
            self.now.displays = displays;
            (0..secs * 1_000 / TICK)
                .flat_map(|_| self.pause(TICK))
                .collect()
        }
    }

    const PLUGGED: Change = Change::Displays { before: 1, now: 2 };
    const UNPLUGGED: Change = Change::Displays { before: 2, now: 1 };

    #[test]
    fn a_display_is_reported_when_it_stays() {
        let mut computer = Computer::new();
        // Plugging in: gone, two, one, and then two for good.
        for displays in [0, 2, 1] {
            assert_eq!(computer.with_displays(displays, 2), []);
        }
        // The page has time to record it, and did not.
        assert_eq!(computer.with_displays(2, 14), []);
        assert_eq!(computer.with_displays(2, 14), [PLUGGED]);
        assert_eq!(computer.with_displays(2, 300), []);
        assert_eq!(computer.with_displays(1, 4), []);
        assert_eq!(computer.with_displays(1, 4), [UNPLUGGED]);
    }

    #[test]
    fn a_display_the_page_has_recorded_is_not_recorded_twice() {
        for before_it_settled in [true, false] {
            let mut computer = Computer::new();
            if before_it_settled {
                computer.now.page_saw_extra_ms = Some(computer.now.up_ms + 1_000);
            }
            assert_eq!(computer.with_displays(2, 9), []);
            if !before_it_settled {
                computer.now.page_saw_extra_ms = Some(computer.now.up_ms);
            }
            assert_eq!(computer.with_displays(2, 60), []);
            // That it is gone only this side notices. The page has long looked again.
            assert_eq!(computer.with_displays(1, 9), [UNPLUGGED]);
            // The next one is another record, when the page does not see it.
            computer.with_displays(1, 120);
            assert_eq!(computer.with_displays(2, 30), [PLUGGED]);
        }
    }

    #[test]
    fn a_display_that_is_gone_before_the_page_looks_is_recorded_all_the_same() {
        let mut computer = Computer::new();
        assert_eq!(computer.with_displays(2, 9), []);
        assert_eq!(computer.with_displays(1, 9), [PLUGGED, UNPLUGGED]);
    }

    #[test]
    fn a_loose_plug_is_one_episode() {
        let mut computer = Computer::new();
        let mut records = Vec::new();
        for _ in 0..4 {
            records.extend(computer.with_displays(2, 7));
            records.extend(computer.with_displays(1, 7));
        }
        assert_eq!(records, [PLUGGED, UNPLUGGED]);
        // In the end it stays, and that is recorded.
        assert_eq!(computer.with_displays(2, 90), [PLUGGED]);
    }

    #[test]
    fn a_mirrored_screen_is_reported_also_when_it_was_there_before() {
        let mut computer = Computer::new();
        computer.now.mirrored = 1;
        computer.now.mirrored_for_certain = false;
        computer.watch = Surroundings::new(computer.now);
        assert_eq!(computer.with_displays(1, 4), []);
        let told = |before, now| Change::Mirrored {
            before,
            now,
            certain: false,
        };
        assert_eq!(computer.with_displays(1, 4), [told(0, 1)]);
        computer.now.mirrored = 0;
        assert_eq!(computer.with_displays(1, 4), []);
        assert_eq!(computer.with_displays(1, 4), [told(1, 0)]);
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
