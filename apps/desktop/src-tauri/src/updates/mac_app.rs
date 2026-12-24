//! Checks a new Mac app before it takes the place of the old one.
//!
//! The signature of the download says the file is ours. This says that what is
//! inside will start here: the right app, version and processor, a system that
//! is new enough, and a signature macOS accepts. The plugin unpacks the same
//! bytes again when it swaps the folders.
use super::status::Reason;
use super::version::{system_satisfies, Release};
use serde::Deserialize;
use std::fs;
use std::path::{Component, Path, PathBuf};

const IDENTIFIER: &str = "com.ams.access";
/// Many times what the app needs, and little enough to never fill a disk.
const LARGEST_UNPACKED: u64 = 1024 * 1024 * 1024;
const MOST_ENTRIES: usize = 20_000;

/// Unpacks `archive` into `folder` and returns the app folder in it. Accepts
/// only plain files and folders under one `*.app`, which is all our own
/// packages contain.
fn unpack(archive: &[u8], folder: &Path) -> Result<PathBuf, Reason> {
    let mut archive = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    let mut top: Option<PathBuf> = None;
    let mut unpacked = 0u64;
    let entries = archive.entries().map_err(|_| Reason::BadFile)?;
    for (count, entry) in entries.enumerate() {
        let mut entry = entry.map_err(|_| Reason::BadFile)?;
        let path = entry.path().map_err(|_| Reason::BadFile)?.into_owned();
        let kind = entry.header().entry_type();
        let plain = path
            .components()
            .all(|part| matches!(part, Component::Normal(_)));
        let app = path.iter().next().map(PathBuf::from).unwrap_or_default();
        unpacked = unpacked.saturating_add(entry.size());
        if !(kind.is_file() || kind.is_dir())
            || !plain
            || app.extension().is_none_or(|extension| extension != "app")
            || *top.get_or_insert_with(|| app.clone()) != app
            || unpacked > LARGEST_UNPACKED
            || count >= MOST_ENTRIES
        {
            return Err(Reason::BadFile);
        }
        let place = folder.join(&path);
        if let Some(parent) = place.parent() {
            fs::create_dir_all(parent).map_err(|error| Reason::from(&error))?;
        }
        entry
            .unpack(&place)
            .map_err(|error| match Reason::from(&error) {
                Reason::NoSpace => Reason::NoSpace,
                // Also what a damaged archive ends in.
                _ => Reason::BadFile,
            })?;
    }
    top.map(|app| folder.join(app)).ok_or(Reason::BadFile)
}

#[derive(Deserialize)]
struct Info {
    #[serde(rename = "CFBundleIdentifier")]
    identifier: String,
    #[serde(rename = "CFBundleShortVersionString")]
    version: String,
    #[serde(rename = "CFBundleExecutable")]
    program: String,
    #[serde(rename = "LSMinimumSystemVersion")]
    minimum_system: String,
}

/// Whether the app folder `app` is version `version` of ours and can run on
/// macOS `system`.
fn inspect(app: &Path, version: Release, system: &str) -> Result<(), Reason> {
    let info: Info =
        plist::from_file(app.join("Contents/Info.plist")).map_err(|_| Reason::BadFile)?;
    let program = Path::new(&info.program);
    if info.identifier != IDENTIFIER
        || Release::parse(&info.version) != Some(version)
        || program.components().count() != 1
    {
        return Err(Reason::BadFile);
    }
    let program =
        fs::read(app.join("Contents/MacOS").join(program)).map_err(|_| Reason::BadFile)?;
    if !runs_on_this_processor(&program) {
        return Err(Reason::BadFile);
    }
    match system_satisfies(system, &info.minimum_system) {
        Some(true) => Ok(()),
        Some(false) => Err(Reason::SystemTooOld),
        None => Err(Reason::BadFile),
    }
}

/// Our packages hold a program for one processor, never for several.
fn runs_on_this_processor(program: &[u8]) -> bool {
    program.starts_with(&program_start())
}

/// How a 64-bit Mac program for this processor begins.
fn program_start() -> [u8; 8] {
    let processor = if cfg!(target_arch = "aarch64") {
        0x0c
    } else {
        0x07
    };
    [0xcf, 0xfa, 0xed, 0xfe, processor, 0, 0, 1]
}

