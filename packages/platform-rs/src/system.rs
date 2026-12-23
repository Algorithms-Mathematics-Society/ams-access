//! Read-only facts about this computer that the in-app updater needs before it
//! changes anything: free space, write access and the system version.
use std::path::Path;

/// Bytes this person may still write on the volume that holds `path`.
/// `None` when the system does not say.
#[cfg(unix)]
pub fn free_space(path: &Path) -> Option<u64> {
    let path = c_path(path)?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: a valid C string and a buffer of the right type, read only after
    // the call reports success.
    let stats = unsafe {
        if libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) != 0 {
            return None;
        }
        stats.assume_init()
    };
    // The field types differ between systems; both fit.
    #[allow(clippy::unnecessary_cast)]
    Some((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

/// Bytes this person may still write on the volume that holds the folder `path`.
/// `None` when the system does not say.
#[cfg(windows)]
pub fn free_space(path: &Path) -> Option<u64> {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut free = 0u64;
    unsafe { GetDiskFreeSpaceExW(&HSTRING::from(path), Some(&mut free), None, None) }
        .ok()
        .map(|()| free)
}

/// Whether this person may change `path` (for a folder: also add and remove
/// what is inside it). Asks the system and changes nothing.
#[cfg(unix)]
pub fn may_change(path: &Path) -> bool {
    let mode = if path.is_dir() {
        libc::W_OK | libc::X_OK
    } else {
        libc::W_OK
    };
    c_path(path).is_some_and(|path| unsafe { libc::access(path.as_ptr(), mode) } == 0)
}

#[cfg(unix)]
fn c_path(path: &Path) -> Option<std::ffi::CString> {
    use std::os::unix::ffi::OsStrExt;
    std::ffi::CString::new(path.as_os_str().as_bytes()).ok()
}

/// The name `latest.json` uses for what [`system_version`] returns.
pub const SYSTEM_KIND: &str = if cfg!(windows) {
    "windows"
} else if cfg!(target_os = "macos") {
    "macos"
} else {
    "glibc"
};

/// This system's version as text: Windows 10.0.19045, macOS 14.5, or the
/// version of the C library on Linux, which decides whether an AppImage starts.
pub fn system_version() -> Option<String> {
    #[cfg(windows)]
    {
        use windows::Win32::System::SystemInformation::OSVERSIONINFOW;
        // GetVersionEx answers with an old version unless the manifest names
        // newer ones. This call always tells the truth.
        #[link(name = "ntdll", kind = "raw-dylib")]
        extern "system" {
            fn RtlGetVersion(info: *mut OSVERSIONINFOW) -> i32;
        }
        let mut info = OSVERSIONINFOW {
            dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32,
            ..Default::default()
        };
        (unsafe { RtlGetVersion(&mut info) } == 0).then(|| {
            format!(
                "{}.{}.{}",
                info.dwMajorVersion, info.dwMinorVersion, info.dwBuildNumber
            )
        })
    }
    #[cfg(target_os = "macos")]
    {
        use crate::process_runner::CommandDeadlineExt;
        std::process::Command::new("/usr/bin/sw_vers")
            .arg("-productVersion")
            // A process started for compatibility could be told 10.16.
            .env("SYSTEM_VERSION_COMPAT", "0")
            .bounded_output()
            .ok()
            .filter(|output| output.status.success())
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .filter(|version| !version.is_empty())
    }
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        // SAFETY: returns a static C string.
        unsafe { std::ffi::CStr::from_ptr(libc::gnu_get_libc_version()) }
            .to_str()
            .ok()
            .map(str::to_owned)
    }
    #[cfg(not(any(
        windows,
        target_os = "macos",
        all(target_os = "linux", target_env = "gnu")
    )))]
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn folder(name: &str) -> std::path::PathBuf {
        let folder = std::env::temp_dir().join(format!("ams-system-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&folder);
        std::fs::create_dir(&folder).unwrap();
        folder
    }

    #[test]
    fn free_space_is_known_for_a_folder_and_not_for_a_missing_one() {
        assert!(free_space(&std::env::temp_dir()).unwrap() > 0);
        assert_eq!(free_space(Path::new("/no/such/folder")), None);
    }

    #[test]
    fn write_access_is_reported_without_changing_anything() {
        use std::os::unix::fs::PermissionsExt;
        let folder = folder("access");
        assert!(may_change(&folder));
        assert!(!may_change(&folder.join("missing")));
        // The superuser may write everywhere, so the refusal cannot be seen.
        if unsafe { libc::geteuid() } != 0 {
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o555)).unwrap();
            assert!(!may_change(&folder));
            std::fs::set_permissions(&folder, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn the_system_version_starts_with_two_numbers() {
        let version = system_version().unwrap();
        let mut parts = version.split('.').map(|part| part.parse::<u32>());
        assert!(matches!(parts.next(), Some(Ok(_))), "{version}");
        assert!(matches!(parts.next(), Some(Ok(_))), "{version}");
    }
}
