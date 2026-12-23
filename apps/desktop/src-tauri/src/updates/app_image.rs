//! Replaces an AppImage in one step.
//!
//! The new file is written beside the old one, down to the disk, and then takes
//! its name. The app is at every moment one whole file: a full disk, a crash or
//! a power cut leaves the old one. The running program keeps the old file open
//! until it ends.
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub(crate) fn replace(installed: &Path, new: &[u8]) -> io::Result<()> {
    remove_leftover(installed)?;
    let beside = beside(installed);
    let replaced = write(&beside, new, fs::metadata(installed)?.permissions())
        .and_then(|()| fs::rename(&beside, installed));
    if replaced.is_err() {
        let _ = fs::remove_file(&beside);
    } else if let Some(folder) = installed.parent() {
        // Makes the new name last through a power cut. Without it the old file
        // may be back, which is no harm.
        let _ = File::open(folder).and_then(|folder| folder.sync_all());
    }
    replaced
}

/// Removes what an interrupted update left beside the app.
pub(crate) fn remove_leftover(installed: &Path) -> io::Result<()> {
    match fs::remove_file(beside(installed)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// In the same folder, because only there a rename is one step.
fn beside(installed: &Path) -> PathBuf {
    let mut name = OsString::from(".");
    name.push(installed.file_name().unwrap_or_default());
    name.push(".update");
    installed.with_file_name(name)
}

fn write(path: &Path, content: &[u8], permissions: fs::Permissions) -> io::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(content)?;
    file.set_permissions(permissions)?;
    file.sync_all()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};

    struct Fixture {
        folder: tempfile::TempDir,
        app: PathBuf,
    }

    fn fixture() -> Fixture {
        let folder = tempfile::tempdir().unwrap();
        let app = folder.path().join("AMS Access.AppImage");
        fs::write(&app, "old").unwrap();
        fs::set_permissions(&app, fs::Permissions::from_mode(0o755)).unwrap();
        Fixture { folder, app }
    }

    impl Fixture {
        fn names(&self) -> Vec<OsString> {
            fs::read_dir(self.folder.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name())
                .collect()
        }
    }

    #[test]
    fn the_new_file_takes_the_place_and_nothing_is_left_over() {
        let fixture = fixture();
        let running = File::open(&fixture.app).unwrap();
        replace(&fixture.app, b"new").unwrap();
        assert_eq!(fs::read(&fixture.app).unwrap(), b"new");
        assert_eq!(fs::metadata(&fixture.app).unwrap().mode() & 0o777, 0o755);
        assert_eq!(fixture.names(), ["AMS Access.AppImage"]);
        // The program that is still running keeps its own file.
        assert_eq!(io::read_to_string(running).unwrap(), "old");
    }

    #[test]
    fn an_update_killed_while_writing_leaves_the_old_app_and_can_be_repeated() {
        let fixture = fixture();
        fs::write(beside(&fixture.app), "ne").unwrap();
        assert_eq!(fs::read(&fixture.app).unwrap(), b"old");
        replace(&fixture.app, b"new").unwrap();
        assert_eq!(fs::read(&fixture.app).unwrap(), b"new");
        fs::write(beside(&fixture.app), "ne").unwrap();
        remove_leftover(&fixture.app).unwrap();
        assert_eq!(fixture.names(), ["AMS Access.AppImage"]);
        remove_leftover(&fixture.app).unwrap();
    }

    #[test]
    fn a_failure_at_any_step_leaves_the_old_app() {
        // The rename cannot replace a folder that is not empty.
        let folder = tempfile::tempdir().unwrap();
        let app = folder.path().join("AMS.AppImage");
        fs::create_dir(&app).unwrap();
        fs::write(app.join("content"), "old").unwrap();
        assert!(replace(&app, b"new").is_err());
        assert_eq!(fs::read(app.join("content")).unwrap(), b"old");
        assert!(!beside(&app).exists());

        // Something that cannot be removed has the name we write to.
        let fixture = fixture();
        fs::create_dir(beside(&fixture.app)).unwrap();
        assert!(replace(&fixture.app, b"new").is_err());
        assert_eq!(fs::read(&fixture.app).unwrap(), b"old");

        // No write access to the folder. The superuser always has it.
        if unsafe { libc::geteuid() } != 0 {
            let fixture = super::tests::fixture();
            let mode = |mode| {
                let folder = fixture.folder.path();
                fs::set_permissions(folder, fs::Permissions::from_mode(mode)).unwrap()
            };
            mode(0o555);
            assert!(replace(&fixture.app, b"new").is_err());
            mode(0o755);
            assert_eq!(fs::read(&fixture.app).unwrap(), b"old");
            assert_eq!(fixture.names(), ["AMS Access.AppImage"]);
        }
    }

    /// A device that is always full stands in for a full disk.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_full_disk_is_an_error_of_the_write() {
        let mut full = OpenOptions::new().write(true).open("/dev/full").unwrap();
        let error = full.write_all(b"new").unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::StorageFull);
        assert_eq!(
            super::super::status::Reason::from(&error),
            super::super::status::Reason::NoSpace
        );
    }
}
