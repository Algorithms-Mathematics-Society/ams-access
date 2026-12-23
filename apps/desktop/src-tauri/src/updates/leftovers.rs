//! Removes installers earlier updates left in the temporary folder of Windows.
//!
//! The installer runs after this app has closed, so its file can only be
//! removed at a later start. Only our own exact names are touched, and only
//! files and empty folders are removed, so a wrong match could not reach
//! anything else.
use super::version::Release;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

/// An installer this young may still be running.
const STILL_IN_USE: Duration = Duration::from_secs(60 * 60);

/// `app` is the product name, as it is in the names of the folders.
pub(crate) fn remove(temporary: &Path, app: &str, running: Release) {
    let Ok(entries) = fs::read_dir(temporary) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(version) = name.to_str().and_then(|name| version_in(name, app)) else {
            continue;
        };
        // Not followed, so a link of that name is not a folder.
        let Ok(facts) = entry.path().symlink_metadata() else {
            continue;
        };
        let old = facts
            .modified()
            .ok()
            .and_then(|modified| SystemTime::now().duration_since(modified).ok())
            .is_some_and(|age| age > STILL_IN_USE);
        if !facts.is_dir() || (version > running && !old) {
            continue;
        }
        for kind in ["exe", "msi"] {
            let _ = fs::remove_file(
                entry
                    .path()
                    .join(format!("{app}-{version}-installer.{kind}")),
            );
        }
        let _ = fs::remove_dir(entry.path());
    }
}

/// The version in `<app>-<version>-updater-<six letters or digits>`.
fn version_in(folder: &str, app: &str) -> Option<Release> {
    let (version, random) = folder
        .strip_prefix(app)?
        .strip_prefix('-')?
        .split_once("-updater-")?;
    let ours = random.len() == 6 && random.bytes().all(|byte| byte.is_ascii_alphanumeric());
    Release::parse(version).filter(|_| ours)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const APP: &str = "AMS Access";

    #[test]
    fn only_our_own_folder_names_are_recognised() {
        assert_eq!(
            version_in("AMS Access-6.1.0-updater-a1B2c3", APP),
            Some(Release::new(6, 1, 0))
        );
        for name in [
            "AMS Access-6.1.0-updater-",
            "AMS Access-6.1.0-updater-a1B2c3d",
            "AMS Access-6.1.0-updater-../../",
            "AMS Access-6.1-updater-a1B2c3",
            "AMS Access-6.1.0-backup-a1B2c3",
            "AMS Access",
            "Another App-6.1.0-updater-a1B2c3",
        ] {
            assert_eq!(version_in(name, APP), None, "{name}");
        }
    }

    #[test]
    fn finished_installers_go_and_everything_else_stays() {
        let temporary = tempfile::tempdir().unwrap();
        let folder = |name: &str, file: &str| -> PathBuf {
            let folder = temporary.path().join(name);
            fs::create_dir(&folder).unwrap();
            fs::write(folder.join(file), "x").unwrap();
            folder
        };
        let installer = "AMS Access-6.0.1-installer.exe";
        let installed = folder("AMS Access-6.0.1-updater-aaaaaa", installer);
        let older = folder(
            "AMS Access-6.0.0-updater-bbbbbb",
            "AMS Access-6.0.0-installer.msi",
        );
        let running_now = folder(
            "AMS Access-6.1.0-updater-cccccc",
            "AMS Access-6.1.0-installer.exe",
        );
        let with_other_file = folder("AMS Access-6.0.1-updater-dddddd", "notes.txt");
        let not_ours = folder("Other-6.0.1-updater-eeeeee", installer);

        remove(temporary.path(), APP, Release::new(6, 0, 1));
        assert!(!installed.exists() && !older.exists());
        assert!(running_now.join("AMS Access-6.1.0-installer.exe").exists());
        assert!(with_other_file.join("notes.txt").exists());
        assert!(not_ours.join(installer).exists());

        // One that was never installed goes once it cannot be running any more.
        let long_ago = SystemTime::now() - 2 * STILL_IN_USE;
        if let Ok(handle) = fs::File::open(&running_now) {
            if handle.set_modified(long_ago).is_ok() {
                remove(temporary.path(), APP, Release::new(6, 0, 1));
                assert!(!running_now.exists());
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_with_our_name_is_not_followed() {
        let temporary = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let file = elsewhere.path().join("AMS Access-6.0.1-installer.exe");
        fs::write(&file, "x").unwrap();
        let link = temporary.path().join("AMS Access-6.0.1-updater-aaaaaa");
        std::os::unix::fs::symlink(elsewhere.path(), link).unwrap();
        remove(temporary.path(), APP, Release::new(6, 0, 1));
        assert!(file.exists());
    }
}
