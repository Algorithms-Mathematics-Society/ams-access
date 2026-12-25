//! Up to 6.1.1 the picture of the face check at setup was written to a folder in
//! the temporary directory. Nothing read it again, and on Linux that directory is
//! shared with every account. The picture now stays in memory. This removes what
//! an older version left behind when it was killed.

use std::path::Path;

pub fn remove() {
    let folder = std::env::temp_dir().join("ams_faces");
    match remove_from(&folder) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => eprintln!("[ams][faces] could not clear {}: {error}", folder.display()),
    }
}

/// Only the pictures, and only from a folder of this person: anybody can put a
/// folder or a link of this name into a shared directory.
fn remove_from(folder: &Path) -> std::io::Result<()> {
    if !is_own_folder(&std::fs::symlink_metadata(folder)?) {
        return Err(std::io::Error::other("it is not a folder of this account"));
    }
    for entry in std::fs::read_dir(folder)? {
        let entry = entry?;
        if entry.file_type()?.is_file() && is_picture(&entry.file_name()) {
            std::fs::remove_file(entry.path())?;
        }
    }
    // Refused while anything else is in it.
    std::fs::remove_dir(folder)
}

/// `face_0.png` and so on, up to the largest number the page could give.
fn is_picture(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .and_then(|name| name.strip_prefix("face_")?.strip_suffix(".png"))
        .is_some_and(|number| number.parse::<u8>().is_ok())
}

/// A link is no folder here, on Windows a junction neither.
fn is_own_folder(folder: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        unsafe extern "C" {
            safe fn geteuid() -> u32;
        }
        folder.is_dir() && folder.uid() == geteuid()
    }
    #[cfg(not(unix))]
    folder.is_dir()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pictures_of_an_older_version_go_with_their_folder() {
        let temporary = tempfile::tempdir().unwrap();
        let folder = temporary.path().join("ams_faces");
        std::fs::create_dir(&folder).unwrap();
        for name in ["face_0.png", "face_255.png"] {
            std::fs::write(folder.join(name), "a face").unwrap();
        }
        remove_from(&folder).unwrap();
        assert!(!folder.exists());
        let nothing = remove_from(&folder).unwrap_err();
        assert_eq!(nothing.kind(), std::io::ErrorKind::NotFound);
    }

    #[test]
    fn nothing_else_in_the_folder_is_touched() {
        let temporary = tempfile::tempdir().unwrap();
        let folder = temporary.path().join("ams_faces");
        std::fs::create_dir_all(folder.join("face_1.png")).unwrap();
        for name in ["face_0.png", "face_256.png", "notes.txt"] {
            std::fs::write(folder.join(name), "x").unwrap();
        }
        assert!(remove_from(&folder).is_err());
        assert!(!folder.join("face_0.png").exists());
        for name in ["face_1.png", "face_256.png", "notes.txt"] {
            assert!(folder.join(name).exists(), "{name}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn links_are_not_followed() {
        use std::os::unix::fs::symlink;
        let temporary = tempfile::tempdir().unwrap();
        let theirs = temporary.path().join("pictures");
        std::fs::create_dir(&theirs).unwrap();
        std::fs::write(theirs.join("face_0.png"), "mine").unwrap();

        // The folder is a link.
        let folder = temporary.path().join("ams_faces");
        symlink(&theirs, &folder).unwrap();
        assert!(remove_from(&folder).is_err());
        // A picture in it is a link.
        std::fs::remove_file(&folder).unwrap();
        std::fs::create_dir(&folder).unwrap();
        symlink(theirs.join("face_0.png"), folder.join("face_0.png")).unwrap();
        assert!(remove_from(&folder).is_err());
        assert_eq!(std::fs::read(theirs.join("face_0.png")).unwrap(), b"mine");
    }

    #[test]
    #[cfg(unix)]
    fn a_folder_of_another_account_is_left_alone() {
        // The root folder belongs to somebody else, unless root runs the tests.
        let root = std::fs::symlink_metadata("/").unwrap();
        let mine = std::fs::symlink_metadata(tempfile::tempdir().unwrap().path()).unwrap();
        assert!(is_own_folder(&mine));
        use std::os::unix::fs::MetadataExt;
        assert_eq!(is_own_folder(&root), root.uid() == mine.uid());
    }
}
