//! Starts an AppImage again as if the person had opened it.
//!
//! An AppImage is a file system that its start program mounts, and everything
//! that start program leaves in this process still belongs to the version that
//! is running now:
//!
//! - an open pipe. The old file system stays mounted for as long as any program
//!   holds it, and a program started from here inherits it.
//! - the environment. Program, library, schema and plugin folders inside the
//!   mounted file system come first in it.
//! - the working directory, a folder inside it.
//!
//! Tauri's own restart passes all of that on. After an update the new version
//! would then run on top of the old one: the old file system would stay, its
//! deleted file with it, and whatever the new version no longer brings along
//! would be found in the old one. Packages of the system leave nothing like it
//! behind, so for them Tauri's restart is right.
use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::linux_wasm_interpreter::SETTINGS as WASM_SETTINGS;

static REQUESTED: AtomicBool = AtomicBool::new(false);

/// Always replaced by the start program or by us (`linux_display_backend`, and
/// `WASM_SETTINGS`), so the value is never one the person chose.
const OURS: [&str; 8] = [
    "APPDIR",
    "APPIMAGE",
    "ARGV0",
    "OWD",
    "GDK_BACKEND",
    "GST_REGISTRY_REUSE_PLUGIN_SCANNER",
    "GTK_THEME",
    "PYTHONDONTWRITEBYTECODE",
];

/// The start script adds this folder of the system after its own.
const DATA_FOLDERS: (&str, &[u8]) = ("XDG_DATA_DIRS", b"/usr/share");

/// Without FUSE an AppImage cannot be mounted. Its start program can unpack it
/// into a folder of this name instead, when it is asked to: by an argument that
/// it keeps to itself, or by the variable.
const UNPACKED: (&str, &str) = ("appimage_extracted_", "APPIMAGE_EXTRACT_AND_RUN");

/// The next end of the app is followed by a new start.
pub(crate) fn request() {
    REQUESTED.store(true, Ordering::SeqCst);
}

/// To be called when everything else has been shut down. Returns when no restart
/// was requested or this is no AppImage, and then Tauri goes on.
pub(crate) fn run_if_requested(app: &tauri::AppHandle) {
    if !REQUESTED.load(Ordering::SeqCst) {
        return;
    }
    let Some(image) = Image::running() else {
        return;
    };
    app.cleanup_before_exit();
    keep_open_files_here();
    let started = image
        .command(std::env::vars_os(), std::env::args_os().skip(1))
        .spawn();
    if let Err(error) = started {
        eprintln!("AMS Access could not start again: {error}");
    }
    std::process::exit(0);
}

/// The AppImage this program was started from.
struct Image {
    file: PathBuf,
    /// Where it is mounted, in every spelling the environment may have.
    mounted: Vec<PathBuf>,
}

impl Image {
    fn running() -> Option<Self> {
        let variable = |name| std::env::var_os(name).map(PathBuf::from);
        let program = std::env::current_exe().ok()?;
        Self::of(variable("APPIMAGE")?, variable("APPDIR")?, &program)
    }

    /// Every program started from inside an AppImage has these variables, so
    /// our program must be in that folder.
    fn of(file: PathBuf, mounted: PathBuf, program: &Path) -> Option<Self> {
        let mounted: Vec<_> = std::iter::once(mounted.clone())
            .chain(mounted.canonicalize().ok())
            .filter(|folder| folder.is_absolute() && folder.parent().is_some())
            .collect();
        let ours = mounted.iter().any(|folder| program.starts_with(folder));
        ours.then_some(Self { file, mounted })
    }

    fn command(
        &self,
        environment: impl IntoIterator<Item = (OsString, OsString)>,
        arguments: impl IntoIterator<Item = OsString>,
    ) -> Command {
        let mut started_in = None;
        let mut clean = Vec::new();
        for (name, value) in environment {
            if name == "OWD" {
                started_in = Some(PathBuf::from(&value));
            }
            if let Some(value) = self.before(&name, value) {
                clean.push((name, value));
            }
        }
        let folder = started_in
            .filter(|folder| !self.contains(folder) && std::fs::read_dir(folder).is_ok())
            .unwrap_or_else(|| "/".into());
        let mut command = Command::new(&self.file);
        command
            .args(arguments)
            .env_clear()
            .envs(clean)
            .current_dir(folder);
        if self.unpacked() {
            command.env(UNPACKED.1, "1");
        }
        command
    }

