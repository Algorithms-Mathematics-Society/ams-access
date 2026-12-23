//! What this copy of the app is, and whether it can be replaced here.
use super::manifest::MinimumSystem;
use super::status::{Kind, Reason};
use super::version::system_satisfies;
use platform_rs::system;
use std::path::{Path, PathBuf};
use tauri::utils::config::BundleType;

/// An installed copy that may replace itself.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Installed {
    pub kind: Kind,
    /// What an update replaces: the AppImage, the `.app` folder, or on Windows
    /// the folder of the program.
    pub place: PathBuf,
}

/// Decided from the build and the place it runs from, without the network.
/// Everything not positively known to be one of our four packages is refused.
pub(crate) fn this_copy() -> Option<Installed> {
    let developer_build = cfg!(debug_assertions) && super::test_build::TEST_BUILD.is_none();
    if developer_build || managed_elsewhere() {
        return None;
    }
    let kind = kind_of(tauri::utils::platform::bundle_type()?)?;
    let program = std::env::current_exe().ok()?;
    let place = match kind {
        Kind::AppImage => {
            let variable = |name| std::env::var_os(name).map(PathBuf::from);
            app_image(&variable("APPIMAGE")?, &variable("APPDIR")?, &program)?
        }
        Kind::App => app_bundle(&program)?,
        Kind::Nsis | Kind::Msi => program.parent()?.to_owned(),
    };
    Some(Installed { kind, place })
}

/// The Store replaces its own packages. The supervised build is installed and
/// updated by the people who run the room.
#[cfg(windows)]
fn managed_elsewhere() -> bool {
    crate::WANTS_FIREWALL || platform_rs::windows::is_packaged()
}
#[cfg(not(windows))]
fn managed_elsewhere() -> bool {
    false
}

/// deb and rpm belong to the system's package manager.
fn kind_of(bundle: BundleType) -> Option<Kind> {
    let kind = match bundle {
        BundleType::Nsis => Kind::Nsis,
        BundleType::Msi => Kind::Msi,
        BundleType::App => Kind::App,
        BundleType::AppImage => Kind::AppImage,
        _ => return None,
    };
    kind.belongs_here().then_some(kind)
}

/// The AppImage file we were started from. Its runtime sets both variables, and
/// passes them on to every program started from inside it, so our program must
/// be the one in that folder.
fn app_image(file: &Path, mounted: &Path, program: &Path) -> Option<PathBuf> {
    let started_from_it = mounted.is_absolute() && program.starts_with(mounted);
    // A link would be replaced instead of the file it leads to.
    let file = file.canonicalize().ok()?;
    (started_from_it && file.is_file()).then_some(file)
}

/// `X.app` for a program at `X.app/Contents/MacOS/name`.
fn app_bundle(program: &Path) -> Option<PathBuf> {
    let programs = program.parent()?;
    let bundle = programs.parent()?.parent()?;
    (programs.ends_with("Contents/MacOS") && bundle.extension()? == "app")
        .then(|| bundle.to_owned())
}

impl Installed {
    /// Whether this person may replace this copy. Windows asks for permission
    /// itself. Elsewhere we never do: no means the download page.
    pub fn check_writable(&self) -> Result<(), Reason> {
        #[cfg(unix)]
        {
            let folder = self.place.parent().ok_or(Reason::NotWritable)?;
            if !system::may_change(&self.place) || !system::may_change(folder) {
                return Err(Reason::NotWritable);
            }
        }
        Ok(())
    }

    /// Room for the package itself, for what is unpacked from it, and for the
    /// old app, which stays until the new one is in place.
    pub fn check_space(&self, package: u64) -> Result<(), Reason> {
        let needed = package.saturating_mul(match self.kind {
            Kind::AppImage => 2,
            // Compressed, and on the Mac unpacked twice: to check and to install.
            Kind::Nsis | Kind::Msi | Kind::App => 8,
        });
        let volume = match self.kind {
            Kind::AppImage | Kind::App => self.place.parent().unwrap_or(&self.place),
            Kind::Nsis | Kind::Msi => &self.place,
        };
        for folder in [volume, &std::env::temp_dir()] {
            // Unknown is not "none": running out leaves the old app in place.
            if system::free_space(folder).is_some_and(|free| free < needed) {
                return Err(Reason::NoSpace);
            }
        }
        Ok(())
    }
}

