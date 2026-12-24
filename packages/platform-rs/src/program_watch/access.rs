//! Programs that help people to see, hear, read, type or point: the one list for
//! Windows, macOS and Linux. **None of these names ever reaches staff**: it could tell
//! about a disability. What staff read at most is `NEUTRAL`.
//!
//! A name alone is not enough, or anybody could take one. It counts together with a
//! second sign: who signed the program on Windows and macOS, the folder of a package
//! on Linux. See `check` for what follows. In doubt a person is protected.
//!
//! Adding one: names are compared as in `list`. `confirmed` means that a source shows
//! the names and the second sign: the signature of what its maker offers (read
//! 2026-12-24), a package catalogue (winget, Scoop, Homebrew, Ubuntu), or a page about
//! real installations. Anything else goes into an entry without it.

use super::list::{plain, Named, System};

/// The only thing staff are told, and only if a lot of the exam was covered or the
/// window asks to be left out of recordings.
pub const NEUTRAL: &str = "A helper program from the system or for accessibility was over the exam";

/// Who signed a program.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Signer<'a> {
    /// The signature is good. On Windows the name in it, on macOS the team id.
    By(&'a str),
    /// It was looked at, and there is none.
    Nobody,
    /// It does not belong to what is there.
    Broken,
    /// Could not be read, or was not looked at.
    #[default]
    Unknown,
}

/// The second sign.
#[derive(Clone, Copy, Debug, Default)]
pub struct Proof<'a> {
    /// Windows and macOS.
    pub signer: Signer<'a>,
    /// Of the program file, with its folder. For a script, such as Orca, the path of
    /// the script and not that of Python.
    pub path: Option<&'a str>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// Not on this list.
    No,
    /// Name and second sign fit: `Sighting::helper`.
    Yes,
    /// It may be one, and nothing speaks against it: `Sighting::perhaps_helper`.
    Perhaps,
    /// It has the name, and the second sign says it is something else. An ordinary
    /// unknown program: `Sighting::unlisted`.
    False,
}

struct Tool {
    windows: &'static [&'static str],
    mac_ids: &'static [&'static str],
    mac_names: &'static [&'static str],
    /// Names of the program file.
    linux: &'static [&'static str],
    /// How the names in its signature begin, in whole words.
    makers: &'static [&'static str],
    /// The same for macOS.
    teams: &'static [&'static str],
    /// Its makers make nothing else, so that their signature is enough.
    only_this: bool,
    /// The program itself is known to be signed, not only what installs it.
    signed: bool,
    /// Comes with Windows, and counts only in a folder of Windows.
    of_windows: bool,
    confirmed: bool,
}

const GUESS: Tool = Tool {
    windows: &[],
    mac_ids: &[],
    mac_names: &[],
    linux: &[],
    makers: &[],
    teams: &[],
    only_this: false,
    signed: false,
    of_windows: false,
    confirmed: false,
};
const KNOWN: Tool = Tool {
    confirmed: true,
    ..GUESS
};

