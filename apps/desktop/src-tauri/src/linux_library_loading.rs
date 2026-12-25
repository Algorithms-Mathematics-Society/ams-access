//! Keeps libraries of other programs out of the exam app.
//!
//! The linker, GTK, GLib and GStreamer load libraries that the environment
//! names, and code in one of them is code in the exam app. What only the
//! administrator could have put there stays: distributions, NixOS and some
//! graphics workarounds need it. So does what is inside our own AppImage. The
//! rest is left out, and the app starts without it. Accessibility and input
//! methods do not depend on these variables: GTK has the first built in and
//! finds the second by name.
use std::ffi::{OsStr, OsString};
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

/// Loaded by the linker, before the first line of ours.
const BY_LINKER: [&str; 2] = ["LD_PRELOAD", "LD_AUDIT"];

/// Folders the linker searches before those of the system. It reads them once,
/// before the first line of ours.
const LINKER_FOLDERS: &str = "LD_LIBRARY_PATH";

/// Names of extra modules. GTK runs without any.
const MODULES: [&str; 2] = ["GTK_MODULES", "GTK3_MODULES"];

/// Folders, and lists of files, that modules are loaded from.
const FOLDERS: [&str; 13] = [
    "GTK_PATH",
    "GTK_EXE_PREFIX",
    "GTK_IM_MODULE_FILE",
    "GDK_PIXBUF_MODULE_FILE",
    "GDK_PIXBUF_MODULEDIR",
    "GIO_MODULE_DIR",
    "GIO_EXTRA_MODULES",
    "GST_PLUGIN_PATH",
    "GST_PLUGIN_PATH_1_0",
    "GST_PLUGIN_SYSTEM_PATH",
    "GST_PLUGIN_SYSTEM_PATH_1_0",
    "GST_PLUGIN_SCANNER",
    "GST_PLUGIN_SCANNER_1_0",
];

/// Set for the one restart, so that there is never a second.
const RESTARTED: &str = "AMS_ACCESS_WITHOUT_PRELOAD";

static STAYED: AtomicBool = AtomicBool::new(false);

/// Whether a foreign library was there again after the restart, or had to stay.
pub(crate) fn preload_stayed() -> bool {
    STAYED.load(Ordering::Relaxed)
}

/// Must run before the first thread starts and before GTK: it changes the
/// environment. A library that the linker loaded is in this process already, so
/// the app starts itself again without it, once.
pub(crate) fn refuse() {
    let image = own_image();
    let mut preloaded = false;
    for name in MODULES {
        std::env::remove_var(name);
    }
    for name in BY_LINKER.iter().chain(&FOLDERS) {
        let Some(value) = std::env::var_os(name).filter(|value| !value.is_empty()) else {
            continue;
        };
        let kept = without_foreign(&value, |path| may_stay(path, image.as_deref()));
        if kept.as_ref() == Some(&value) {
            continue;
        }
        preloaded |= BY_LINKER.contains(name);
        match kept {
            Some(kept) => std::env::set_var(name, kept),
            None => std::env::remove_var(name),
        }
    }
    preloaded |= refuse_linker_folders(image.as_deref());
    let restarted = std::env::var_os(RESTARTED).is_some();
    std::env::remove_var(RESTARTED);
    if !preloaded {
        return;
    }
    if restarted {
        STAYED.store(true, Ordering::Relaxed);
        return;
    }
    let mut arguments = std::env::args_os();
    let name = arguments.next().unwrap_or_default();
    if let Ok(program) = std::env::current_exe() {
        // Returns only when it fails. Then the app goes on as it is.
        let error = std::process::Command::new(program)
            .arg0(name)
            .args(arguments)
            .env(RESTARTED, "1")
            .exec();
        eprintln!("AMS Access could not start again without a foreign library: {error}");
    }
    STAYED.store(true, Ordering::Relaxed);
}

/// Whether the app has to start again to be rid of a foreign folder.
fn refuse_linker_folders(image: Option<&Path>) -> bool {
    let Some(folders) = std::env::var_os(LINKER_FOLDERS).filter(|list| !list.is_empty()) else {
        return false;
    };
    let here = std::env::current_dir().unwrap_or_default();
    let kept = without_foreign(&folders, |folder| folder_may_stay(folder, &here, image));
    if kept.as_ref() == Some(&folders) {
        return false;
    }
    match kept {
        Some(kept) => std::env::set_var(LINKER_FOLDERS, kept),
        None => std::env::remove_var(LINKER_FOLDERS),
    }
    if std::env::current_exe().is_ok_and(|program| finds_its_libraries(&program)) {
        // For support: what loads later, a camera part for example, may miss it.
        eprintln!("AMS Access starts without folders of {LINKER_FOLDERS} that others can change");
        return true;
    }
    // Somebody has libraries that the app needs in such a folder. It goes on with
    // them and says so, as for a preloaded one that stays.
    std::env::set_var(LINKER_FOLDERS, folders);
    STAYED.store(true, Ordering::Relaxed);
    false
}