/// Whether the new version starts on this system. When in doubt it does not:
/// a program that cannot start is worse than an old one.
pub(crate) fn check_system(minimum: &MinimumSystem) -> Result<(), Reason> {
    if minimum.kind != system::SYSTEM_KIND {
        return Err(Reason::BadFile);
    }
    let running = system::system_version().ok_or(Reason::SystemTooOld)?;
    match system_satisfies(&running, &minimum.version) {
        Some(true) => Ok(()),
        Some(false) => Err(Reason::SystemTooOld),
        None => Err(Reason::BadFile),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_developer_build_is_no_installed_copy() {
        #[cfg(not(feature = "updater-test-server"))]
        assert_eq!(this_copy(), None);
    }

    #[test]
    fn only_our_four_packages_replace_themselves_and_only_on_their_system() {
        for bundle in [BundleType::Deb, BundleType::Rpm, BundleType::Dmg] {
            assert_eq!(kind_of(bundle), None);
        }
        let here = [
            (BundleType::Nsis, cfg!(windows)),
            (BundleType::Msi, cfg!(windows)),
            (BundleType::App, cfg!(target_os = "macos")),
            (BundleType::AppImage, cfg!(target_os = "linux")),
        ];
        for (bundle, expected) in here {
            assert_eq!(kind_of(bundle.clone()).is_some(), expected, "{bundle:?}");
        }
    }

    #[test]
    fn a_mac_program_must_sit_in_a_real_app_folder() {
        assert_eq!(
            app_bundle(Path::new(
                "/Applications/AMS Access.app/Contents/MacOS/ams-access"
            )),
            Some("/Applications/AMS Access.app".into())
        );
        for program in [
            "/src/target/release/ams-access",
            "/x/AMS Access/Contents/MacOS/ams-access",
            "/x/AMS Access.app/Contents/Resources/ams-access",
            "/ams-access",
        ] {
            assert_eq!(app_bundle(Path::new(program)), None, "{program}");
        }
    }

    #[cfg(unix)]
    mod files {
        use super::*;
        use std::os::unix::fs::{symlink, PermissionsExt};

        #[test]
        fn an_app_image_is_only_ours_when_our_program_is_inside_it() {
            let folder = tempfile::tempdir().unwrap();
            let file = folder.path().join("AMS.AppImage");
            std::fs::write(&file, "x").unwrap();
            let file = file.canonicalize().unwrap();
            let mounted = Path::new("/tmp/.mount_AMSxyz");
            let program = mounted.join("usr/bin/ams-access");
            assert_eq!(app_image(&file, mounted, &program), Some(file.clone()));
            // Started by a program that is itself an AppImage.
            assert_eq!(
                app_image(&file, mounted, Path::new("/usr/bin/ams-access")),
                None
            );
            assert_eq!(app_image(&file, Path::new(""), &program), None);
            assert_eq!(
                app_image(&folder.path().join("missing"), mounted, &program),
                None
            );
            assert_eq!(app_image(folder.path(), mounted, &program), None);
            // Through a link, the file itself is what gets replaced.
            let link = folder.path().join("link");
            symlink(&file, &link).unwrap();
            assert_eq!(app_image(&link, mounted, &program), Some(file));
        }

        #[test]
        fn a_place_this_person_may_not_change_is_refused() {
            // The superuser may write everywhere, so there is nothing to see.
            if unsafe { libc::geteuid() } == 0 {
                return;
            }
            let folder = tempfile::tempdir().unwrap();
            let place = folder.path().join("AMS.AppImage");
            std::fs::write(&place, "x").unwrap();
            let copy = Installed {
                kind: Kind::AppImage,
                place: place.clone(),
            };
            let mode = |path: &Path, mode| {
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap()
            };
            assert_eq!(copy.check_writable(), Ok(()));
            mode(&place, 0o555);
            assert_eq!(copy.check_writable(), Err(Reason::NotWritable));
            mode(&place, 0o755);
            mode(folder.path(), 0o555);
            assert_eq!(copy.check_writable(), Err(Reason::NotWritable));
            mode(folder.path(), 0o755);
        }

        #[test]
        fn too_little_space_is_refused_before_the_download() {
            let folder = tempfile::tempdir().unwrap();
            let copy = Installed {
                kind: Kind::AppImage,
                place: folder.path().join("AMS.AppImage"),
            };
            assert_eq!(copy.check_space(1000), Ok(()));
            assert_eq!(copy.check_space(u64::MAX / 4), Err(Reason::NoSpace));
        }
    }

    #[test]
    fn the_new_version_must_run_on_this_system() {
        let check = |kind: &str, version: &str| {
            check_system(&MinimumSystem {
                kind: kind.into(),
                version: version.into(),
            })
        };
        assert_eq!(check(system::SYSTEM_KIND, "1.0"), Ok(()));
        assert_eq!(
            check(system::SYSTEM_KIND, "999.0"),
            Err(Reason::SystemTooOld)
        );
        assert_eq!(check(system::SYSTEM_KIND, "new"), Err(Reason::BadFile));
        assert_eq!(check("beos", "1.0"), Err(Reason::BadFile));
    }
}
