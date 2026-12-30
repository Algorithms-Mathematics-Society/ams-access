use std::{
    fs::File,
    io::{Error, ErrorKind},
    os::{
        fd::AsRawFd,
        unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};
const ALREADY_OPEN: &str =
    "AMS Access is already open on this computer. Use that window, or close it and try again.";
/// On a server that does not say on which computer.
const OPEN_SOMEWHERE: &str =
    "AMS Access is already open with your account. Use that window, or close it and try again.";
const OPEN_ELSEWHERE: &str = "AMS Access is still open on another computer with your account. \
     Close it there, or wait a few minutes and try again. If that does not help, ask your invigilator.";
const NO_LOCKS: &str =
    "AMS Access cannot lock a file in your home folder. Ask your invigilator for help.";
const CANNOT_WRITE: &str = "Check that your home folder is not full and can be written to.";

/// How often the lock in the home folder is asked for while it is not ours.
const AGAIN: Duration = Duration::from_secs(1);

/// The only copy of the app on this computer, for as long as it lives.
pub struct Owner {
    _here: Option<File>,
    _home: Arc<File>,
}

/// Why a lock file is not ours.
enum Refused {
    /// Somebody holds it.
    Busy(File),
    /// This folder has no locks to give.
    NoLocks(File, Error),
    Unusable(String),
}

/// Where the holder of a lock is.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Holder {
    Here,
    Elsewhere,
    /// Counts as here. Only the sentence for the student is another one.
    Unknown,
}

struct Ask {
    take: fn(&File) -> Result<(), Error>,
    holder: fn(&File) -> Holder,
}

fn take(file: &File) -> Result<(), Error> {
    match unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } {
        0 => Ok(()),
        _ => Err(Error::last_os_error()),
    }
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
/// The lock file of `path`, private and our own.
fn open(path: &Path) -> Result<File, String> {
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
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| e.to_string())?;
    let fm = file.metadata().map_err(|e| e.to_string())?;
    if !fm.is_file() || fm.uid() != uid()? || fm.permissions().mode() & 0o077 != 0 {
        return Err("instance lock is not a private owned file".into());
    }
    Ok(file)
}

