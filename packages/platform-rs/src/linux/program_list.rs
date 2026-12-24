//! Which programs run on this computer, and by which names each one can be known.
//!
//! Only names are read, and nothing here leaves the computer: `overlay_rules`
//! compares them with the list of known programs.

use super::lower_basename;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Program {
    pub pid: u32,
    pub parent: u32,
    /// Belongs to another person who is signed in. The system's own accounts, under
    /// which remote control often waits, are not that.
    pub of_another: bool,
    /// The program file, without its folder. Empty when the system does not say.
    pub file: String,
    /// The same with its folder.
    pub path: String,
    /// The script it runs, as it was started: `/usr/bin/orca`.
    pub script: Option<String>,
    /// The same for every process of the program. Never sent.
    pub identity: String,
    /// Every name it can be known by, the file's too: what it was started as, a
    /// script or an app inside a general program, the Flatpak, Snap or AppImage.
    pub names: Vec<String>,
}

impl Program {
    pub fn runs_a_script(&self) -> bool {
        runs_scripts(&self.file)
    }

    /// What staff read when it is not listed: the program file, or the app that runs
    /// inside a general one. Never the name of a script, which people choose.
    pub fn name(&self) -> &str {
        let app = runs_apps(&self.file)
            .then(|| self.names.iter().find(|name| !runs_apps(name)))
            .flatten();
        let started_as = self.names.first();
        match app {
            Some(app) => app,
            None if self.file.is_empty() => started_as.map_or("", String::as_str),
            None => &self.file,
        }
    }
}

fn runs_scripts(file: &str) -> bool {
    file.starts_with("python") || file == "perl" || file == "ruby"
}

fn runs_apps(file: &str) -> bool {
    file.starts_with("electron") || file == "nw"
}

/// The first account of a person, by the custom of every distribution.
const FIRST_PERSON: u32 = 1_000;
/// "nobody", as whom programs of other containers appear.
const NOBODY: u32 = 65_534;

/// Every program that runs. `None` if the system does not say.
pub fn running() -> Option<Vec<Program>> {
    let entries = std::fs::read_dir("/proc").ok()?;
    let own = std::fs::metadata("/proc/self").ok()?.uid();
    let programs: Vec<Program> = entries
        .flatten()
        .filter_map(|entry| {
            let pid = entry.file_name().to_str()?.parse().ok()?;
            read(&entry.path(), pid, own)
        })
        .collect();
    // This app runs, so an empty list is no answer.
    (!programs.is_empty()).then_some(programs)
}

/// `None` for the system's own threads, and for a process that has just ended.
fn read(process: &Path, pid: u32, own: u32) -> Option<Program> {
    let started_as = std::fs::read(process.join("cmdline")).ok()?;
    if started_as.is_empty() {
        return None;
    }
    let uid = std::fs::metadata(process).ok()?.uid();
    let stat = std::fs::read_to_string(process.join("stat")).unwrap_or_default();
    let group = std::fs::read_to_string(process.join("cgroup")).unwrap_or_default();
    let file = std::fs::read_link(process.join("exe")).unwrap_or_default();
    let file = file.to_string_lossy();
    let file = file.strip_suffix(" (deleted)").unwrap_or(&file).to_string();
    let image = unpacked_from_image(&file)
        .then(|| image_of(process))
        .flatten();
    let words: Vec<String> = started_as
        .split(|byte| *byte == 0)
        .take(12)
        .map(|word| String::from_utf8_lossy(word).into_owned())
        .collect();
    Some(Program {
        pid,
        parent: parent(&stat),
        of_another: uid != own && uid >= FIRST_PERSON && uid != NOBODY,
        ..describe(&file, &words, &group, image.as_deref())
    })
}

/// The field after the name, which is in brackets and may have some of its own.
fn parent(stat: &str) -> u32 {
    let after = stat.rsplit_once(')').map_or("", |(_, after)| after);
    let parent = after.split_whitespace().nth(1);
    parent.and_then(|pid| pid.parse().ok()).unwrap_or(0)
}

fn unpacked_from_image(file: &str) -> bool {
    file.starts_with("/tmp/.mount_") || file.starts_with("/tmp/appimage_extracted_")
}

/// The AppImage file the program was started from.
fn image_of(process: &Path) -> Option<String> {
    let settings = std::fs::read(process.join("environ")).ok()?;
    let image = settings
        .split(|byte| *byte == 0)
        .find_map(|setting| setting.strip_prefix(b"APPIMAGE="))?;
    Some(String::from_utf8_lossy(image).into_owned())
}

