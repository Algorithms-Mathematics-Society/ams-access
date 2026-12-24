//! The lock that orders the app, its watchdog and a second copy when they put
//! desktop settings back.

use std::fs::File;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

/// The lock at `path`, dropped with the file. `None` when it cannot be opened,
/// or when another process still holds it after `limit`: the way out of an exam
/// must not wait for ever behind a process that hangs or was stopped.
pub(super) fn acquire(path: &Path, limit: Duration) -> Option<File> {
    extern "C" {
        fn flock(fd: i32, operation: i32) -> i32;
    }
    const LOCK_EX: i32 = 2;
    const LOCK_NB: i32 = 4;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .open(path)
        .ok()?;
    let deadline = Instant::now() + limit;
    while unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) } != 0 {
        let error = std::io::Error::last_os_error().kind();
        let held = matches!(
            error,
            std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
        );
        if !held || Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    Some(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_lock_another_process_never_gives_back_is_not_waited_for_without_end() {
        let dir = std::env::temp_dir().join(format!("ams-state-lock-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(".lockdown.lock");
        // A second open file is a second owner, as in another process.
        let held = acquire(&path, Duration::ZERO).expect("nobody holds it yet");
        let started = Instant::now();
        assert!(acquire(&path, Duration::from_millis(100)).is_none());
        assert!(started.elapsed() >= Duration::from_millis(100));

        // And one that is given back in time is taken over.
        let waiting = {
            let path = path.clone();
            std::thread::spawn(move || acquire(&path, Duration::from_secs(20)).is_some())
        };
        std::thread::sleep(Duration::from_millis(60));
        drop(held);
        assert!(waiting.join().unwrap());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
