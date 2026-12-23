//! A touchpad that is switched off, and the way back on.
//!
//! Versions up to 3.4.0 switched the touchpad off for the exam, and the pointer
//! with it. Today's lockdown leaves pointing devices alone. What an old version
//! left behind is put back from its journal, but the journal can be gone: before
//! 2.0.10 it was in `/tmp`, which is emptied at every start of the computer, and
//! outside GNOME there never was one. Nothing on the computer says who switched
//! the touchpad off, so the candidate is asked instead of guessing.
use super::{read_setting, settings_command, settings_written, CommandDeadlineExt};
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

const SCHEMA: &str = "org.gnome.desktop.peripherals.touchpad";
const KEY: &str = "send-events";

/// Where the touchpad is switched off.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SwitchedOff {
    /// In the settings of GNOME, which last.
    Setting,
    /// In the X server, until the person signs out.
    Devices(Vec<u32>),
}

/// The ids in a list such as
/// `⎜   ↳ SynPS/2 Synaptics TouchPad   id=14   [slave  pointer  (2)]`.
fn touchpads(list: &str) -> Vec<u32> {
    list.lines()
        .filter(|line| line.to_lowercase().contains("touchpad"))
        .filter_map(|line| line.split_once("id=")?.1.split_whitespace().next())
        .filter_map(|id| id.parse().ok())
        .collect()
}

/// Whether `xinput list-props` shows `Device Enabled (186): 0`.
fn device_is_off(properties: &str) -> bool {
    properties
        .lines()
        .filter_map(|line| line.trim().strip_prefix("Device Enabled ("))
        .any(|rest| {
            rest.split_once("):")
                .is_some_and(|(_, on)| on.trim() == "0")
        })
}

fn xinput(arguments: &[&str]) -> Option<String> {
    crate::process_runner::optional(|| {
        let output = Command::new("xinput")
            .args(arguments)
            .bounded_output()
            .ok()?;
        let text = String::from_utf8_lossy(&output.stdout).into_owned();
        output.status.success().then_some(text)
    })
}

fn is_gnome() -> bool {
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();
    let desktop = desktop.to_lowercase();
    desktop.contains("gnome") || desktop.contains("ubuntu")
}

fn find(
    gnome: bool,
    setting: impl FnOnce() -> Option<String>,
    mut xinput: impl FnMut(&[&str]) -> Option<String>,
) -> Option<SwitchedOff> {
    if gnome {
        // 'disabled-on-external-mouse' is somebody's choice, and never ours.
        return (setting()?.trim() == "'disabled'").then_some(SwitchedOff::Setting);
    }
    let mut off = touchpads(&xinput(&["list"])?);
    off.retain(|id| {
        xinput(&["list-props", &id.to_string()])
            .is_some_and(|properties| device_is_off(&properties))
    });
    (!off.is_empty()).then_some(SwitchedOff::Devices(off))
}

/// Reads only.
pub fn switched_off() -> Option<SwitchedOff> {
    find(is_gnome(), || read_setting("get", SCHEMA, KEY), xinput)
}

/// Whether the touchpad is on afterwards.
pub fn switch_on(place: &SwitchedOff) -> bool {
    match place {
        SwitchedOff::Setting => {
            let sent = settings_command("gsettings", &["set", SCHEMA, KEY, "'enabled'"]).is_some();
            // Until it is stored, our own reads show a value nobody else has.
            if !sent || !settings_written(Duration::from_secs(5)) {
                return false;
            }
        }
        SwitchedOff::Devices(ids) => {
            for id in ids {
                let _ = xinput(&["enable", &id.to_string()]);
            }
        }
    }
    switched_off().is_none()
}

fn answer_file() -> PathBuf {
    super::backup_path().join("touchpad-stays-off")
}

/// Whether the person said that the touchpad is off on purpose.
pub fn stays_off() -> bool {
    answer_file().exists()
}