fn describe(file: &str, words: &[String], group: &str, image: Option<&str>) -> Program {
    let mut program = Program {
        file: lower_basename(file),
        path: file.to_string(),
        identity: file.to_string(),
        ..Program::default()
    };
    let started_as = words.first().map(String::as_str).unwrap_or_default();
    // Some rewrite their own command line, all of it into one word.
    let started_as = started_as.split_whitespace().next().unwrap_or_default();
    if runs_scripts(&program.file) {
        program.script = given(words).map(str::to_string);
    }
    let inside = runs_inside(&program.file, words);
    if let Some(inside) = &inside {
        program.identity = format!("{file} {inside}");
    } else if file.is_empty() {
        program.identity = started_as.to_string();
    }
    let names = [
        Some(program.file.clone()),
        Some(lower_basename(started_as)),
        inside,
        packaged_as(group),
        snap_folder(file),
        image.map(image_name),
    ];
    for name in names.into_iter().flatten() {
        if !name.is_empty() && !program.names.contains(&name) {
            program.names.push(name);
        }
    }
    program
}

/// What a program that runs others was given to run.
fn given(words: &[String]) -> Option<&str> {
    let words = words.iter().skip(1).map(String::as_str);
    words
        .into_iter()
        .find(|word| !word.is_empty() && !word.starts_with('-'))
}

/// For a program whose name says nothing because it runs others: the script, or the
/// folder of the app.
fn runs_inside(file: &str, words: &[String]) -> Option<String> {
    if !runs_scripts(file) && !runs_apps(file) {
        return None;
    }
    let mut parts = given(words)?.rsplit('/').filter(|part| !part.is_empty());
    let last = parts.next()?;
    let general = [
        "app.asar",
        "app",
        "resources",
        "dist",
        "main.js",
        "__main__.py",
    ];
    let name = match general.contains(&last) {
        true => parts.find(|part| !general.contains(part))?,
        false => last,
    };
    let name = name.to_lowercase();
    let name = [".asar", ".py", ".pl", ".rb"]
        .iter()
        .find_map(|ending| name.strip_suffix(ending))
        .unwrap_or(&name);
    Some(name.to_string())
}

/// The id of a Flatpak or the name of a Snap, from the group systemd starts it in:
/// `app-flatpak-com.obsproject.Studio-3912.scope`, `snap.obs-studio.obs-studio-1f.scope`.
fn packaged_as(group: &str) -> Option<String> {
    let unit = group.trim_end().rsplit('/').next()?;
    if let Some(snap) = unit.strip_prefix("snap.") {
        return Some(snap.split('.').next()?.to_lowercase());
    }
    let flatpak = unit.strip_prefix("app-flatpak-")?.strip_suffix(".scope")?;
    let (id, _) = flatpak.rsplit_once('-')?;
    Some(id.replace("\\x2d", "-").to_lowercase())
}

/// `/snap/obs-studio/1302/usr/bin/obs`
fn snap_folder(file: &str) -> Option<String> {
    let inside = file.strip_prefix("/snap/")?;
    Some(inside.split('/').next()?.to_lowercase())
}

