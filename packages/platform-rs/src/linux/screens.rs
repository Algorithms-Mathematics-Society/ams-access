//! Screens that come and go during an exam: how many there are, and which change
//! staff are told about, once for each time a screen is plugged in.

use super::window_list::{Area, Desktop};
use crate::surroundings::{screen_record, shown_again, ScreenCount, ScreenRecord};
use core_rs::exam::Screens;
use std::path::Path;

/// What an X11 desktop shows, also through XWayland.
pub fn on_x11(desktop: &Desktop) -> Result<Screens, String> {
    let (connected, shown) = desktop.screens()?;
    Ok(judge_x11(connected, &shown))
}

fn judge_x11(connected: u32, shown: &[Area]) -> Screens {
    // A copy starts at the same corner, though a smaller screen may show less of it.
    let corners: Vec<_> = shown.iter().map(|area| (area.x, area.y)).collect();
    let copies = shown_again(&corners);
    Screens {
        connected: connected.max(shown.len() as u32),
        active: shown.len() as u32 - copies,
        mirrored: copies > 0,
        wireless: false,
    }
}

/// What the kernel says, for a Wayland desktop. It does not know about copies: they
/// count as screens of their own, which is just as much one too many.
pub fn on_any_desktop() -> Screens {
    in_folder(Path::new("/sys/class/drm"))
}

fn in_folder(folder: &Path) -> Screens {
    let mut screens = Screens {
        connected: 0,
        active: 0,
        mirrored: false,
        wireless: false,
    };
    for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
        let is = |file: &str, word: &str| {
            std::fs::read_to_string(entry.path().join(file)).is_ok_and(|it| it.trim() == word)
        };
        if is("status", "connected") {
            screens.connected += 1;
            screens.active += u32::from(is("enabled", "enabled"));
        }
    }
    screens
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Change {
    pub before: ScreenCount,
    pub now: ScreenCount,
    /// A screen or a copy came, none went.
    pub more: bool,
}

const ONE: ScreenCount = ScreenCount {
    connected: 1,
    active: 1,
    mirrored: false,
};
/// The page counts the screens every ten seconds and records a second one itself.
const PAGE_LOOKS_WITHIN_MS: u64 = 12_000;
/// The same again within this time is a loose cable, not another screen.
const SAME_AGAIN_MS: u64 = 60_000;

/// Follows the screens of one exam. It begins with one screen, so that a copy that
/// was there before is told too.
pub struct ScreenWatch {
    now: ScreenCount,
    /// Seen once. It counts when the next look sees it too.
    new: Option<ScreenCount>,
    /// For the page to tell first.
    left_to_the_page: Option<(Change, u64)>,
    told: Vec<(Change, u64)>,
}

impl Default for ScreenWatch {
    fn default() -> Self {
        Self {
            now: ONE,
            new: None,
            left_to_the_page: None,
            told: Vec::new(),
        }
    }
}

impl ScreenWatch {
    /// `page_count`: how many screens the page counted the last time.
    pub fn look(&mut self, screens: Screens, page_count: usize, now_ms: u64) -> Option<Change> {
        if let Some((change, since)) = self.left_to_the_page {
            if page_count > 1 {
                self.left_to_the_page = None;
            } else if now_ms - since >= PAGE_LOOKS_WITHIN_MS {
                self.left_to_the_page = None;
                return self.tell(change, now_ms);
            }
        }
        // While the screens sleep none is on, and a failed look finds none.
        if screens.connected == 0 || screens.active == 0 {
            return None;
        }
        // A connected screen that shows nothing, such as the one of a closed laptop,
        // is no second one.
        let seen = match screens.judge().has_extra {
            true => ScreenCount {
                connected: screens.connected,
                active: screens.active,
                mirrored: screens.mirrored,
            },
            false => ONE,
        };
        if seen == self.now {
            self.new = None;
            return None;
        }
        if self.new.replace(seen) != Some(seen) {
            return None;
        }
        self.new = None;
        let before = std::mem::replace(&mut self.now, seen);
        let change = |more| Change {
            before,
            now: seen,
            more,
        };
        match screen_record(before, seen) {
            ScreenRecord::Now { more } => self.tell(change(more), now_ms),
            ScreenRecord::UnlessThePageDoes => {
                self.left_to_the_page = Some((change(true), now_ms));
                None
            }
        }
    }