/// Keep that answer, so that nobody is asked at every start.
pub fn keep_off() {
    let file = answer_file();
    let written = file
        .parent()
        .map_or(Ok(()), std::fs::create_dir_all)
        .and_then(|()| std::fs::write(&file, ""));
    if let Err(error) = written {
        eprintln!("AMS Access: cannot keep the answer about the touchpad: {error}");
    }
}

/// The touchpad is on: a later one that is off is a new question.
pub fn forget_answer() {
    let _ = std::fs::remove_file(answer_file());
}

#[cfg(test)]
mod tests {
    use super::*;

    const LIST: &str = "\
⎡ Virtual core pointer                    \tid=2\t[master pointer  (3)]
⎜   ↳ Logitech USB Mouse                  \tid=9\t[slave  pointer  (2)]
⎜   ↳ SynPS/2 Synaptics TouchPad          \tid=14\t[slave  pointer  (2)]
⎜   ↳ ELAN0501:00 04F3:3060 Touchpad      \tid=15\t[slave  pointer  (2)]
⎣ Virtual core keyboard                   \tid=3\t[master keyboard (2)]
";

    fn properties(on: u8) -> String {
        format!(
            "Device 'x':\n\tDevice Enabled (186):\t{on}\n\
             \tlibinput Send Events Mode Enabled (300):\t0, 0\n"
        )
    }

    #[test]
    fn a_touchpad_that_the_x_server_switched_off_is_found() {
        let found = find(
            false,
            || unreachable!("GNOME's setting means nothing elsewhere"),
            |arguments| match arguments {
                ["list"] => Some(LIST.into()),
                ["list-props", "14"] => Some(properties(0)),
                ["list-props", "15"] => Some(properties(1)),
                _ => unreachable!("{arguments:?}"),
            },
        );
        assert_eq!(found, Some(SwitchedOff::Devices(vec![14])));
    }

    #[test]
    fn a_working_touchpad_or_none_is_no_question() {
        let working = |arguments: &[&str]| match arguments {
            ["list"] => Some(LIST.into()),
            _ => Some(properties(1)),
        };
        assert_eq!(find(false, || None, working), None);
        assert_eq!(find(false, || None, |_| None), None);
        assert_eq!(find(false, || None, |_| Some("Mouse id=9".into())), None);
    }

    #[test]
    fn only_the_value_old_versions_wrote_counts_on_gnome() {
        let with = |value: Option<&str>| {
            let value = value.map(str::to_owned);
            find(true, || value, |_| unreachable!("GNOME has its setting"))
        };
        assert_eq!(with(Some("'disabled'\n")), Some(SwitchedOff::Setting));
        assert_eq!(with(Some("'enabled'")), None);
        assert_eq!(with(Some("'disabled-on-external-mouse'")), None);
        assert_eq!(with(None), None);
    }

    /// The journals of 2.0.x to 3.4.0, in both forms they were written in.
    #[test]
    fn the_journal_of_an_old_version_switches_the_touchpad_on_again() {
        let name = format!("gnome/{SCHEMA}/{KEY}");
        for journal in [
            format!("{name}\t'enabled'\n"),
            format!(r#"{{"{name}":"'enabled'"}}"#),
        ] {
            let saved = super::super::decode_backup(&journal).unwrap();
            let mut now = "'disabled'".to_owned();
            let mut settings = super::super::settings::Settings::new(|_, arguments| {
                match arguments {
                    ["list-schemas"] => return Some(SCHEMA.into()),
                    ["list-keys", _] => return Some(KEY.into()),
                    ["writable", ..] => return Some("true".into()),
                    ["set", _, _, value] => now = (*value).to_owned(),
                    _ => {}
                }
                Some(now.clone())
            });
            assert!(settings.restore(SCHEMA, KEY, &saved[&name]));
            assert!(settings.is_back(SCHEMA, KEY, &saved[&name]));
            drop(settings);
            assert_eq!(now, "'enabled'");
        }
    }
}