/// Whether `program` could start with the environment as it is now. The linker
/// answers this in place of the program, as it does for `ldd`.
fn finds_its_libraries(program: &Path) -> bool {
    std::process::Command::new(program)
        .env("LD_TRACE_LOADED_OBJECTS", "1")
        // Should the program itself run after all, it must not come back here.
        .env(RESTARTED, "1")
        .stderr(std::process::Stdio::null())
        .output()
        .is_ok_and(|answer| {
            answer.status.success()
                && !String::from_utf8_lossy(&answer.stdout).contains("not found")
        })
}

/// The folder of the AppImage this program runs from.
fn own_image() -> Option<PathBuf> {
    let folder = PathBuf::from(std::env::var_os("APPDIR")?)
        .canonicalize()
        .ok()?;
    let program = std::env::current_exe().ok()?;
    (folder.parent().is_some() && program.starts_with(&folder)).then_some(folder)
}

/// The entries of a list that may stay, as written. `None`: none of them.
fn without_foreign(list: &OsStr, may_stay: impl Fn(&Path) -> bool) -> Option<OsString> {
    // The linker separates by spaces as well. A path of ours may contain one, so
    // the whole entry is tried first.
    let mut kept: Vec<&[u8]> = Vec::new();
    for entry in list.as_bytes().split(|byte| *byte == b':') {
        if may_stay(Path::new(OsStr::from_bytes(entry))) {
            kept.push(entry);
        } else {
            kept.extend(
                entry
                    .split(|byte| *byte == b' ')
                    .filter(|part| may_stay(Path::new(OsStr::from_bytes(part)))),
            );
        }
    }
    (!kept.is_empty()).then(|| OsString::from_vec(kept.join(&b':')))
}

/// Inside our AppImage, or a file that only the administrator can change. A
/// name alone says nothing about where the library comes from.
fn may_stay(path: &Path, image: Option<&Path>) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(path) = path.canonicalize() else {
        return false;
    };
    image.is_some_and(|image| path.starts_with(image))
        || path
            .metadata()
            .is_ok_and(|file| file.uid() == 0 && file.mode() & 0o022 == 0)
}

/// The same for a folder that the linker searches. `here` is the folder the app
/// was started in, which an empty entry stands for.
fn folder_may_stay(folder: &Path, here: &Path, image: Option<&Path>) -> bool {
    // Separates folders in this list too.
    if folder.as_os_str().as_bytes().contains(&b';') {
        return false;
    }
    let folder = if folder.as_os_str().is_empty() {
        here
    } else {
        folder
    };
    // The start program of an AppImage names folders that not every one has.
    let missing_in_image = || {
        image.is_some_and(|image| {
            !folder.components().any(|part| part == Component::ParentDir)
                && folder
                    .ancestors()
                    .find_map(|parent| parent.canonicalize().ok())
                    .is_some_and(|parent| parent.starts_with(image))
        })
    };
    may_stay(folder, image) || missing_in_image()
}

