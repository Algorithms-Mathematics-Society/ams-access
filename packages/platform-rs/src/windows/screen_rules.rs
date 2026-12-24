//! What the candidate is told about a second screen on Windows. One screen is always
//! enough, wherever it is plugged in: a closed laptop with a monitor, a dock over
//! USB, a virtual computer. What counts is a screen in addition to it.

/// One screen that shows a picture now, as Windows describes it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Shown {
    /// The same for screens that show the same picture.
    pub picture: (i32, u32, u32),
    pub link: Link,
    /// Windows is sure that something is connected there. Not the case for an
    /// output that is switched on by force or was just unplugged.
    pub certain: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Link {
    /// Reached over the air, also when its driver says a cable.
    pub wireless: bool,
    /// The device that draws the picture exists only as a program.
    pub made_by_program: bool,
}

/// How many of the screens show a picture that another one shows as well.
/// `certain`: count only those Windows is sure about.
pub fn copies(screens: &[Shown], certain: bool) -> u32 {
    let pictures: Vec<_> = screens
        .iter()
        .filter(|screen| screen.certain || !certain)
        .map(|screen| screen.picture)
        .collect();
    crate::surroundings::shown_again(&pictures)
}

/// What kind of second screen the candidate is told about.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ScreenHint {
    /// Another screen shows the exam as well.
    SamePicture,
    Wireless,
    MadeByProgram,
}

/// Nothing where Windows is not sure: a dock or a driver may report a screen
/// that nobody has.
pub fn hint(screens: &[Shown]) -> Option<ScreenHint> {
    let certain: Vec<&Shown> = screens.iter().filter(|screen| screen.certain).collect();
    if certain.len() < 2 {
        return None;
    }
    let any = |is: fn(&Link) -> bool| certain.iter().any(|screen| is(&screen.link));
    if any(|link| link.wireless) {
        Some(ScreenHint::Wireless)
    } else if any(|link| link.made_by_program) {
        Some(ScreenHint::MadeByProgram)
    } else {
        (copies(screens, true) > 0).then_some(ScreenHint::SamePicture)
    }
}

/// Whether the device at `path` exists only as a program. A dock over USB is a
/// real one, although Windows calls its screens indirect.
pub fn is_made_by_program(path: &str) -> bool {
    let path = path.to_ascii_uppercase();
    let device = path.trim_start_matches(['\\', '?', '.']);
    device.starts_with("ROOT#") || device.starts_with("SWD#")
}

#[cfg(test)]
mod tests {
    use super::*;

    const CABLE: Link = Link {
        wireless: false,
        made_by_program: false,
    };
    const WIRELESS: Link = Link {
        wireless: true,
        ..CABLE
    };
    const PROGRAM: Link = Link {
        made_by_program: true,
        ..CABLE
    };

    fn screen(picture: u32, link: Link) -> Shown {
        Shown {
            picture: (0, 1, picture),
            link,
            certain: true,
        }
    }

    #[test]
    fn a_single_screen_is_enough_whatever_it_is() {
        for link in [CABLE, WIRELESS, PROGRAM] {
            let ghost = Shown {
                certain: false,
                ..screen(1, link)
            };
            for only in [[screen(1, link)], [ghost]] {
                assert_eq!(hint(&only), None, "{link:?}");
                assert_eq!(copies(&only, false), 0);
            }
            // Beside a ghost it is still the only one.
            assert_eq!(hint(&[screen(1, link), ghost]), None);
        }
        assert!(hint(&[]).is_none());
    }

    #[test]
    fn a_copy_is_told_only_when_it_is_certain() {
        let copy = screen(1, CABLE);
        let ghost = Shown {
            certain: false,
            ..copy
        };
        assert_eq!(hint(&[copy, copy]), Some(ScreenHint::SamePicture));
        assert_eq!(copies(&[copy, ghost], false), 1);
        assert_eq!(copies(&[copy, ghost], true), 0);
        assert_eq!(hint(&[copy, copy, ghost]), Some(ScreenHint::SamePicture));
        // Two pictures: the count of displays tells that already.
        assert_eq!(hint(&[copy, screen(2, CABLE)]), None);
    }

    #[test]
    fn a_second_screen_is_named_for_what_it_is() {
        for (link, expected) in [
            (WIRELESS, ScreenHint::Wireless),
            (PROGRAM, ScreenHint::MadeByProgram),
        ] {
            assert_eq!(hint(&[screen(1, CABLE), screen(1, link)]), Some(expected));
        }
    }

    #[test]
    fn a_dock_is_a_real_device() {
        for (path, program) in [
            (r"\\?\ROOT#DISPLAY#0000#{5b45201d}", true),
            (r"\\?\SWD#x#{5b45201d}", true),
            (r"\\?\USB#VID_17E9&PID_6006#1#{5b45201d}", false),
            (r"\\?\PCI#VEN_10DE&DEV_1F91#4#{5b45201d}", false),
            ("", false),
        ] {
            assert_eq!(is_made_by_program(path), program, "{path}");
        }
    }
}