fn lock(path: &Path, wait: Duration, ask: &Ask) -> Result<File, Refused> {
    let file = open(path).map_err(Refused::Unusable)?;
    let deadline = Instant::now() + wait;
    loop {
        match (ask.take)(&file) {
            Ok(()) => return Ok(file),
            // Only another holder is worth waiting for.
            Err(error) if error.kind() != ErrorKind::WouldBlock => {
                return Err(Refused::NoLocks(file, error));
            }
            Err(_) if Instant::now() >= deadline => return Err(Refused::Busy(file)),
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

/// `/run/user/<number>`, which belongs to this computer and to this account.
/// Not from the environment: it has to be the same folder for every start.
fn folder_of_this_computer() -> Option<PathBuf> {
    let own = uid().ok()?;
    let folder = PathBuf::from(format!("/run/user/{own}"));
    let found = std::fs::symlink_metadata(&folder).ok()?;
    (found.is_dir() && found.uid() == own).then_some(folder)
}

/// Whether somebody on this computer holds or awaits a lock on the file.
fn held_here(locks: &str, inode: u64) -> bool {
    let inode = inode.to_string();
    locks.lines().any(|line| {
        line.split_whitespace()
            .any(|word| word.matches(':').count() == 2 && word.ends_with(&format!(":{inode}")))
    })
}

/// In a home folder on a server the lock counts for every computer that uses
/// it. This one lists only its own, so on NFS a holder it does not list is
/// another computer. Of other servers and disks nothing is taken for granted.
fn holder(file: &File) -> Holder {
    const NFS: u32 = 0x6969;
    let mut system: libc::statfs = unsafe { std::mem::zeroed() };
    let known = unsafe { libc::fstatfs(file.as_raw_fd(), &mut system) } == 0;
    let Ok(inode) = file.metadata().map(|found| found.ino()) else {
        return Holder::Unknown;
    };
    // Twice: the server grants a lock a moment before this computer lists it.
    for look in 0..2 {
        std::thread::sleep(Duration::from_millis(300 * look));
        match std::fs::read_to_string("/proc/locks") {
            Ok(locks) if held_here(&locks, inode) => return Holder::Here,
            Ok(_) if known && system.f_type as u32 == NFS => {}
            _ => return Holder::Unknown,
        }
    }
    Holder::Elsewhere
}

/// One copy for each computer, by the lock in its own folder. The one in the home
/// folder is what earlier versions know, so it is taken as well: only when
/// another computer holds it, or a server gives no locks, it is not waited for.
fn acquire_in(
    here: Option<&Path>,
    home: &Path,
    wait: Duration,
    ask: &Ask,
) -> Result<Owner, String> {
    let begun = Instant::now();
    let here = match here.map(|folder| lock(&folder.join("ams-access/instance.lock"), wait, ask)) {
        Some(Ok(file)) => Some(file),
        Some(Err(Refused::Busy(_))) => return Err(ALREADY_OPEN.into()),
        None | Some(Err(_)) => None,
    };
    let home = match lock(home, wait.saturating_sub(begun.elapsed()), ask) {
        Ok(file) => Arc::new(file),
        Err(Refused::Busy(file)) => match (ask.holder)(&file) {
            Holder::Here => return Err(ALREADY_OPEN.into()),
            Holder::Unknown => return Err(OPEN_SOMEWHERE.into()),
            Holder::Elsewhere if here.is_none() => return Err(OPEN_ELSEWHERE.into()),
            Holder::Elsewhere => take_when_free(file, ask.take),
        },
        Err(Refused::NoLocks(file, _)) if here.is_some() => take_when_free(file, ask.take),
        Err(Refused::NoLocks(_, error)) => return Err(format!("{NO_LOCKS}\n\n{error}")),
        Err(Refused::Unusable(error)) => return Err(format!("{CANNOT_WRITE}\n\n{error}")),
    };
    Ok(Owner {
        _here: here,
        _home: home,
    })
}

/// So that an earlier version does not start beside this one later on.
fn take_when_free(file: File, take: fn(&File) -> Result<(), Error>) -> Arc<File> {
    let file = Arc::new(file);
    let waiting = Arc::downgrade(&file);
    std::thread::spawn(move || {
        // Ends with the owner.
        while let Some(file) = waiting.upgrade() {
            if take(&file).is_ok() {
                break;
            }
            drop(file);
            std::thread::sleep(AGAIN);
        }
    });
    file
}

/// Take the single-instance lock, or say to the student why not, waiting at
/// most `wait` for another process to give it up. A relaunched app waits for the one that started it.
pub fn acquire(wait: Duration) -> Result<Owner, String> {
    let ask = Ask { take, holder };
    let home = state_root()?.join("ams-access/instance.lock");
    acquire_in(folder_of_this_computer().as_deref(), &home, wait, &ask)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As 6.3.0 takes it: only the lock in the home folder.
    fn acquire_at(path: &Path, wait: Duration) -> Result<Owner, String> {
        let ask = Ask { take, holder };
        acquire_in(None, path, wait, &ask)
    }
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

    /// A computer with its own folder and the home folder it may share with others.
    struct Computer {
        here: PathBuf,
        home: PathBuf,
    }
    impl Computer {
        fn new() -> Self {
            let root = p().parent().unwrap().to_owned();
            std::fs::create_dir_all(root.join("run")).unwrap();
            Self {
                here: root.join("run"),
                home: root.join("home/ams-access/instance.lock"),
            }
        }
        /// The next desk: the same home folder, another folder of its own.
        fn beside(&self, name: &str) -> Self {
            let here = self.here.with_file_name(name);
            std::fs::create_dir_all(&here).unwrap();
            Self {
                here,
                home: self.home.clone(),
            }
        }
        /// `elsewhere`: what this computer finds out about a home lock that is taken.
        fn start(&self, elsewhere: bool) -> Result<Owner, String> {
            self.start_with(elsewhere, take)
        }
        fn start_with(
            &self,
            elsewhere: bool,
            take: fn(&File) -> Result<(), Error>,
        ) -> Result<Owner, String> {
            let ask = Ask {
                take,
                holder: if elsewhere {
                    |_| Holder::Elsewhere
                } else {
                    |_| Holder::Unknown
                },
            };
            acquire_in(Some(&self.here), &self.home, Duration::ZERO, &ask)
        }
    }
    impl Drop for Computer {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(self.here.parent().unwrap());
        }
    }

    fn no_lock_service(file: &File) -> Result<(), Error> {
        // Only the home folder is on the server.
        if std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))?
            .to_string_lossy()
            .contains("/home/ams-access/")
        {
            return Err(Error::from_raw_os_error(libc::ENOLCK));
        }
        take(file)
    }

    #[test]
    fn a_lock_held_by_another_computer_does_not_stop_this_one() {
        let first = Computer::new();
        let next = first.beside("next");
        let frozen = first.start(false).unwrap();
        let running = next.start(true).unwrap();
        // Still only one copy on each of them.
        for elsewhere in [true, false] {
            assert!(first.start(elsewhere).is_err());
            assert!(next.start(elsewhere).is_err());
        }
        drop(running);
        assert!(next.start(true).is_ok());
        drop(frozen);
    }

    /// 6.3.0 knows only the lock in the home folder.
    #[test]
    fn an_earlier_version_and_this_one_never_run_side_by_side() {
        let computer = Computer::new();
        let old = acquire_at(&computer.home, Duration::ZERO).unwrap();
        assert!(computer.start(false).is_err());
        drop(old);
        let new = computer.start(false).unwrap();
        assert!(acquire_at(&computer.home, Duration::ZERO).is_err());
        drop(new);
        assert!(acquire_at(&computer.home, Duration::ZERO).is_ok());
    }

    /// Also when the other computer lets go of the home folder later on.
    #[test]
    fn the_lock_in_the_home_folder_is_taken_once_it_is_free() {
        let first = Computer::new();
        let next = first.beside("next");
        let frozen = first.start(false).unwrap();
        let running = next.start(true).unwrap();
        drop(frozen);
        let end = Instant::now() + Duration::from_secs(10);
        loop {
            // Asked with a lock of our own, which is given back at once.
            if acquire_at(&first.home, Duration::ZERO).is_err() {
                break;
            }
            assert!(Instant::now() < end, "nobody took it");
            std::thread::sleep(Duration::from_millis(100));
        }
        drop(running);
        assert!(acquire_at(&first.home, Duration::from_secs(5)).is_ok());
    }

    #[test]
    fn a_home_folder_without_a_lock_service_keeps_nobody_out() {
        let computer = Computer::new();
        let running = computer.start_with(false, no_lock_service).unwrap();
        assert!(computer.start_with(false, no_lock_service).is_err());
        drop(running);
        assert!(computer.start_with(false, no_lock_service).is_ok());
    }

    /// Without a folder of the computer everything is as it was.
    #[test]
    fn without_the_folder_of_the_computer_the_home_folder_decides() {
        let computer = Computer::new();
        let ask = Ask {
            take,
            holder: |_| Holder::Elsewhere,
        };
        for here in [None, Some(Path::new("/proc/no-such-folder"))] {
            let old = acquire_at(&computer.home, Duration::ZERO).unwrap();
            assert!(acquire_in(here, &computer.home, Duration::ZERO, &ask).is_err());
            drop(old);
            assert!(acquire_in(here, &computer.home, Duration::ZERO, &ask).is_ok());
        }
    }

    #[test]
    fn the_start_says_why_and_what_to_do() {
        let computer = Computer::new();
        let told = |here: Option<&Path>, ask: Ask| {
            let result = acquire_in(here, &computer.home, Duration::ZERO, &ask);
            result.map(drop).unwrap_err()
        };
        let asked = |holder: fn(&File) -> Holder| Ask { take, holder };
        let running = computer.start(false).unwrap();
        let own = Some(computer.here.as_path());
        assert_eq!(told(own, asked(|_| Holder::Unknown)), ALREADY_OPEN);
        assert_eq!(told(None, asked(|_| Holder::Here)), ALREADY_OPEN);
        // It may be at another desk.
        assert_eq!(told(None, asked(|_| Holder::Unknown)), OPEN_SOMEWHERE);
        // Without a folder of its own this computer has to wait for the other.
        assert_eq!(told(None, asked(|_| Holder::Elsewhere)), OPEN_ELSEWHERE);
        drop(running);
        let ask = Ask {
            take: no_lock_service,
            holder: |_| Holder::Here,
        };
        let text = told(None, ask);
        assert!(!text.contains("open"), "{text}");
        assert!(text.starts_with(NO_LOCKS), "{text}");
        assert!(text.contains("os error 37"), "{text}");
    }

    #[test]
    fn a_lock_of_this_computer_is_never_taken_for_one_of_another() {
        let path = p();
        let held = acquire_at(&path, Duration::ZERO).unwrap();
        let locks = std::fs::read_to_string("/proc/locks").unwrap();
        let held = held._home;
        let inode = held.metadata().unwrap().ino();
        assert!(held_here(&locks, inode), "{inode} is not in {locks}");
        assert_eq!(holder(&held), Holder::Here);
        // Nobody holds it, and nobody says so of another computer: this is no server.
        drop(held);
        let free = open(&path).unwrap();
        assert_eq!(holder(&free), Holder::Unknown);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();

        let waiting = "1: FLOCK  ADVISORY  WRITE 71 00:2b:900 0 EOF\n\
                       1: -> FLOCK  ADVISORY  WRITE 72 00:2b:901 0 EOF\n\
                       2: POSIX  ADVISORY  WRITE 73 fd:01:902 0 EOF\n";
        for inode in [900, 901, 902] {
            assert!(held_here(waiting, inode), "{inode}");
        }
        assert!(!held_here(waiting, 90));
        assert!(!held_here("", 900));
    }
}
