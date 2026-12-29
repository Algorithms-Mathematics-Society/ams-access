//! Keeps libraries of other programs out of the exam app.
//!
//! The linker, GTK, GLib and GStreamer load libraries that the environment
//! or a file in the home folder names, and code in one of them is code in the
//! exam app. What only the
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

/// Folders, and lists of files, that modules and graphics drivers are loaded
/// from. The list of plugins that GStreamer remembers belongs here too.
const FOLDERS: [&str; 32] = [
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
    "GST_REGISTRY",
    "GST_REGISTRY_1_0",
    "GST_REGISTRY_UPDATE",
    "ALSA_CONFIG_DIR",
    "ALSA_CONFIG_PATH",
    "ALSA_PLUGIN_DIR",
    "GBM_BACKENDS_PATH",
    "GCONV_PATH",
    "LIBGL_DRIVERS_PATH",
    "LIBVA_DRIVERS_PATH",
    "PIPEWIRE_MODULE_DIR",
    "SPA_PLUGIN_DIR",
    "VK_ADD_LAYER_PATH",
    "VK_DRIVER_FILES",
    "VK_ICD_FILENAMES",
    "VK_LAYER_PATH",
    "__EGL_EXTERNAL_PLATFORM_CONFIG_DIRS",
    "__EGL_VENDOR_LIBRARY_DIRS",
    "__EGL_VENDOR_LIBRARY_FILENAMES",
];

/// Where GStreamer looks when no variable says otherwise: first in the home
/// folder. Newer versions read the first name before the second.
const MEDIA_FOLDERS: [&str; 2] = ["GST_PLUGIN_SYSTEM_PATH_1_0", "GST_PLUGIN_SYSTEM_PATH"];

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

/// GTK and GStreamer also load what the home folder names, without any variable.
/// Must run after [`refuse`], before the first thread starts and before GTK.
pub(crate) fn only_modules_of_the_system() {
    ignore_modules_in_settings();
    // The start program of an AppImage names the folder inside the image.
    if MEDIA_FOLDERS
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
    {
        return;
    }
    let loaded = std::fs::read_to_string("/proc/self/maps").unwrap_or_default();
    // Not found: a system that arranges its files differently. The app goes on
    // as before, because without media plugins there is no camera.
    if let Some(folder) = media_plugins_beside(&loaded) {
        // WebKit's processes inherit it.
        std::env::set_var(MEDIA_FOLDERS[0], folder);
    }
}

/// The plugins that came with the GStreamer this program has loaded.
fn media_plugins_beside(loaded: &str) -> Option<PathBuf> {
    let library = loaded
        .lines()
        .filter_map(|line| line.find('/').map(|start| Path::new(&line[start..])))
        .find(|path| {
            path.file_name()
                .is_some_and(|name| name.as_bytes().starts_with(b"libgstreamer-1.0.so"))
        })?;
    let folder = library.with_file_name("gstreamer-1.0");
    (folder.is_dir() && may_stay(&folder, None)).then_some(folder)
}

/// `gtk-modules` in the settings file of the home folder, or in the settings of
/// the desktop, names libraries that GTK loads into this program. GTK is told
/// that there are none; every other setting stays as it is.
fn ignore_modules_in_settings() {
    use gtk::ffi::gtk_settings_get_type;
    use gtk::glib::gobject_ffi::{
        g_type_class_ref, g_value_set_string, GObject, GObjectClass, GParamSpec, GValue,
    };
    use std::sync::OnceLock;

    type Read = unsafe extern "C" fn(*mut GObject, u32, *mut GValue, *mut GParamSpec);
    static READ: OnceLock<Read> = OnceLock::new();

    unsafe extern "C" fn read(
        settings: *mut GObject,
        id: u32,
        value: *mut GValue,
        property: *mut GParamSpec,
    ) {
        if std::ffi::CStr::from_ptr((*property).name) == c"gtk-modules" {
            g_value_set_string(value, std::ptr::null());
        } else if let Some(read) = READ.get() {
            read(settings, id, value, property);
        }
    }
    // SAFETY: a class can be looked at without a display. It starts with
    // GObjectClass and is kept for good, and nothing reads a setting yet.
    unsafe {
        let class = g_type_class_ref(gtk_settings_get_type()).cast::<GObjectClass>();
        if let Some(before) = (*class).get_property {
            if READ.set(before).is_ok() {
                (*class).get_property = Some(read);
            }
        }
    }
}