/// `codesign --display` writes one `TeamIdentifier=` line. It is "not set" for
/// an app without a team.
fn team_in(description: &str) -> Option<String> {
    let team = description
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))?;
    let valid = team.len() == 10 && team.bytes().all(|byte| byte.is_ascii_alphanumeric());
    valid.then(|| team.to_owned())
}

/// What macOS must find true of an app: ours, signed under Apple's Developer ID
/// programme, and with `team` by that very team.
fn requirement(team: Option<&str>) -> String {
    let mut requirement = format!(
        "=anchor apple generic and identifier \"{IDENTIFIER}\" \
         and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
         and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
    );
    if let Some(team) = team {
        requirement.push_str(&format!(" and certificate leaf[subject.OU] = \"{team}\""));
    }
    requirement
}

#[cfg(target_os = "macos")]
pub(crate) use system::{check, team_of};

#[cfg(target_os = "macos")]
mod system {
    use super::*;
    use platform_rs::process_runner::CommandDeadlineExt;
    use std::process::{Command, Output};
    use std::time::Duration;

    /// The team that signed the app at `app`, if it is a published copy of ours
    /// whose signature is whole.
    pub(crate) fn team_of(app: &Path) -> Option<String> {
        let accepted = codesign(&["--verify", "--strict", "-R", &requirement(None)], app)?;
        let description = codesign(&["--display", "--verbose=2"], app)?;
        let team = team_in(&String::from_utf8_lossy(&description.stderr));
        team.filter(|_| accepted.status.success())
    }

    /// Whether the packed app in `file` may take the place of the one at
    /// `running`.
    pub(crate) fn check(file: &[u8], version: Release, running: &Path) -> Result<(), Reason> {
        let folder = tempfile::tempdir().map_err(|error| Reason::from(&error))?;
        let app = unpack(file, folder.path())?;
        let system = platform_rs::system::system_version().ok_or(Reason::SystemTooOld)?;
        inspect(&app, version, &system)?;
        let team = team_of(running).ok_or(Reason::UnsupportedPackage)?;
        let requirement = requirement(Some(&team));
        let arguments = ["--verify", "--deep", "--strict", "-R", &requirement];
        match codesign(&arguments, &app) {
            Some(output) if output.status.success() => Ok(()),
            _ => Err(Reason::BadFile),
        }
    }

    fn codesign(arguments: &[&str], app: &Path) -> Option<Output> {
        Command::new("/usr/bin/codesign")
            .args(arguments)
            .arg(app)
            // Reads every file of the app, which takes a while on an old disk.
            .bounded_output_with_timeout(Duration::from_secs(60))
            .ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tar::{Builder, EntryType, Header};

    const VERSION: Release = Release::new(6, 1, 0);

    fn info(identifier: &str, version: &str, program: &str, system: &str) -> String {
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict>\
             <key>CFBundleIdentifier</key><string>{identifier}</string>\
             <key>CFBundleShortVersionString</key><string>{version}</string>\
             <key>CFBundleExecutable</key><string>{program}</string>\
             <key>LSMinimumSystemVersion</key><string>{system}</string>\
             </dict></plist>"
        )
    }

    fn good_info() -> String {
        info(IDENTIFIER, "6.1.0", "ams-access", "12.0")
    }

    /// A gzip tar with these entries, names written as they are.
    fn pack(entries: &[(EntryType, &str, &[u8])]) -> Vec<u8> {
        let gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut archive = Builder::new(gzip);
        for (kind, name, content) in entries {
            let mut header = Header::new_ustar();
            header.as_ustar_mut().unwrap().name[..name.len()].copy_from_slice(name.as_bytes());
            header.set_entry_type(*kind);
            header.set_mode(0o755);
            header.set_size(content.len() as u64);
            if kind.is_symlink() || kind.is_hard_link() {
                header.set_link_name("/etc/hosts").unwrap();
            }
            header.set_cksum();
            archive.append(&header, *content).unwrap();
        }
        archive.into_inner().unwrap().finish().unwrap()
    }

