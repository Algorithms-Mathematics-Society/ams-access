//! Version numbers, compared as numbers and read strictly: the text comes from
//! the network and ends up in an address.
use std::fmt;

/// `X.Y.Z` with digits only: no `v`, no suffix, no leading zeros.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Release {
    major: u32,
    minor: u32,
    patch: u32,
}

impl Release {
    pub const fn new(major: u32, minor: u32, patch: u32) -> Self {
        Self {
            major,
            minor,
            patch,
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        let mut parts = text.split('.').map(number);
        let release = Self::new(parts.next()??, parts.next()??, parts.next()??);
        parts.next().is_none().then_some(release)
    }
}

impl fmt::Display for Release {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)
    }
}

fn number(text: &str) -> Option<u32> {
    let plain = text.bytes().all(|byte| byte.is_ascii_digit());
    let leading_zero = text.len() > 1 && text.starts_with('0');
    (plain && !leading_zero).then(|| text.parse().ok())?
}

/// Whether a system of version `running` can run what needs `minimum`. A part
/// that is not there counts as zero: 12 is 12.0. `None` when either text is not
/// a version.
pub(crate) fn system_satisfies(running: &str, minimum: &str) -> Option<bool> {
    let parts = |text: &str| -> Option<[u32; 4]> {
        let mut parts = [0; 4];
        let mut found = text.split('.');
        for (slot, part) in parts.iter_mut().zip(&mut found) {
            *slot = number(part)?;
        }
        found.next().is_none().then_some(parts)
    };
    Some(parts(running)? >= parts(minimum)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_release_is_three_plain_numbers_and_nothing_else() {
        for text in ["0.0.0", "6.1.0", "10.20.30"] {
            assert_eq!(Release::parse(text).unwrap().to_string(), text);
        }
        for text in [
            "",
            "6",
            "6.1",
            "6.1.0.0",
            "v6.1.0",
            "6.1.0-beta",
            "6.1.0+1",
            "06.1.0",
            "6.01.0",
            " 6.1.0",
            "6.1.0 ",
            "6..0",
            "6.1.",
            "-6.1.0",
            "+6.1.0",
            "6.1.0/../x",
            "6.1.99999999999",
            "\u{0666}.1.0",
        ] {
            assert_eq!(Release::parse(text), None, "{text:?}");
        }
    }

    #[test]
    fn versions_compare_as_numbers() {
        let release = |text| Release::parse(text).unwrap();
        assert!(release("6.10.0") > release("6.9.9"));
        assert!(release("7.0.0") > release("6.99.99"));
        assert!(release("6.0.2") > release("6.0.1"));
        assert_eq!(system_satisfies("12.0", "12"), Some(true));
        assert_eq!(system_satisfies("14.5", "12.0"), Some(true));
        assert_eq!(system_satisfies("11.7.10", "12.0"), Some(false));
        assert_eq!(system_satisfies("2.35", "2.4"), Some(true));
        assert_eq!(system_satisfies("10.0.9999", "10.0.17763"), Some(false));
        assert_eq!(system_satisfies("unknown", "12.0"), None);
        assert_eq!(system_satisfies("12.0", ""), None);
    }
}