    fn tell(&mut self, change: Change, now_ms: u64) -> Option<Change> {
        self.told.retain(|(_, at)| now_ms - at < SAME_AGAIN_MS);
        if self.told.iter().any(|(told, _)| *told == change) {
            return None;
        }
        self.told.push((change, now_ms));
        Some(change)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area(x: i32, width: i32) -> Area {
        Area {
            x,
            y: 0,
            width,
            height: 1080,
        }
    }

    const fn screens(connected: u32, active: u32, mirrored: bool) -> Screens {
        Screens {
            connected,
            active,
            mirrored,
            wireless: false,
        }
    }

    const SINGLE: Screens = screens(1, 1, false);
    const TWO: Screens = screens(2, 2, false);
    const COPY: Screens = screens(2, 1, true);

    /// Looks every five seconds, and tells what was recorded.
    fn exam(watch: &mut ScreenWatch, from: u64, looks: &[(Screens, usize)]) -> Vec<Change> {
        let at = |(place, (screens, page)): (usize, &(Screens, usize))| {
            watch.look(*screens, *page, from + place as u64 * 5_000)
        };
        looks.iter().enumerate().filter_map(at).collect()
    }

    #[test]
    fn a_copy_is_told_apart_from_a_second_screen() {
        assert_eq!(judge_x11(1, &[area(0, 1920)]), SINGLE);
        assert_eq!(judge_x11(2, &[area(0, 1920), area(1920, 2560)]), TWO);
        assert_eq!(judge_x11(2, &[area(0, 1920), area(0, 1280)]), COPY);
        // A closed laptop: its own screen is connected and off.
        assert!(!judge_x11(2, &[area(0, 2560)]).judge().has_extra);
    }

    #[test]
    fn a_second_screen_is_one_record_and_the_page_makes_it() {
        let mut watch = ScreenWatch::default();
        assert!(exam(&mut watch, 0, &[(SINGLE, 1); 5]).is_empty());
        assert!(exam(
            &mut watch,
            30_000,
            &[(TWO, 1), (TWO, 1), (TWO, 2), (TWO, 2)]
        )
        .is_empty());
        // Without the page it is told here, once.
        let mut watch = ScreenWatch::default();
        let told = exam(&mut watch, 0, &[(TWO, 1); 20]);
        assert_eq!(told.len(), 1);
        assert!(told[0].more);
        // It is gone again.
        let told = exam(&mut watch, 200_000, &[(SINGLE, 1); 5]);
        assert_eq!(told.len(), 1);
        assert!(!told[0].more);
    }

    #[test]
    fn a_copy_that_was_there_from_the_start_is_told_once() {
        let told = exam(&mut ScreenWatch::default(), 0, &[(COPY, 1); 20]);
        assert_eq!(told.len(), 1);
        assert!(told[0].more && told[0].now.mirrored);
    }

    #[test]
    fn a_loose_cable_and_a_moment_in_between_are_not_many_records() {
        let mut looks = Vec::new();
        for _ in 0..4 {
            looks.extend([(COPY, 1), (COPY, 1), (SINGLE, 1), (SINGLE, 1)]);
        }
        // One for the copy that came and one for the copy that went, in 80 seconds
        // at most twice.
        let told = exam(&mut ScreenWatch::default(), 0, &looks);
        assert!((2..=4).contains(&told.len()), "{told:?}");
        // Seen once only.
        let passing = [(SINGLE, 1), (COPY, 1), (SINGLE, 1), (COPY, 1), (SINGLE, 1)];
        assert!(exam(&mut ScreenWatch::default(), 0, &passing).is_empty());
    }

    #[test]
    fn sleeping_screens_and_failed_looks_change_nothing() {
        let mut watch = ScreenWatch::default();
        let looks = [(screens(0, 0, false), 0), (screens(2, 0, false), 0)];
        for _ in 0..5 {
            assert!(exam(&mut watch, 0, &looks).is_empty());
        }
        let closed_laptop = screens(2, 1, false);
        assert!(exam(&mut watch, 60_000, &[(closed_laptop, 1); 5]).is_empty());
    }

    #[test]
    fn the_kernel_tells_which_screens_are_connected_and_on() {
        let folder = std::env::temp_dir().join(format!("ams-screens-{}", std::process::id()));
        for (name, status, enabled) in [
            ("card1-eDP-1", "connected", "enabled"),
            ("card1-HDMI-A-1", "connected", "disabled"),
            ("card1-DP-1", "disconnected", "disabled"),
        ] {
            let screen = folder.join(name);
            std::fs::create_dir_all(&screen).expect("a folder");
            std::fs::write(screen.join("status"), format!("{status}\n")).expect("a file");
            std::fs::write(screen.join("enabled"), format!("{enabled}\n")).expect("a file");
        }
        let seen = in_folder(&folder);
        std::fs::remove_dir_all(&folder).expect("clean up");
        assert_eq!((seen.connected, seen.active), (2, 1));
        assert_eq!(in_folder(&folder).connected, 0);
    }
}