    fn app(info: &str, program: &[u8]) -> Vec<u8> {
        pack(&[
            (EntryType::Directory, "AMS Access.app/", b""),
            (
                EntryType::Regular,
                "AMS Access.app/Contents/Info.plist",
                info.as_bytes(),
            ),
            (
                EntryType::Regular,
                "AMS Access.app/Contents/MacOS/ams-access",
                program,
            ),
        ])
    }

    fn check_without_codesign(archive: &[u8], system: &str) -> Result<(), Reason> {
        let folder = tempfile::tempdir().unwrap();
        inspect(&unpack(archive, folder.path())?, VERSION, system)
    }

    #[test]
    fn our_own_new_app_is_accepted() {
        let archive = app(&good_info(), &program_start());
        assert_eq!(check_without_codesign(&archive, "14.5"), Ok(()));
        assert_eq!(check_without_codesign(&archive, "12.0"), Ok(()));
        assert_eq!(
            check_without_codesign(&archive, "11.7.10"),
            Err(Reason::SystemTooOld)
        );
    }

    #[test]
    fn another_app_version_or_processor_is_refused() {
        let start = program_start();
        let mut other_processor = start;
        other_processor[4] ^= 0x0c ^ 0x07;
        for (case, archive) in [
            (
                "app",
                app(&info("com.example", "6.1.0", "ams-access", "12.0"), &start),
            ),
            (
                "older version",
                app(&info(IDENTIFIER, "6.0.0", "ams-access", "12.0"), &start),
            ),
            (
                "program outside",
                app(&info(IDENTIFIER, "6.1.0", "../../x", "12.0"), &start),
            ),
            (
                "program missing",
                app(&info(IDENTIFIER, "6.1.0", "other", "12.0"), &start),
            ),
            (
                "system unreadable",
                app(&info(IDENTIFIER, "6.1.0", "ams-access", "new"), &start),
            ),
            ("no information", app("", &start)),
            ("processor", app(&good_info(), &other_processor)),
            ("no program", app(&good_info(), b"#!/bin/sh")),
        ] {
            assert_eq!(
                check_without_codesign(&archive, "14.5"),
                Err(Reason::BadFile),
                "{case}"
            );
        }
    }

    #[test]
    fn an_archive_with_anything_but_one_plain_app_is_refused() {
        let file = EntryType::Regular;
        let folder = tempfile::tempdir().unwrap();
        for entry in [
            (file, "../outside", b"x".as_slice()),
            (file, "AMS Access.app/../../outside", b"x"),
            (file, "/tmp/outside", b"x"),
            (file, "readme.txt", b"x"),
            (file, "Other.app/file", b"x"),
            (EntryType::Symlink, "AMS Access.app/link", b""),
            (EntryType::Link, "AMS Access.app/link", b""),
            (EntryType::Fifo, "AMS Access.app/pipe", b""),
        ] {
            let archive = pack(&[(file, "AMS Access.app/first", b"x"), entry]);
            assert_eq!(
                unpack(&archive, folder.path()),
                Err(Reason::BadFile),
                "{}",
                entry.1
            );
        }
        assert!(!folder.path().join("../outside").exists());
        for archive in [pack(&[]), b"not an archive".to_vec()] {
            assert_eq!(unpack(&archive, folder.path()), Err(Reason::BadFile));
        }
        let mut cut = app(&good_info(), &[7; 100_000]);
        cut.truncate(cut.len() / 2);
        assert_eq!(unpack(&cut, folder.path()), Err(Reason::BadFile));
    }

    #[test]
    fn the_team_is_read_strictly_and_required_of_the_new_app() {
        let description = "Executable=/x\nIdentifier=com.ams.access\nTeamIdentifier=AB12CD34EF\n";
        assert_eq!(team_in(description).as_deref(), Some("AB12CD34EF"));
        for description in [
            "TeamIdentifier=not set",
            "TeamIdentifier=",
            "TeamIdentifier=AB12CD34E\"",
            "",
        ] {
            assert_eq!(team_in(description), None, "{description}");
        }
        assert!(requirement(Some("AB12CD34EF"))
            .ends_with("and certificate leaf[subject.OU] = \"AB12CD34EF\""));
        assert!(!requirement(None).contains("subject.OU"));
    }
}
