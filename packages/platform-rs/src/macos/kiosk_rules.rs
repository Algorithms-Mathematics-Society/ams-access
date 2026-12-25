//! Pure decisions behind the exam window, free of AppKit so they are tested
//! on every host.

// NSApplicationPresentationOptions
pub(super) const AUTO_HIDE_DOCK: usize = 1 << 0;
pub(super) const HIDE_DOCK: usize = 1 << 1;
pub(super) const AUTO_HIDE_MENU_BAR: usize = 1 << 2;
pub(super) const HIDE_MENU_BAR: usize = 1 << 3;
pub(super) const FULL_SCREEN: usize = 1 << 10;
// Any of these means something still hides the Dock or the menu bar.
const HIDES_DOCK_OR_MENU_BAR: usize =
    AUTO_HIDE_DOCK | HIDE_DOCK | AUTO_HIDE_MENU_BAR | HIDE_MENU_BAR;

/// What the exam wants, as the app may set it while `current` is set. An app in native
/// full screen must keep that bit, and AppKit only accepts the Dock and the menu bar that
/// hide themselves alongside it.
pub(super) fn fitting(wanted: usize, current: usize) -> usize {
    if current & FULL_SCREEN == 0 {
        return wanted & !FULL_SCREEN;
    }
    (wanted & !(HIDE_DOCK | HIDE_MENU_BAR)) | AUTO_HIDE_DOCK | AUTO_HIDE_MENU_BAR | FULL_SCREEN
}

/// Whether a change of the desktop is told. There and back is one entry: the exam goes
/// home by itself, and that is nothing the candidate did.
pub(super) fn change_is_told(was_out_of_sight: &mut bool, is_out_of_sight: bool) -> bool {
    let is_the_way_back = std::mem::replace(was_out_of_sight, is_out_of_sight) && !is_out_of_sight;
    !is_the_way_back
}

/// The presentation options to leave behind when the lockdown ends.
///
/// `saved` was read inside simple fullscreen, where tao itself hides the Dock
/// and menu bar. If simple fullscreen has ended before the lockdown did, tao
/// has already put the ordinary options back; writing `saved` over them hid
/// the Dock and menu bar again with nothing left to bring them back.
pub(super) fn options_after_kiosk(
    saved: Option<usize>,
    current: Option<usize>,
    kiosk_only: usize,
) -> Option<usize> {
    let already_left = current.is_some_and(|options| options & HIDES_DOCK_OR_MENU_BAR == 0);
    let options = if already_left {
        current
    } else {
        saved.or(current)
    };
    options.map(|options| options & !kiosk_only)
}

/// What this app `wanted` for as long as it is in front, if a part of it is missing from
/// what is `in_force` on this Mac.
pub(super) fn options_not_in_force((wanted, in_force): (usize, usize)) -> Option<usize> {
    (wanted & !in_force != 0).then_some(wanted)
}

/// A window or screen frame in AppKit's global coordinates.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Frame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Frame {
    fn matches(&self, other: &Self) -> bool {
        let close = |a: f64, b: f64| (a - b).abs() <= 1.0;
        close(self.x, other.x)
            && close(self.y, other.y)
            && close(self.width, other.width)
            && close(self.height, other.height)
    }
}

