//! The installers the plugin puts in the temporary folder of Windows. Removes
//! those of earlier updates, and holds the new one until it is started.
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

/// The installer of one version that is written after this was made. Folders that
/// are there already are of an earlier try.
#[cfg(windows)]
pub(crate) struct Installers {
    temporary: std::path::PathBuf,
    app: String,
    version: Release,
    earlier: Vec<std::path::PathBuf>,
}

#[cfg(windows)]
impl Installers {
    pub(crate) fn new(temporary: std::path::PathBuf, app: &str, version: Release) -> Self {
        let mut this = Self {
            temporary,
            app: app.to_owned(),
            version,
            earlier: Vec::new(),
        };
        this.earlier = this.folders();
        this
    }

    /// Normally one.
    fn folders(&self) -> Vec<std::path::PathBuf> {
        let entries = fs::read_dir(&self.temporary)
            .into_iter()
            .flatten()
            .flatten();
        entries
            .filter(|entry| {
                let name = entry.file_name();
                name.to_str().and_then(|name| version_in(name, &self.app)) == Some(self.version)
            })
            .map(|entry| entry.path())
            .filter(|folder| !self.earlier.contains(folder))
            .collect()
    }

    fn files(&self) -> Vec<std::path::PathBuf> {
        let (app, version) = (&self.app, self.version);
        self.folders()
            .iter()
            .flat_map(|folder| {
                ["exe", "msi"].map(|kind| folder.join(format!("{app}-{version}-installer.{kind}")))
            })
            .filter(|file| file.exists())
            .collect()
    }

    /// When they were not started after all.
    pub(crate) fn remove(&self) {
        for file in self.files() {
            let _ = fs::remove_file(file);
        }
        for folder in self.folders() {
            let _ = fs::remove_dir(folder);
        }
    }
}

/// Opens the installer so that nobody can change, replace or remove it while the
/// result lives, and looks whether it is the file with the hash `checked`.
/// Windows can start it all the same.
///
/// Antivirus programs open a new program file to check it. While they do,
/// Windows refuses to start it, and the whole update failed with a download
/// that was in order. So this waits for them, at most `limit`.
#[cfg(windows)]
pub(crate) fn hold(
    installers: &Installers,
    checked: &[u8; 32],
    limit: Duration,
) -> std::io::Result<Vec<fs::File>> {
    use sha2::{Digest, Sha256};
    use std::os::windows::fs::OpenOptionsExt;
    const OTHERS_MAY_READ: u32 = 1; // FILE_SHARE_READ
    const OTHERS_MAY_WRITE: u32 = 2; // FILE_SHARE_WRITE
    const ALSO_A_FOLDER: u32 = 0x0200_0000; // FILE_FLAG_BACKUP_SEMANTICS
    const HELD: [i32; 2] = [32, 33]; // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION

    let deadline = std::time::Instant::now() + limit;
    let open = |path: std::path::PathBuf, share: u32| loop {
        let opened = fs::OpenOptions::new()
            .read(true)
            .share_mode(share)
            .custom_flags(ALSO_A_FOLDER)
            .open(&path);
        let in_use = opened.as_ref().is_err_and(|error| {
            error
                .raw_os_error()
                .is_some_and(|code| HELD.contains(&code))
        });
        if !in_use || std::time::Instant::now() >= deadline {
            return opened;
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    // The folder too, or another one could take its place with another file.
    let mut held = Vec::new();
    for folder in installers.folders() {
        held.push(open(folder, OTHERS_MAY_READ | OTHERS_MAY_WRITE)?);
    }
    let mut files = Vec::new();
    for file in installers.files() {
        files.push(open(file, OTHERS_MAY_READ)?);
    }
    if files.is_empty() {
        return Err(std::io::ErrorKind::NotFound.into());
    }
    for file in &mut files {
        let mut hash = Sha256::new();
        std::io::copy(file, &mut hash)?;
        if <[u8; 32]>::from(hash.finalize()) != *checked {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "the installer was changed after it was checked",
            ));
        }
    }
    held.append(&mut files);
    Ok(held)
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

    #[cfg(windows)]
    const NEW: Release = Release::new(6, 1, 0);

    /// A temporary folder in which an installer was written after the first look.
    #[cfg(windows)]
    fn written(content: &str) -> (tempfile::TempDir, Installers, PathBuf) {
        let temporary = tempfile::tempdir().unwrap();
        let write = |folder: &str, content: &str| {
            let folder = temporary.path().join(folder);
            fs::create_dir(&folder).unwrap();
            let file = folder.join("AMS Access-6.1.0-installer.exe");
            fs::write(&file, content).unwrap();
            file
        };
        // Of a try that was cut off.
        write("AMS Access-6.1.0-updater-before", "half");
        let installers = Installers::new(temporary.path().to_owned(), APP, NEW);
        let file = write("AMS Access-6.1.0-updater-aaaaaa", content);
        (temporary, installers, file)
    }

    #[cfg(windows)]
    fn hash(content: &str) -> [u8; 32] {
        use sha2::Digest;
        sha2::Sha256::digest(content).into()
    }

    #[cfg(windows)]
    #[test]
    fn the_checked_installer_stays_as_it_is_until_it_is_started() {
        let (temporary, installers, file) = written("checked");
        let held = hold(&installers, &hash("checked"), Duration::ZERO).unwrap();
        assert_eq!(held.len(), 2, "the folder and the file");
        let folder = file.parent().unwrap();
        assert!(fs::write(&file, "other").is_err());
        assert!(fs::remove_file(&file).is_err());
        assert!(fs::rename(&file, folder.join("away.exe")).is_err());
        assert!(fs::rename(folder, folder.with_extension("away")).is_err());
        assert_eq!(fs::read(&file).unwrap(), b"checked", "Windows can start it");
        drop(held);
        installers.remove();
        assert!(!folder.exists());
        assert_eq!(fs::read_dir(temporary.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn an_installer_that_was_changed_is_not_started() {
        let refusal = |installers: &Installers| {
            let held = hold(installers, &hash("checked"), Duration::ZERO);
            held.map(|_| ()).unwrap_err().kind()
        };
        let (_temporary, installers, file) = written("exchanged");
        assert_eq!(refusal(&installers), std::io::ErrorKind::InvalidData);
        fs::remove_file(&file).unwrap();
        assert_eq!(refusal(&installers), std::io::ErrorKind::NotFound);
    }

    /// Like an antivirus program that looks at the new file for a moment.
    #[cfg(windows)]
    #[test]
    fn the_installer_is_started_once_nobody_holds_it() {
        use std::os::windows::fs::OpenOptionsExt;
        use std::time::Instant;
        let (_temporary, installers, file) = written("checked");
        let in_use = || fs::OpenOptions::new().read(true).share_mode(0).open(&file);
        let wait = |limit| {
            let started = Instant::now();
            let held = hold(&installers, &hash("checked"), limit);
            (held.is_ok(), started.elapsed())
        };
        let long = Duration::from_secs(20);
        let (free, waited) = wait(long);
        assert!(free && waited < Duration::from_secs(5), "nobody holds it");

        let held = in_use().unwrap();
        assert!(fs::File::open(&file).is_err(), "Windows refuses it now");
        let limit = Duration::from_millis(300);
        let (free, waited) = wait(limit);
        assert!(!free && waited >= limit, "still held");

        std::thread::scope(|scope| {
            scope.spawn(move || {
                std::thread::sleep(Duration::from_millis(500));
                drop(held);
            });
            let (free, waited) = wait(long);
            assert!(free && waited < Duration::from_secs(10), "{waited:?}");
        });
    }
}
