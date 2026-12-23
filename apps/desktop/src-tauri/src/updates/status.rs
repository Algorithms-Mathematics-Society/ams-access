//! What the web page is told. The names on the wire are fixed: the page is
//! written against them.
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum State {
    Unavailable,
    Idle,
    Checking,
    Available,
    Downloading,
    Ready,
    Installing,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Reason {
    NotConfigured,
    UnsupportedPackage,
    UpToDate,
    NotPublished,
    BusySetup,
    BusyContest,
    BusyRestoring,
    BusyOther,
    NotWritable,
    SystemTooOld,
    NoSpace,
    Network,
    Timeout,
    BadFile,
    Cancelled,
    /// Only Windows asks the person for permission.
    #[cfg_attr(not(windows), allow(dead_code))]
    Refused,
    InstallFailed,
}

impl Reason {
    /// The state an attempt that ended for this reason leaves behind.
    pub fn state(self) -> State {
        match self {
            Self::NotConfigured
            | Self::UnsupportedPackage
            | Self::NotWritable
            | Self::SystemTooOld => State::Unavailable,
            Self::UpToDate
            | Self::NotPublished
            | Self::BusySetup
            | Self::BusyContest
            | Self::BusyRestoring
            | Self::BusyOther
            | Self::Cancelled => State::Idle,
            Self::NoSpace
            | Self::Network
            | Self::Timeout
            | Self::BadFile
            | Self::Refused
            | Self::InstallFailed => State::Failed,
        }
    }
}

/// Why a change to the files of this computer did not work.
impl From<&std::io::Error> for Reason {
    fn from(error: &std::io::Error) -> Self {
        use std::io::ErrorKind;
        match error.kind() {
            ErrorKind::StorageFull | ErrorKind::QuotaExceeded => Self::NoSpace,
            ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem => Self::NotWritable,
            _ => Self::InstallFailed,
        }
    }
}

/// The packages that may replace themselves. No other kind has a name here, so
/// no other kind can be asked for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Nsis,
    Msi,
    App,
    AppImage,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct UpdateStatus {
    pub state: State,
    pub reason: Option<Reason>,
    pub current: String,
    pub version: Option<String>,
    pub kind: Option<Kind>,
    pub size_bytes: Option<u64>,
    pub downloaded_bytes: Option<u64>,
}

impl UpdateStatus {
    /// A status with no offer in it.
    pub fn bare(state: State, reason: Option<Reason>, current: impl Into<String>) -> Self {
        Self {
            state,
            reason,
            current: current.into(),
            version: None,
            kind: None,
            size_bytes: None,
            downloaded_bytes: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_gets_exactly_the_agreed_names() {
        let states = [
            State::Unavailable,
            State::Idle,
            State::Checking,
            State::Available,
            State::Downloading,
            State::Ready,
            State::Installing,
            State::Failed,
        ];
        assert_eq!(
            serde_json::to_string(&states).unwrap(),
            r#"["unavailable","idle","checking","available","downloading","ready","installing","failed"]"#
        );
        let reasons = [
            Reason::NotConfigured,
            Reason::UnsupportedPackage,
            Reason::UpToDate,
            Reason::NotPublished,
            Reason::BusySetup,
            Reason::BusyContest,
            Reason::BusyRestoring,
            Reason::BusyOther,
            Reason::NotWritable,
            Reason::SystemTooOld,
            Reason::NoSpace,
            Reason::Network,
            Reason::Timeout,
            Reason::BadFile,
            Reason::Cancelled,
            Reason::Refused,
            Reason::InstallFailed,
        ];
        assert_eq!(
            serde_json::to_string(&reasons).unwrap(),
            concat!(
                r#"["not_configured","unsupported_package","up_to_date","not_published","#,
                r#""busy_setup","busy_contest","busy_restoring","busy_other","not_writable","#,
                r#""system_too_old","no_space","network","timeout","bad_file","cancelled","#,
                r#""refused","install_failed"]"#
            )
        );
        let kinds = [Kind::Nsis, Kind::Msi, Kind::App, Kind::AppImage];
        assert_eq!(
            serde_json::to_string(&kinds).unwrap(),
            r#"["nsis","msi","app","appimage"]"#
        );
        assert_eq!(
            serde_json::to_string(&UpdateStatus::bare(
                State::Unavailable,
                Some(Reason::NotConfigured),
                "6.0.1"
            ))
            .unwrap(),
            concat!(
                r#"{"state":"unavailable","reason":"not_configured","current":"6.0.1","#,
                r#""version":null,"kind":null,"size_bytes":null,"downloaded_bytes":null}"#
            )
        );
    }
}