/// Where the window has to go after the displays changed, or `None` when it
/// is fine where it is.
///
/// AppKit does not move or resize a window that is not movable when a display
/// is unplugged, mirrored or changes resolution (NSWindow.h, `movable`), and
/// tao makes the window non-movable in simple fullscreen. So a `covering`
/// window has to be laid over a screen again here: the one it is still on, or
/// the primary one. An ordinary window is only touched when it is on no
/// screen at all, which is where leaving simple fullscreen puts it if the
/// frame saved on the way in was on a display that is gone.
pub(super) fn frame_after_display_change(
    covering: bool,
    window: Frame,
    screen: Option<Frame>,
    primary: Frame,
    primary_visible: Frame,
) -> Option<Frame> {
    if covering {
        let target = screen.unwrap_or(primary);
        return (!window.matches(&target)).then_some(target);
    }
    if screen.is_some() {
        return None;
    }
    let width = window.width.min(primary_visible.width);
    let height = window.height.min(primary_visible.height);
    Some(Frame {
        x: primary_visible.x + (primary_visible.width - width) / 2.0,
        y: primary_visible.y + (primary_visible.height - height) / 2.0,
        width,
        height,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const KIOSK_ONLY: usize = (1 << 4) | (1 << 5) | (1 << 6) | (1 << 7) | (1 << 8);
    // What tao sets in simple fullscreen: auto-hide Dock and menu bar.
    const SIMPLE_FULLSCREEN: usize = (1 << 0) | (1 << 2);
    const KIOSK: usize = (1 << 1) | (1 << 3) | (1 << 4) | (1 << 5) | (1 << 6) | (1 << 8);

    #[test]
    fn dock_and_menu_bar_stay_visible_when_fullscreen_ended_first() {
        // The contest page leaves simple fullscreen, then releases the
        // lockdown: tao has already restored the ordinary options (0).
        assert_eq!(
            options_after_kiosk(Some(SIMPLE_FULLSCREEN), Some(0), KIOSK_ONLY),
            Some(0)
        );
    }

    #[test]
    fn a_window_still_in_fullscreen_gets_its_fullscreen_options_back() {
        // A refused entry returns to the covered setup screen it came from.
        assert_eq!(
            options_after_kiosk(Some(SIMPLE_FULLSCREEN), Some(KIOSK), KIOSK_ONLY),
            Some(SIMPLE_FULLSCREEN)
        );
    }

    #[test]
    fn kiosk_only_options_never_survive() {
        for saved in [None, Some(KIOSK), Some(KIOSK_ONLY)] {
            for current in [None, Some(0), Some(KIOSK), Some(KIOSK_ONLY)] {
                let left = options_after_kiosk(saved, current, KIOSK_ONLY).unwrap_or(0);
                assert_eq!(left & KIOSK_ONLY, 0, "saved={saved:?} current={current:?}");
            }
        }
        assert_eq!(options_after_kiosk(None, None, KIOSK_ONLY), None);
    }

    #[test]
    fn what_the_exam_wants_fits_the_window_also_in_native_full_screen() {
        assert_eq!(fitting(KIOSK, 0), KIOSK);
        assert_eq!(fitting(KIOSK, KIOSK), KIOSK);
        let full = fitting(KIOSK, FULL_SCREEN | SIMPLE_FULLSCREEN);
        assert_eq!(full & (HIDE_DOCK | HIDE_MENU_BAR), 0);
        let hidden = FULL_SCREEN | AUTO_HIDE_DOCK | AUTO_HIDE_MENU_BAR;
        assert_eq!(full & hidden, hidden);
        assert_eq!(full & KIOSK_ONLY, KIOSK & KIOSK_ONLY);
        // Full screen has ended since.
        assert_eq!(fitting(full, 0) & FULL_SCREEN, 0);
    }

    #[test]
    fn a_desktop_there_and_back_is_one_entry() {
        let mut was_out_of_sight = false;
        // To a program in full screen and back, twice. From one such program to the next.
        // Then between two ordinary desktops, where the exam is on both.
        let told: Vec<bool> = [true, false, true, false, true, true, false, false, false]
            .map(|out| change_is_told(&mut was_out_of_sight, out))
            .to_vec();
        assert_eq!(
            told,
            [true, false, true, false, true, true, false, true, true]
        );
    }

    #[test]
    fn a_release_while_the_dock_may_work_gives_full_screen_its_options_back() {
        // The app has set 0 itself, so that says nothing.
        assert_eq!(
            options_after_kiosk(Some(SIMPLE_FULLSCREEN), None, KIOSK_ONLY),
            Some(SIMPLE_FULLSCREEN)
        );
    }

    #[test]
    fn only_missing_options_are_switched_on_again() {
        assert_eq!(options_not_in_force((KIOSK, KIOSK)), None);
        // macOS may add options of its own.
        assert_eq!(options_not_in_force((KIOSK, KIOSK | (1 << 10))), None);
        assert_eq!(options_not_in_force((KIOSK, 0)), Some(KIOSK));
        assert_eq!(
            options_not_in_force((KIOSK, KIOSK & !(1 << 5))),
            Some(KIOSK)
        );
    }

    const BUILT_IN: Frame = Frame {
        x: 0.0,
        y: 0.0,
        width: 1470.0,
        height: 956.0,
    };
    const BUILT_IN_VISIBLE: Frame = Frame {
        x: 0.0,
        y: 70.0,
        width: 1470.0,
        height: 853.0,
    };
    const EXTERNAL: Frame = Frame {
        x: 1470.0,
        y: 0.0,
        width: 2560.0,
        height: 1440.0,
    };

    #[test]
    fn exam_on_an_unplugged_display_moves_to_the_remaining_one() {
        // Setup asks the candidate to disconnect the extra display while the
        // window covers that very display.
        assert_eq!(
            frame_after_display_change(true, EXTERNAL, None, BUILT_IN, BUILT_IN_VISIBLE),
            Some(BUILT_IN)
        );
    }

    #[test]
    fn exam_follows_a_new_resolution_and_is_otherwise_left_alone() {
        let smaller = Frame {
            width: 1280.0,
            height: 832.0,
            ..BUILT_IN
        };
        assert_eq!(
            frame_after_display_change(true, BUILT_IN, Some(smaller), smaller, smaller),
            Some(smaller)
        );
        // A second display plugged in: the exam stays where it is.
        assert_eq!(
            frame_after_display_change(true, BUILT_IN, Some(BUILT_IN), EXTERNAL, EXTERNAL),
            None
        );
    }

    #[test]
    fn ordinary_window_moves_only_when_it_is_on_no_screen() {
        let window = Frame {
            x: 2000.0,
            y: 300.0,
            width: 1280.0,
            height: 800.0,
        };
        assert_eq!(
            frame_after_display_change(false, window, Some(EXTERNAL), BUILT_IN, BUILT_IN_VISIBLE),
            None
        );
        let rescued =
            frame_after_display_change(false, window, None, BUILT_IN, BUILT_IN_VISIBLE).unwrap();
        assert_eq!((rescued.width, rescued.height), (1280.0, 800.0));
        assert_eq!(rescued.x, 95.0);
        // Too big for the remaining screen: it must still fit, title bar too.
        let large =
            frame_after_display_change(false, EXTERNAL, None, BUILT_IN, BUILT_IN_VISIBLE).unwrap();
        assert_eq!(large, BUILT_IN_VISIBLE);
    }
}
