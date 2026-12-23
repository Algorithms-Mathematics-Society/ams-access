use std::{
    fs::File,
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
const LOCK_EX: i32 = 2;
const LOCK_NB: i32 = 4;
const O_NOFOLLOW: i32 = 0x20000;
unsafe extern "C" {
    fn flock(fd: i32, operation: i32) -> i32;
}
fn uid() -> Result<u32, String> {
    std::fs::metadata("/proc/self")
        .map(|m| m.uid())
        .map_err(|e| e.to_string())
}
fn state_root() -> Result<PathBuf, String> {
    std::env::var_os("XDG_STATE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .map(|p| p.join(".local/state"))
        })
        .filter(|p| p.is_absolute())
        .ok_or("no absolute per-user state directory".into())
}
fn acquire_at(path: &Path, wait: Duration) -> Result<File, String> {
    let dir = path.parent().ok_or("lock path has no parent")?;
    let state_parent = dir
        .parent()
        .ok_or("instance-lock directory has no parent")?;
    std::fs::create_dir_all(state_parent)
        .map_err(|error| format!("cannot create state directory hierarchy: {error}"))?;
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.to_string()),
    }
    let mut dm = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
    if !dm.is_dir() || dm.uid() != uid()? {
        return Err("instance-lock directory is not owned by this user".into());
    }
    if dm.permissions().mode() & 0o077 != 0 {
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("cannot make instance-lock directory private: {e}"))?;
        dm = std::fs::symlink_metadata(dir).map_err(|e| e.to_string())?;
        if !dm.is_dir() || dm.uid() != uid()? || dm.permissions().mode() & 0o077 != 0 {
            return Err("instance-lock directory could not be made private".into());
        }
    }
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(O_NOFOLLOW)
        .open(path)
        .map_err(|e| e.to_string())?;
    let fm = file.metadata().map_err(|e| e.to_string())?;
    if !fm.is_file() || fm.uid() != uid()? || fm.permissions().mode() & 0o077 != 0 {
        return Err("instance lock is not a private owned file".into());
    }
    let deadline = Instant::now() + wait;
    while unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) } != 0 {
        let error = std::io::Error::last_os_error();
        // Only another holder is worth waiting for. Any other error is final.
        if error.kind() != std::io::ErrorKind::WouldBlock || Instant::now() >= deadline {
            return Err(format!(
                "another AMS Access instance is already running: {error}"
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    Ok(file)
}
/// Take the single-instance lock, waiting at most `wait` for another process
/// to give it up. A relaunched app waits for the one that started it.
pub fn acquire(wait: Duration) -> Result<File, String> {
    acquire_at(&state_root()?.join("ams-access/instance.lock"), wait)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn p() -> PathBuf {
        std::env::temp_dir()
            .join(format!(
                "ams-instance-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ))
            .join("lock")
    }
    #[test]
    fn second_owner_rejected_then_reacquires() {
        let p = p();
        let a = acquire_at(&p, Duration::ZERO).unwrap();
        assert!(acquire_at(&p, Duration::ZERO).is_err());
        drop(a);
        assert!(acquire_at(&p, Duration::ZERO).is_ok());
        std::fs::remove_dir_all(p.parent().unwrap()).unwrap();
    }
    #[test]
    fn a_relaunched_process_waits_for_the_old_one_and_not_for_ever() {
        let path = p();
        let old = acquire_at(&path, Duration::ZERO).unwrap();
        let started = Instant::now();
        assert!(acquire_at(&path, Duration::from_millis(200)).is_err());
        assert!(started.elapsed() >= Duration::from_millis(200));
        assert!(started.elapsed() < Duration::from_secs(5));
        let exit = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            drop(old);
        });
        assert!(acquire_at(&path, Duration::from_secs(10)).is_ok());
        exit.join().unwrap();
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn missing_nested_state_parents_are_created() {
        let root = p();
        let path = root
            .parent()
            .unwrap()
            .join("missing/state/ams-access/instance.lock");
        assert!(acquire_at(&path, Duration::ZERO).is_ok());
        assert!(path.exists());
        std::fs::remove_dir_all(root.parent().unwrap()).unwrap();
    }

    #[test]
    fn owned_public_state_directory_is_tightened() {
        let path = p();
        std::fs::DirBuilder::new()
            .mode(0o755)
            .create(path.parent().unwrap())
            .unwrap();
        let _guard = acquire_at(&path, Duration::ZERO).unwrap();
        assert_eq!(
            std::fs::metadata(path.parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn symlink_and_public_lock_objects_are_rejected() {
        use std::os::unix::fs::symlink;
        let path = p();
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(path.parent().unwrap())
            .unwrap();
        let target = path.parent().unwrap().join("target");
        std::fs::write(&target, b"outside").unwrap();
        symlink(&target, &path).unwrap();
        assert!(acquire_at(&path, Duration::ZERO).is_err());
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, b"public").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(acquire_at(&path, Duration::ZERO).is_err());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn stale_file_is_reused_without_unlink() {
        let p = p();
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(p.parent().unwrap())
            .unwrap();
        std::fs::write(&p, b"stale").unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600)).unwrap();
        let before = std::fs::metadata(&p).unwrap().ino();
        let _g = acquire_at(&p, Duration::ZERO).unwrap();
        assert_eq!(before, std::fs::metadata(&p).unwrap().ino());
        std::fs::remove_dir_all(p.parent().unwrap()).unwrap();
    }
}