    /// Whether this start did without a mount. The next one has to as well.
    fn unpacked(&self) -> bool {
        self.mounted.iter().any(|folder| {
            folder
                .file_name()
                .is_some_and(|name| name.as_bytes().starts_with(UNPACKED.0.as_bytes()))
        })
    }

    /// What a variable was before the AppImage started. `None`: not set.
    fn before(&self, name: &OsStr, value: OsString) -> Option<OsString> {
        if OURS.iter().chain(&WASM_SETTINGS).any(|ours| name == *ours) {
            return None;
        }
        let entries: Vec<_> = value.as_bytes().split(|byte| *byte == b':').collect();
        let mut kept: Vec<_> = entries
            .iter()
            .copied()
            .filter(|entry| !self.contains(Path::new(OsStr::from_bytes(entry))))
            .collect();
        if kept.len() == entries.len() {
            return Some(value);
        }
        if name == DATA_FOLDERS.0 && kept.first() == Some(&DATA_FOLDERS.1) {
            kept.remove(0);
        }
        let before = kept.join(&b':');
        (!before.is_empty()).then(|| OsString::from_vec(before))
    }

    fn contains(&self, path: &Path) -> bool {
        self.mounted.iter().any(|folder| path.starts_with(folder))
    }
}

/// No open file but the three standard ones is passed on to the next program.
/// The one that matters keeps the old file system mounted.
fn keep_open_files_here() {
    let Ok(open) = std::fs::read_dir("/proc/self/fd") else {
        return;
    };
    for number in open.flatten().filter_map(|file| {
        let number: i32 = file.file_name().to_str()?.parse().ok()?;
        (number > 2).then_some(number)
    }) {
        // SAFETY: changes one flag of a number. If it is not open any more the
        // call fails, which is what we want.
        unsafe { libc::fcntl(number, libc::F_SETFD, libc::FD_CLOEXEC) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const MOUNT: &str = "/tmp/.mount_AMS AcJbGHON";

    fn image() -> Image {
        Image::of(
            "/home/x/AMS Access.AppImage".into(),
            MOUNT.into(),
            &Path::new(MOUNT).join("usr/bin/ams-access"),
        )
        .unwrap()
    }

    /// What the start program and its scripts make of an environment, as seen
    /// in the real package. `{}` is the folder it is mounted on.
    fn started_with(environment: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        let mut all: BTreeMap<String, String> = environment
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect();
        for (name, prefix) in [
            ("PATH", "{}/usr/bin/:{}/usr/sbin/:{}/bin/:"),
            ("LD_LIBRARY_PATH", "{}/usr/lib/:{}/lib/x86_64-linux-gnu/:"),
            ("XDG_DATA_DIRS", "{}/usr/share/:{}/usr/share:/usr/share:"),
            ("PYTHONPATH", "{}/usr/share/pyshared/:"),
            ("PERLLIB", "{}/usr/share/perl5/:{}/usr/lib/perl5/:"),
            ("QT_PLUGIN_PATH", "{}/usr/lib/qt5/plugins/:"),
            ("GST_PLUGIN_SYSTEM_PATH", "{}/usr/lib/gstreamer:"),
        ] {
            let old = all.get(name).cloned().unwrap_or_default();
            all.insert(name.into(), prefix.replace("{}", MOUNT) + &old);
        }
        for (name, value) in [
            ("APPDIR", "{}"),
            ("APPIMAGE", "/home/x/AMS Access.AppImage"),
            ("ARGV0", "./AMS Access.AppImage"),
            ("OWD", "/"),
            ("GDK_BACKEND", "x11"),
            ("GIO_MODULE_DIR", "{}//usr/lib/gio/modules"),
            ("GSETTINGS_SCHEMA_DIR", "{}/usr/share/s/:{}//usr/share/s"),
            ("GST_REGISTRY_REUSE_PLUGIN_SCANNER", "no"),
            ("GTK_THEME", "Adwaita:light"),
            ("PYTHONDONTWRITEBYTECODE", "1"),
            ("PYTHONHOME", "{}/usr/"),
        ] {
            all.insert(name.into(), value.replace("{}", MOUNT));
        }
        all.into_iter()
            .map(|(name, value)| (name.into(), value.into()))
            .collect()
    }

    fn passed_on(command: &Command) -> Vec<(&str, &str)> {
        command
            .get_envs()
            .map(|(name, value)| (name.to_str().unwrap(), value.unwrap().to_str().unwrap()))
            .collect()
    }

    #[test]
    fn the_next_start_gets_the_environment_this_one_got() {
        let few = [("HOME", "/home/x"), ("PATH", "/usr/local/bin:/usr/bin")];
        let many = [
            ("AMS_ACCESS_RELAUNCHED", "1"),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
            ("LD_LIBRARY_PATH", "/opt/cuda/lib::/opt/other"),
            ("PATH", "/tmp/.mount_Editor12/bin:/usr/bin"),
            (
                "XDG_DATA_DIRS",
                "/usr/share/ubuntu:/usr/share:/var/lib/snapd",
            ),
        ];
        for before in [&few[..], &many[..]] {
            let command = image().command(started_with(before), []);
            assert_eq!(passed_on(&command), before);
        }
    }

    #[test]
    fn it_starts_the_file_where_the_person_did_with_the_same_arguments() {
        let home = tempfile::tempdir().unwrap();
        let start = |folder: &Path| {
            let environment = [("OWD".into(), folder.into())];
            image().command(environment, ["--flag".into()])
        };
        let command = start(home.path());
        assert_eq!(command.get_program(), "/home/x/AMS Access.AppImage");
        assert_eq!(command.get_args().collect::<Vec<_>>(), ["--flag"]);
        assert_eq!(command.get_current_dir(), Some(home.path()));
        // Gone since then, or inside the old version: still a start.
        for folder in [&home.path().join("gone"), &Path::new(MOUNT).join("usr")] {
            assert_eq!(start(folder).get_current_dir(), Some(Path::new("/")));
        }
    }

    #[test]
    fn a_computer_without_fuse_can_start_it_again() {
        // The argument that asked for it does not reach the app.
        let folder = Path::new("/tmp/appimage_extracted_6e2c2eef");
        let unpacked = Image::of(
            "/home/x/AMS Access.AppImage".into(),
            folder.into(),
            &folder.join("usr/bin/ams-access"),
        )
        .unwrap();
        let environment = || [("HOME".into(), "/home/x".into())];
        assert_eq!(
            passed_on(&unpacked.command(environment(), [])),
            [("APPIMAGE_EXTRACT_AND_RUN", "1"), ("HOME", "/home/x")]
        );
        assert_eq!(
            passed_on(&image().command(environment(), [])),
            [("HOME", "/home/x")]
        );
    }

    #[test]
    fn only_a_program_inside_the_appimage_is_one() {
        let of = |mounted: &str, program: &str| {
            Image::of("/x.AppImage".into(), mounted.into(), Path::new(program)).is_some()
        };
        assert!(of(MOUNT, &format!("{MOUNT}/usr/bin/ams-access")));
        // The installed package, opened from a program that is an AppImage.
        assert!(!of(MOUNT, "/usr/bin/ams-access"));
        assert!(!of("/", "/usr/bin/ams-access"));
        assert!(!of("", "/usr/bin/ams-access"));
    }

    #[test]
    fn a_program_started_next_inherits_no_open_file() {
        let mut ends = [0; 2];
        // SAFETY: `ends` has room for the two numbers. Without a flag, as the
        // start program of an AppImage leaves its pipe.
        assert_eq!(unsafe { libc::pipe(ends.as_mut_ptr()) }, 0);
        let inherited = || {
            let test = format!("[ -e /proc/self/fd/{} ]", ends[0]);
            let shell = Command::new("sh").args(["-c", &test]).status();
            shell.unwrap().success()
        };
        assert!(inherited(), "this test shows nothing");
        keep_open_files_here();
        assert!(!inherited());
        for end in ends {
            // SAFETY: ours, and used by nobody else.
            unsafe { libc::close(end) };
        }
    }
}