/// On X11 GTK also asks the display itself for modules, each time it sees one
/// open. It only looks from its own start on, and takes a display that is open
/// already, so this one is opened before. Must run after everything that chooses
/// the display or changes the environment. A display that cannot be opened is left
/// to GTK's own start, which reports it.
///
/// The process of the page is a program of WebKit and opens the display itself.
/// What the desktop names is loaded there, so a foreign module is told of as a
/// foreign library that had to stay.
pub(crate) fn open_the_display_before_gtk() {
    // SAFETY: on the first thread, with the arguments that GTK passes on itself.
    let opened =
        unsafe { gtk::gdk::ffi::gdk_init_check(std::ptr::null_mut(), std::ptr::null_mut()) };
    if opened == gtk::glib::ffi::GFALSE {
        return;
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let image = own_image();
    if modules_of_the_desktop()
        .is_some_and(|names| names_foreign_module(&names, home.as_deref(), image.as_deref()))
    {
        eprintln!("The settings of the desktop load a library that others can change");
        STAYED.store(true, Ordering::Relaxed);
    }
}

/// The list as the display hands it out. Wayland has none.
fn modules_of_the_desktop() -> Option<OsString> {
    use gtk::glib::gobject_ffi::{
        g_value_get_string, g_value_init, g_value_unset, GValue, G_TYPE_STRING,
    };
    // SAFETY: the display is open and this is its thread. The value is a text
    // from its start to its end, and is copied before it goes.
    unsafe {
        let screen = gtk::gdk::ffi::gdk_screen_get_default();
        if screen.is_null() {
            return None;
        }
        let mut value: GValue = std::mem::zeroed();
        g_value_init(&mut value, G_TYPE_STRING);
        let known =
            gtk::gdk::ffi::gdk_screen_get_setting(screen, c"gtk-modules".as_ptr(), &mut value)
                != gtk::glib::ffi::GFALSE;
        let text = g_value_get_string(&value);
        let names = (known && !text.is_null())
            .then(|| OsStr::from_bytes(std::ffi::CStr::from_ptr(text).to_bytes()).to_owned());
        g_value_unset(&mut value);
        names
    }
}

/// GTK takes a path as it is, and looks for a name in `.gtk-3.0` of the home
/// folder before the folders of the system. Nothing else puts that folder there:
/// the settings of GTK are in `.config`.
fn names_foreign_module(names: &OsStr, home: Option<&Path>, image: Option<&Path>) -> bool {
    let own_folder = home.is_some_and(|home| home.join(".gtk-3.0").is_dir());
    names
        .as_bytes()
        .split(|byte| *byte == b':')
        .filter(|name| !name.is_empty())
        .map(|name| Path::new(OsStr::from_bytes(name)))
        .any(|name| {
            if name.is_absolute() {
                name.exists() && !may_stay(name, image)
            } else {
                own_folder
            }
        })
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
    fn a_module_of_the_desktop_that_others_can_change_is_noticed() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        let own = home.join("own.so");
        std::fs::write(&own, "").unwrap();
        let own = own.to_str().unwrap();
        let foreign = |names: &str| names_foreign_module(OsStr::new(names), Some(home), None);
        // What desktops name, a file of the administrator, and one that is gone.
        for usual in [
            "",
            "canberra-gtk-module:gail:atk-bridge",
            "colorreload-gtk-module:window-decorations-gtk-module",
            "/bin/true",
            "/gone/module.so",
        ] {
            assert!(!foreign(usual), "{usual}");
        }
        assert!(foreign(own));
        assert!(foreign(&format!("canberra-gtk-module:{own}")));
        // A name can stand for a file in this folder.
        std::fs::create_dir(home.join(".gtk-3.0")).unwrap();
        assert!(foreign("canberra-gtk-module"));
        assert!(!foreign(""));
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
    fn media_plugins_come_from_beside_the_loaded_library() {
        let line = |path: &str| format!("7f00-7f01 r-xp 00000000 08:01 42    {path}\n");
        let home = tempfile::tempdir().unwrap();
        let home = home.path().to_str().unwrap();
        std::fs::create_dir(format!("{home}/gstreamer-1.0")).unwrap();
        // A folder that the candidate can change is no folder of the system.
        let own = line(&format!("{home}/libgstreamer-1.0.so.0"));
        assert_eq!(media_plugins_beside(&own), None);
        assert_eq!(
            media_plugins_beside(&line("/gone/libgstreamer-1.0.so.0")),
            None
        );
        assert_eq!(media_plugins_beside(&line("/usr/lib/libc.so.6")), None);
        assert_eq!(media_plugins_beside(""), None);
        // This program has GStreamer loaded, as the app does through WebKit.
        let loaded = std::fs::read_to_string("/proc/self/maps").unwrap();
        let found = media_plugins_beside(&loaded).expect("the plugins of this computer");
        assert!(found.join("libgstcoreelements.so").is_file(), "{found:?}");
    }

    #[test]
    fn gtk_is_told_that_there_are_no_modules() {
        use gtk::ffi::gtk_settings_get_type;
        use gtk::glib::gobject_ffi::{
            g_object_class_find_property, g_type_class_ref, g_value_get_string, g_value_init,
            g_value_set_string, GObjectClass, GValue, G_TYPE_STRING,
        };
        // SAFETY: the answer for this property does not look at the object.
        unsafe {
            let class = g_type_class_ref(gtk_settings_get_type()).cast::<GObjectClass>();
            let before = (*class).get_property.map(|read| read as usize);
            ignore_modules_in_settings();
            let read = (*class).get_property.unwrap();
            assert_ne!(Some(read as usize), before);
            let property = g_object_class_find_property(class, c"gtk-modules".as_ptr());
            assert!(!property.is_null());
            let mut value: GValue = std::mem::zeroed();
            g_value_init(&mut value, G_TYPE_STRING);
            g_value_set_string(&mut value, c"/home/x/other.so".as_ptr());
            read(std::ptr::null_mut(), 0, &mut value, property);
            assert!(g_value_get_string(&value).is_null());
            // A second call must not make it ask itself.
            ignore_modules_in_settings();
            assert_eq!(
                (*class).get_property.map(|read| read as usize),
                Some(read as usize)
            );
        }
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