/// GTK's inspector shows and changes everything in a window. Two keys open it
/// when a setting of the desktop says so, in release builds too. Every kind of
/// window gets a handler that ignores them; the keys go to the page then.
/// To be called once GTK runs.
pub(crate) fn switch_off_inspector_keys() {
    use gtk::ffi::{gtk_window_get_type, GtkWindow, GtkWindowClass};
    use gtk::glib::ffi::{g_free, gboolean, GType, GFALSE};
    use gtk::glib::gobject_ffi::{g_type_children, g_type_class_peek, g_type_class_ref};

    unsafe extern "C" fn ignore(_: *mut GtkWindow, _: gboolean) -> gboolean {
        GFALSE
    }
    /// A kind of window that is not in use yet copies this one later.
    unsafe fn change(kind: GType) {
        let class = g_type_class_peek(kind).cast::<GtkWindowClass>();
        if class.is_null() {
            return;
        }
        (*class).enable_debugging = Some(ignore);
        let mut count = 0;
        let children = g_type_children(kind, &mut count);
        for index in 0..count as usize {
            change(*children.add(index));
        }
        g_free(children.cast());
    }
    // SAFETY: on the thread of GTK. Every type below GtkWindow has a class that
    // starts with GtkWindowClass, and `g_type_children` returns `count` types.
    unsafe {
        // Kept for good, as GTK does with its own.
        g_type_class_ref(gtk_window_get_type());
        change(gtk_window_get_type());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_administrator_and_our_appimage_may_name_libraries() {
        let home = tempfile::tempdir().unwrap();
        let image = home.path().join("mount AMS");
        std::fs::create_dir(&image).unwrap();
        for file in ["evil.so", "mount AMS/ours.so"] {
            std::fs::write(home.path().join(file), "").unwrap();
        }
        let of_home = |file: &str| home.path().join(file).to_string_lossy().into_owned();
        let (evil, ours) = (of_home("evil.so"), of_home("mount AMS/ours.so"));
        let system = std::fs::canonicalize("/bin/sh").unwrap();
        let system = system.to_str().unwrap();
        let kept = |list: &str| {
            let image = image.canonicalize().unwrap();
            without_foreign(OsStr::new(list), |path| may_stay(path, Some(&image)))
                .map(|kept| kept.into_string().unwrap())
        };
        // Nothing foreign: exactly as it was, so that nothing restarts.
        for list in [&ours, system, &format!("{ours}:{system}")] {
            assert_eq!(kept(list).as_deref(), Some(list));
        }
        assert_eq!(kept(&evil), None);
        assert_eq!(kept("libname.so.0"), None);
        assert_eq!(kept("relative/lib.so"), None);
        assert_eq!(kept("/gone/lib.so"), None);
        assert_eq!(kept(&of_home("mount AMS/../evil.so")), None);
        assert_eq!(kept(&format!("{evil}:{system}")).as_deref(), Some(system));
        // Two separated by a space, as the linker allows.
        assert_eq!(kept(&format!("{evil} {system}")).as_deref(), Some(system));
        // The same file is foreign to a package that is not in an AppImage.
        assert!(!may_stay(Path::new(&ours), None));
        // Steam's overlay names a folder the linker fills in.
        assert_eq!(kept("/home/x/.steam/$LIB/gameoverlayrenderer.so"), None);
    }

    #[test]
    fn the_linker_searches_only_folders_of_the_administrator_and_our_appimage() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path().canonicalize().unwrap();
        let image = home.join("mount AMS");
        std::fs::create_dir_all(image.join("usr/lib")).unwrap();
        std::fs::create_dir(home.join("lib")).unwrap();
        let kept = |list: &str, here: &Path| {
            without_foreign(OsStr::new(list), |folder| {
                folder_may_stay(folder, here, Some(&image))
            })
            .map(|kept| kept.into_string().unwrap())
        };
        // As the start program of the AppImage sets it, from inside the image.
        // Not all of them exist, and the list ends in an empty entry.
        let (mount, inside) = (image.to_str().unwrap(), image.join("usr"));
        let own = format!("{mount}/usr/lib/:{mount}/lib/x86_64-linux-gnu/:");
        assert_eq!(kept(&own, &inside).as_deref(), Some(&*own));
        let with_system = format!("{own}/usr/lib");
        assert_eq!(kept(&with_system, &inside), Some(with_system.clone()));

        let foreign = home.join("lib").to_str().unwrap().to_owned();
        assert_eq!(kept(&foreign, &inside), None);
        assert_eq!(
            kept(&format!("{own}{foreign}"), &inside).unwrap(),
            &own[..own.len() - 1]
        );
        // An empty entry is the folder of the start, wherever that is.
        assert_eq!(kept(&own, &home).unwrap(), &own[..own.len() - 1]);
        let twice = format!("{mount}/gone;{foreign}");
        for folder in [
            "lib",
            "/gone/lib",
            &format!("{mount}/gone/../../lib"),
            &twice,
        ] {
            assert_eq!(kept(folder, &inside), None, "{folder}");
        }
    }

    #[test]
    fn a_program_that_would_miss_a_library_is_noticed() {
        assert!(finds_its_libraries(&std::env::current_exe().unwrap()));
        assert!(!finds_its_libraries(Path::new("/gone")));
        // The same length, so the program is in order but for the name.
        let mut program = std::fs::read("/bin/true").unwrap();
        let (there, gone) = (b"libc.so.6\0", b"libq.so.9\0");
        let at = program
            .windows(there.len())
            .position(|part| part == there)
            .unwrap();
        program[at..at + gone.len()].copy_from_slice(gone);
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("program");
        std::fs::write(&path, program).unwrap();
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        assert!(!finds_its_libraries(&path));
    }

    #[test]
    fn no_kind_of_window_opens_the_inspector() {
        use gtk::ffi::{gtk_application_window_get_type, gtk_message_dialog_get_type};
        use gtk::ffi::{gtk_window_get_type, GtkWindowClass};
        use gtk::glib::gobject_ffi::g_type_class_ref;
        // SAFETY: classes can be looked at without a display.
        unsafe {
            let handler = |kind| {
                let class = g_type_class_ref(kind).cast::<GtkWindowClass>();
                (*class).enable_debugging.map(|handler| handler as usize)
            };
            let before = handler(gtk_window_get_type());
            // In use before the change, and not until after it.
            assert_eq!(handler(gtk_application_window_get_type()), before);
            switch_off_inspector_keys();
            let after = handler(gtk_window_get_type());
            assert!(before != after && after.is_some());
            assert_eq!(handler(gtk_application_window_get_type()), after);
            assert_eq!(handler(gtk_message_dialog_get_type()), after);
        }
    }
}
