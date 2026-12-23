//! The installers the plugin puts in the temporary folder of Windows. Removes
//! those of earlier updates, and waits until the new one can be started.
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

/// Waits until nobody holds the installer of `new` any more, at most `limit`.
///
/// Antivirus programs open a new program file to check it. While they do,
/// Windows refuses to start it, and the whole update failed with a download
/// that was in order.
#[cfg(windows)]
pub(crate) fn wait_until_free(temporary: &Path, app: &str, new: Release, limit: Duration) {
    use std::os::windows::fs::OpenOptionsExt;
    // Others may read and delete, which is what Windows allows for a program it
    // starts: FILE_SHARE_READ and FILE_SHARE_DELETE.
    const LIKE_A_START: u32 = 1 | 4;
    const HELD: [i32; 2] = [32, 33]; // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION

    let folders = fs::read_dir(temporary).into_iter().flatten().flatten();
    let files: Vec<_> = folders
        .filter(|entry| {
            let name = entry.file_name();
            name.to_str().and_then(|name| version_in(name, app)) == Some(new)
        })
        .flat_map(|entry| {
            ["exe", "msi"].map(|kind| entry.path().join(format!("{app}-{new}-installer.{kind}")))
        })
        .collect();
    let held = |file: &std::path::PathBuf| {
        let opened = fs::OpenOptions::new()
            .read(true)
            .share_mode(LIKE_A_START)
            .open(file);
        opened.is_err_and(|error| {
            error
                .raw_os_error()
                .is_some_and(|code| HELD.contains(&code))
        })
    };
    let deadline = std::time::Instant::now() + limit;
    while files.iter().any(held) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(100));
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

    /// Like an antivirus program that looks at the new file for a moment.
    #[cfg(windows)]
    #[test]
    fn the_installer_is_started_once_nobody_holds_it() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::time::Instant;
        let temporary = tempfile::tempdir().unwrap();
        let folder = temporary.path().join("AMS Access-6.1.0-updater-aaaaaa");
        fs::create_dir(&folder).unwrap();
        let file = folder.join("AMS Access-6.1.0-installer.exe");
        fs::write(&file, "x").unwrap();
        let hold = || fs::OpenOptions::new().read(true).share_mode(0).open(&file);
        let wait = |version, limit| {
            let started = Instant::now();
            wait_until_free(temporary.path(), APP, version, limit);
            started.elapsed()
        };
        let new = Release::new(6, 1, 0);
        let long = Duration::from_secs(20);
        assert!(wait(new, long) < Duration::from_secs(5), "nobody holds it");

        let held = hold().unwrap();
        assert!(fs::File::open(&file).is_err(), "Windows refuses it now");
        let limit = Duration::from_millis(300);
        assert!(wait(new, limit) >= limit, "still held");
        assert!(wait(Release::new(6, 2, 0), long) < Duration::from_secs(5));

        std::thread::scope(|scope| {
            scope.spawn(move || {
                std::thread::sleep(Duration::from_millis(500));
                drop(held);
            });
            let waited = wait(new, long);
            assert!(waited < Duration::from_secs(10), "{waited:?}");
            assert!(fs::File::open(&file).is_ok());
        });
    }
}