const TOOLS: &[Tool] = &[
    // Magnifier, Narrator, keyboards, Voice Access, Live Captions, Speech Recognition,
    // and what starts them.
    Tool {
        windows: &[
            "AtBroker",
            "LiveCaptions",
            "Magnify",
            "Narrator",
            "osk",
            "sapisvr",
            "sethc",
            "SpeechRuntime",
            "TabTip",
            "Utilman",
            "VoiceAccess",
        ],
        makers: &["Microsoft Windows", "Microsoft Corporation"],
        signed: true,
        of_windows: true,
        ..KNOWN
    },
    // NVDA. Names: Scoop. Signer: its installer. Windows lets only signed programs
    // read the windows of others.
    Tool {
        windows: &["nvda", "nvda_noUIAccess", "nvda_uiAccess"],
        makers: &["NV Access"],
        only_this: true,
        signed: true,
        ..KNOWN
    },
    // JAWS, ZoomText and Fusion. Names: processlibrary.com, spyshelter.com. Signer: the
    // installers of JAWS and Fusion (winget). Vispero and AI Squared: the names of the
    // same maker later and of ZoomText's earlier one.
    Tool {
        windows: &["jfw", "Zt", "ZtSecureLogon"],
        makers: &["Freedom Scientific", "Vispero", "AI Squared"],
        only_this: true,
        signed: true,
        ..KNOWN
    },
    Tool {
        windows: &["JAWS", "ZoomText", "Fusion"],
        ..GUESS
    },
    // SuperNova, Dolphin ScreenReader, EasyReader. Signer: the installer of EasyReader
    // (winget).
    Tool {
        windows: &["EasyReader"],
        makers: &["Dolphin Computer Access"],
        only_this: true,
        ..KNOWN
    },
    Tool {
        windows: &["SuperNova", "Dolphin ScreenReader"],
        ..GUESS
    },
    // Dragon. Names: the guide for administrators, file.net. Signer: freefixer.com.
    // Its maker belongs to Microsoft now.
    Tool {
        windows: &["natspeak", "dragonbar", "dgnuiasvr_x64", "dgnsvc"],
        makers: &["Nuance Communications", "Microsoft Corporation"],
        signed: true,
        ..KNOWN
    },
    // Talon. Homebrew, and the signatures of both downloads.
    Tool {
        windows: &["Talon"],
        mac_ids: &["com.talonvoice.Talon"],
        mac_names: &["Talon"],
        makers: &["Talon Voice"],
        teams: &["D7SCFBXQXZ"],
        only_this: true,
        ..KNOWN
    },
    // On Linux it is unpacked anywhere.
    Tool {
        linux: &["talon"],
        ..GUESS
    },
    // Dictation into any program. Names: Homebrew, winget. Signers: what their makers
    // offer for macOS, and for Windows the installers. The makers of the last two make
    // other programs as well.
    Tool {
        windows: &["Wispr Flow"],
        mac_ids: &["com.electron.wispr-flow"],
        mac_names: &["Wispr Flow"],
        makers: &["Wispr AI"],
        teams: &["C9VQZ78H85"],
        only_this: true,
        ..KNOWN
    },
    Tool {
        windows: &["superwhisper"],
        mac_ids: &["com.superduper.superwhisper"],
        mac_names: &["superwhisper"],
        makers: &["SuperUltra"],
        teams: &["XDP69BYUP9"],
        ..KNOWN
    },
    Tool {
        mac_ids: &["com.prakashjoshipax.VoiceInk"],
        mac_names: &["VoiceInk"],
        teams: &["V6J6A3VWY2"],
        ..KNOWN
    },
    Tool {
        mac_ids: &["com.goodsnooze.MacWhisper"],
        mac_names: &["MacWhisper"],
        teams: &["8Q7TMPA46J"],
        ..KNOWN
    },
    // OptiKey. Its releases on GitHub.
    Tool {
        windows: &[
            "OptiKey",
            "OptiKeyChat",
            "OptiKeyMouse",
            "OptiKeyPro",
            "OptiKeySymbol",
        ],
        makers: &["Open Source Developer Julius Sweetland"],
        only_this: true,
        ..KNOWN
    },
    // Tobii, eye control. file.net.
    Tool {
        windows: &["Tobii.EyeX.Engine"],
        makers: &["Tobii"],
        only_this: true,
        ..KNOWN
    },
    // Read&Write, Equatio. Name: advanceduninstaller.com. Signer: the installer of
    // Equatio (winget). Everway: its new name.
    Tool {
        windows: &["ReadAndWrite", "Equatio"],
        makers: &["Texthelp", "Everway"],
        only_this: true,
        ..KNOWN
    },
    // ClaroRead. Name: advanceduninstaller.com. Signer: freefixer.com. It belongs to
    // the maker of Read&Write now.
    Tool {
        windows: &["ClaroRead"],
        makers: &["Claro Software", "Texthelp", "Everway"],
        only_this: true,
        ..KNOWN
    },
    Tool {
        mac_names: &["Read&Write", "ReadAndWrite", "ClaroRead"],
        ..GUESS
    },
    // Keyman. Its source code, Homebrew, and the signature of its installer.
    Tool {
        windows: &["keyman", "kmshell"],
        mac_ids: &["keyman.inputmethod.Keyman"],
        mac_names: &["Keyman"],
        makers: &["Summer Institute of Linguistics", "SIL"],
        teams: &["3YE4W86L3G"],
        ..KNOWN
    },
    // Grid 3. Who signs it is not known for certain.
    Tool {
        windows: &["Grid 3"],
        makers: &["Smartbox Assistive Technology", "Sensory Software"],
        ..GUESS
    },
    Tool {
        windows: &["Balabolka", "Camera Mouse", "Kurzweil 3000"],
        ..GUESS
    },
    // The program files of the packages in Ubuntu 24.04.
    Tool {
        linux: &[
            "brltty",
            "brltty-hid",
            "caribou",
            "caribou-preferences",
            "dasher",
            "eviacam",
            "eviacamloader",
            "km-config",
            "kmag",
            "kmousetool",
            "kmouth",
            "magnus",
            "maliit-keyboard",
            "matchbox-keyboard",
            "mousetweaks",
            "onboard",
            "onboard-settings",
            "orca",
            "orca-dm-wrapper",
            "speech-dispatcher",
            "wvkbd-mobintl",
            "xvkbd",
            "xzoom",
        ],
        ..KNOWN
    },
    Tool {
        linux: &[
            "florence",
            "nerd-dictation",
            "plasma-keyboard",
            "squeekboard",
            "svkbd",
            "vmg",
        ],
        ..GUESS
    },
];