/// `LM-Studio-0.3.5-x64.AppImage`: the name before the version and the processor.
fn image_name(path: &str) -> String {
    let file = lower_basename(path);
    let file = file.strip_suffix(".appimage").unwrap_or(&file);
    let extra = |part: &str| {
        let version = part.strip_prefix('v').unwrap_or(part);
        version.starts_with(|c: char| c.is_ascii_digit())
            || [
                "linux", "x64", "x86", "amd64", "arm64", "aarch64", "armv7l", "latest", "beta",
                "release", "desktop", "64",
            ]
            .contains(&part)
    };
    let mut parts = file.split(['-', '_', ' ']).take_while(|part| !extra(part));
    let mut name = String::from(parts.next().unwrap_or(file));
    for part in parts {
        name.push('-');
        name.push_str(part);
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(line: &str) -> Vec<String> {
        line.split(' ').map(String::from).collect()
    }

    fn names(file: &str, line: &str, group: &str, image: Option<&str>) -> Vec<String> {
        describe(file, &words(line), group, image).names
    }

    #[test]
    fn a_program_is_known_by_its_file_and_by_what_it_was_started_as() {
        assert_eq!(names("/usr/bin/obs", "obs", "", None), ["obs"]);
        // Started under another name, or by a link.
        assert_eq!(
            names("/opt/AnyDesk/anydesk", "/usr/bin/notes", "", None),
            ["anydesk", "notes"]
        );
        // One of the system's accounts: the file is not told.
        let waiting = describe("", &words("/usr/bin/anydesk --service"), "", None);
        assert_eq!(waiting.names, ["anydesk"]);
        assert_eq!(waiting.identity, "/usr/bin/anydesk");
        // A command line in one word.
        assert_eq!(
            describe("", &["sshd: user [priv]".into()], "", None).names,
            ["sshd:"]
        );
    }

    #[test]
    fn an_app_inside_a_general_program_is_known_by_its_own_name() {
        for (file, line, inside) in [
            (
                "/usr/bin/python3.12",
                "/usr/bin/python3 /usr/bin/kazam",
                "kazam",
            ),
            (
                "/usr/bin/python3.12",
                "python3 -u /opt/tool/main.py",
                "main",
            ),
            (
                "/usr/lib/electron28/electron",
                "/usr/lib/electron28/electron /usr/lib/cherry-studio/app.asar",
                "cherry-studio",
            ),
            (
                "/usr/lib/electron/electron",
                "electron --no-sandbox /usr/share/some-tool/resources/app",
                "some-tool",
            ),
        ] {
            let program = describe(file, &words(line), "", None);
            assert!(program.names.contains(&inside.to_string()), "{program:?}");
            assert!(program.identity.ends_with(inside));
        }
        let script = |file, line: &str| describe(file, &words(line), "", None).script;
        assert_eq!(
            script("/usr/bin/python3.12", "/usr/bin/python3 -u /usr/bin/orca").as_deref(),
            Some("/usr/bin/orca")
        );
        assert_eq!(script("/usr/bin/gedit", "gedit /usr/bin/orca"), None);
        // Not every word of every program: this one opens a file of that name.
        assert_eq!(
            names("/usr/bin/gedit", "gedit /tmp/obs", "", None),
            ["gedit"]
        );
        assert_eq!(names("/usr/bin/python3.12", "python3", "", None).len(), 2);
    }

    #[test]
    fn a_packaged_program_is_known_by_its_package() {
        let of = |group| packaged_as(group);
        assert_eq!(
            of("0::/user.slice/app.slice/app-flatpak-com.obsproject.Studio-3912.scope\n"),
            Some("com.obsproject.studio".into())
        );
        assert_eq!(
            of("0::/user.slice/app.slice/snap.obs-studio.obs-studio-1f-2a.scope\n"),
            Some("obs-studio".into())
        );
        assert_eq!(
            of("0::/system.slice/snap.anydesk.service"),
            Some("anydesk".into())
        );
        assert_eq!(of("0::/user.slice/app-gnome-obs-12.scope"), None);
        assert_eq!(of(""), None);
        assert_eq!(
            names(
                "/snap/discord/207/usr/share/discord/Discord",
                "Discord",
                "",
                None
            ),
            ["discord"]
        );
    }

    #[test]
    fn an_appimage_is_known_by_its_file_without_version_and_processor() {
        for (file, name) in [
            ("/home/a/LM-Studio-0.3.5-x64.AppImage", "lm-studio"),
            ("Pluely_1.2.0_amd64.AppImage", "pluely"),
            ("Cherry-Studio-2.2.11-linux-arm64.AppImage", "cherry-studio"),
            ("rustdesk-1.5.5-aarch64.AppImage", "rustdesk"),
            ("obs", "obs"),
            ("1.AppImage", "1"),
        ] {
            assert_eq!(image_name(file), name, "{file}");
        }
        assert!(unpacked_from_image("/tmp/.mount_Pluely8x/usr/bin/pluely"));
        assert!(!unpacked_from_image("/usr/bin/pluely"));
    }

    #[test]
    fn the_parent_is_found_behind_any_name() {
        assert_eq!(parent("12 (a) b) S 7 12 12 0"), 7);
        assert_eq!(parent(""), 0);
    }

    #[test]
    fn this_program_is_among_those_that_run() {
        let programs = running().expect("a list");
        let own = programs
            .iter()
            .find(|program| program.pid == std::process::id())
            .expect("this one");
        assert!(!own.of_another);
        assert!(!own.file.is_empty());
        assert!(own.parent > 0);
        // The system's own threads have no program.
        assert!(programs.iter().all(|program| !program.names.is_empty()));
    }
}