/// Only packages are put there.
const PACKAGES: &[&str] = &[
    "/usr/bin/",
    "/usr/sbin/",
    "/usr/lib/",
    "/usr/lib64/",
    "/usr/libexec/",
    "/usr/share/",
    "/bin/",
    "/sbin/",
    "/lib/",
    "/snap/",
    "/var/lib/flatpak/",
    "/nix/store/",
];

/// Where everybody can put something without the rights of an administrator.
const ANYBODY: &[&str] = &[
    "/home/",
    "/root/",
    "/tmp/",
    "/var/tmp/",
    "/dev/shm/",
    "/run/user/",
    "/run/media/",
    "/media/",
    "/mnt/",
];

/// Ask `list::find` first: a browser with the name of a screen reader is a browser.
pub fn check(system: System, named: &Named, proof: Proof) -> Access {
    // On Linux a window can say any name, so only the file counts.
    let file = proof.path.and_then(|path| path.rsplit('/').next());
    let names = match (system, file) {
        (System::Linux, Some(file)) => vec![file],
        _ => named.names.clone(),
    };
    let tools = |confirmed| TOOLS.iter().filter(move |tool| tool.confirmed == confirmed);
    let mut answer = Access::No;
    for tool in tools(true) {
        let has_name = tool.has_name(system, &names, named.bundle_id);
        let one = match system {
            System::Linux if has_name => in_package(proof.path),
            System::Linux => Access::No,
            _ => tool.signature(system, has_name, proof),
        };
        if one == Access::Yes {
            return one;
        }
        if one != Access::No && answer != Access::Perhaps {
            answer = one;
        }
    }
    match tools(false).any(|tool| tool.has_name(system, &names, named.bundle_id)) {
        true if proof.signer != Signer::Broken => Access::Perhaps,
        true => Access::False,
        false => answer,
    }
}

impl Tool {
    fn has_name(&self, system: System, names: &[&str], bundle_id: Option<&str>) -> bool {
        let known = match system {
            System::Windows => self.windows,
            System::Mac => self.mac_names,
            System::Linux => self.linux,
        };
        let has_id = system == System::Mac
            && bundle_id.is_some_and(|id| {
                let same = |known: &&str| known.eq_ignore_ascii_case(id.trim());
                self.mac_ids.iter().any(same)
            });
        has_id
            || names
                .iter()
                .any(|name| known.iter().any(|known| plain(known) == plain(name)))
    }

    /// `has_name`: it is called like this tool.
    fn signature(&self, system: System, has_name: bool, proof: Proof) -> Access {
        let signer = match proof.signer {
            Signer::By(signer) => signer,
            _ if !has_name => return Access::No,
            Signer::Broken => return Access::False,
            Signer::Nobody if self.signed => return Access::False,
            Signer::Nobody | Signer::Unknown => return Access::Perhaps,
        };
        let by_its_maker = match system {
            System::Mac => self.teams.contains(&signer),
            _ => self.makers.iter().any(|maker| begins_with(signer, maker)),
        };
        match (by_its_maker, has_name) {
            (true, _) if self.only_this => Access::Yes,
            (_, false) => Access::No,
            (false, true) => Access::False,
            (true, true) if self.of_windows => match proof.path.map(in_windows) {
                Some(true) => Access::Yes,
                Some(false) => Access::False,
                None => Access::Perhaps,
            },
            (true, true) => Access::Yes,
        }
    }
}

/// Whole words, so that "Tobiison" is not Tobii.
fn begins_with(signer: &str, maker: &str) -> bool {
    let words = |text: &str| -> Vec<String> {
        text.to_lowercase()
            .split(|c: char| !c.is_alphanumeric())
            .filter(|word| !word.is_empty())
            .map(str::to_string)
            .collect()
    };
    words(signer).starts_with(&words(maker))
}

/// A folder only an administrator can write to.
fn in_windows(path: &str) -> bool {
    let path = path.to_lowercase().replace('/', "\\");
    let path = path.strip_prefix(r"\\?\").unwrap_or(&path);
    let after_drive = path.get(1..).unwrap_or_default();
    !path.contains(r"\..\")
        && [
            r":\windows\",
            r":\program files\windowsapps\",
            r":\program files\common files\microsoft shared\ink\",
        ]
        .iter()
        .any(|folder| after_drive.starts_with(folder))
}

/// Linux: whether a file lies where only packages are put. `False`: anybody could have
/// put it there.
pub fn in_package(path: Option<&str>) -> Access {
    let Some(path) = path else {
        return Access::Perhaps;
    };
    let within = |folders: &[&str]| folders.iter().any(|folder| path.starts_with(folder));
    // A Flatpak for one person lies in the home folder.
    let own_flatpak = path.contains("/.local/share/flatpak/");
    if path.contains("/../") || (within(ANYBODY) && !own_flatpak) {
        Access::False
    } else if within(PACKAGES) {
        Access::Yes
    } else {
        Access::Perhaps
    }
}

#[cfg(test)]
mod tests;
