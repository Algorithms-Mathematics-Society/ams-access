//! The programs an exam knows by name: the one list for Windows, macOS and Linux.
//!
//! One entry per program, with its names on each system. Adding one:
//! * `key` never changes once it was sent. `name` is what people call it.
//! * Names are compared as a whole, without capitals, spaces and signs, so
//!   "Cheating Daddy" also finds `cheating-daddy.exe`. Never a part of a name.
//! * Is the name of an AI tool a word, a first name or shorter than five letters?
//!   Then set `common_word`: it counts only together with its maker or another
//!   sign. Never needed for `mac_ids`, which belong to one program. Is an honest
//!   program called the same? Then set `only_signed` as well.
//! * Never what a tool or a template leaves behind and many programs share, such as
//!   `electron.exe`, "GitHub, Inc." or "Self published". That is also true of an id
//!   nobody chose: `com.electron.meeting-notes` is what electron-builder gives every
//!   app whose package is called `meeting-notes`. Such a program is found by its name.
//! * `confirmed` means that a source shows the program under all names of the entry:
//!   its maker, a package catalogue (Homebrew, Scoop), a real installation, or the
//!   lists that have blocked it so far. A guessed name goes into an entry of its own
//!   with the same `key`. It never blocks and is never more than a note.
//! * No accessibility tool, ever: its name could tell about a disability. They have a
//!   list of their own, `access`.
//!
//! What has to be closed before an exam: here only what `has_to_be_closed` says. The
//! `RESTRICTED` lists of each system stay what they are.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Category {
    AiTool,
    Remote,
    Recorder,
    Chat,
    Browser,
    Editor,
    Vm,
    Debug,
    Launcher,
    Other,
}

impl Category {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::AiTool => "ai_tool",
            Self::Remote => "remote",
            Self::Recorder => "recorder",
            Self::Chat => "chat",
            Self::Browser => "browser",
            Self::Editor => "editor",
            Self::Vm => "vm",
            Self::Debug => "debug",
            Self::Launcher => "launcher",
            Self::Other => "other",
        }
    }

    /// Whether it works without a window, so that running is worth a note. For all
    /// others a program in the background is nothing.
    pub const fn works_unseen(self) -> bool {
        matches!(self, Self::AiTool | Self::Remote | Self::Recorder)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct Listed {
    pub key: &'static str,
    pub name: &'static str,
    pub category: Category,
    /// Made for hidden help in interviews and exams.
    pub made_to_hide: bool,
    /// File name without `.exe`, original file name, product or description.
    pub windows: &'static [&'static str],
    /// Bundle ids. They stay when somebody renames the app.
    pub mac_ids: &'static [&'static str],
    /// Names of the program file.
    pub mac_names: &'static [&'static str],
    /// Names of the program file, of the window class or of the Snap or Flatpak.
    pub linux: &'static [&'static str],
    /// How the name of its maker begins, in the signature or the file.
    pub makers: &'static [&'static str],
    pub common_word: bool,
    /// Honest programs have the same name: a name counts only together with its maker,
    /// whatever else is odd. A bundle id counts alone.
    pub only_signed: bool,
    /// On Windows its maker is enough, whatever the program is called.
    pub maker_alone: bool,
    pub confirmed: bool,
}

impl Listed {
    /// Whether nobody starts an exam while it runs, unless staff allow it. Never
    /// because of a guessed name.
    pub const fn has_to_be_closed(&self) -> bool {
        self.made_to_hide && self.confirmed
    }

    /// How the candidate is asked to close it: with the name of its file if that is
    /// another one, or if nothing but the name speaks for this program. Somebody with an
    /// honest program of that name can then tell staff which one it is.
    pub fn name_to_close(&self, system: System, file: &str) -> String {
        let names = match system {
            System::Windows => self.windows,
            System::Mac => self.mac_names,
            System::Linux => self.linux,
        };
        let same = |name: &&str| plain(name) == plain(file);
        let known = names.iter().any(same) || same(&self.name);
        let only_a_name = system == System::Windows && self.makers.is_empty();
        if is_blank(file) || (known && !only_a_name) {
            self.name.to_string()
        } else {
            format!("{} (running as {file})", self.name)
        }
    }
}

const NOTHING: Listed = Listed {
    key: "",
    name: "",
    category: Category::Other,
    made_to_hide: false,
    windows: &[],
    mac_ids: &[],
    mac_names: &[],
    linux: &[],
    makers: &[],
    common_word: false,
    only_signed: false,
    maker_alone: false,
    confirmed: false,
};

const fn of(category: Category) -> Listed {
    Listed {
        category,
        ..NOTHING
    }
}

const HIDDEN_HELP: Listed = Listed {
    made_to_hide: true,
    ..AI_TOOL
};
const AI_TOOL: Listed = of(Category::AiTool);
const REMOTE: Listed = of(Category::Remote);
const RECORDER: Listed = of(Category::Recorder);
const BROWSER: Listed = of(Category::Browser);
const CHAT: Listed = of(Category::Chat);
const EDITOR: Listed = of(Category::Editor);
const VM: Listed = of(Category::Vm);
const DEBUG: Listed = of(Category::Debug);
const LAUNCHER: Listed = of(Category::Launcher);
const OTHER: Listed = of(Category::Other);

pub const PROGRAMS: &[Listed] = &[
    // -- Made to help unseen in interviews and exams.
    // The confirmed names, ids and signers of these were read in the makers' own
    // installers on 2026-12-24. Other versions may have other ones.
    Listed {
        key: "cluely",
        name: "Cluely",
        windows: &["Cluely"],
        mac_ids: &["com.cluely.app.april22"],
        mac_names: &["Cluely (New)"],
        makers: &["Cluely"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "cluely",
        name: "Cluely",
        windows: &["Cluely"],
        mac_names: &["Cluely"],
        makers: &["Cluely"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "interview_coder",
        name: "Interview Coder",
        windows: &["interviewcoder"],
        mac_ids: &["com.interviewcoder.app"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "interview_coder",
        name: "Interview Coder",
        windows: &["Interview Coder"],
        mac_names: &["Interview Coder"],
        makers: &["Interview Coder"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "leetcode_wizard",
        name: "LeetCode Wizard",
        windows: &["Leetcode Wizard"],
        mac_ids: &["com.leetcode-wizard.desktop-app"],
        mac_names: &["Leetcode Wizard"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "leetcode_wizard",
        name: "LeetCode Wizard",
        windows: &["LeetCode Wizard"],
        mac_names: &["LeetCode Wizard"],
        makers: &["LeetCode Wizard"],
        ..HIDDEN_HELP
    },
    // FRAI: how a page of its maker calls it. The version that was read does not.
    Listed {
        key: "final_round",
        name: "Final Round AI",
        windows: &["Final Round", "FRAI"],
        mac_ids: &["com.finalround.desktop"],
        mac_names: &["Final Round", "FRAI"],
        makers: &["Final Round AI"],
        common_word: true,
        only_signed: true,
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "final_round",
        name: "Final Round AI",
        windows: &["Final Round AI"],
        mac_names: &["Final Round AI"],
        makers: &["Final Round AI"],
        ..HIDDEN_HELP
    },
    // An honest program is called LockedIn too.
    Listed {
        key: "lockedin",
        name: "LockedIn AI",
        windows: &["LockedIn"],
        mac_ids: &["com.lockedindesktopapp"],
        mac_names: &["LockedIn"],
        makers: &["Cyber Gravity"],
        common_word: true,
        only_signed: true,
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "lockedin",
        name: "LockedIn AI",
        windows: &["LockedIn AI"],
        mac_names: &["LockedIn AI"],
        makers: &["LockedIn AI"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "parakeet",
        name: "Parakeet AI",
        mac_ids: &["org.parakeetai.ParakeetAI"],
        mac_names: &["ParakeetAI"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    // On Windows the signature does not tell which of its maker's programs it is.
    Listed {
        key: "parakeetai_maker",
        name: "A program by PARAKEETAI d.o.o.",
        makers: &["ParakeetAI"],
        maker_alone: true,
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "parakeet",
        name: "Parakeet AI",
        windows: &["Parakeet AI"],
        mac_names: &["Parakeet AI"],
        makers: &["Parakeet AI"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "sensei",
        name: "Sensei AI",
        windows: &["Sensei AI"],
        mac_names: &["Sensei AI"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "shadecoder",
        name: "ShadeCoder",
        windows: &["ShadeCoder"],
        mac_ids: &["com.shadecoder.app"],
        mac_names: &["ShadeCoder"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "verve",
        name: "Verve AI",
        windows: &["Verve AI"],
        mac_names: &["Verve AI"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "interview_sidekick",
        name: "Interview Sidekick",
        windows: &["Interview Sidekick"],
        mac_names: &["Interview Sidekick"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "chiku",
        name: "Chiku AI",
        windows: &["Chiku AI"],
        mac_names: &["Chiku AI"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "cloakai",
        name: "CloakAI",
        windows: &["CloakAI"],
        mac_names: &["CloakAI"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "ntro",
        name: "Ntro.io",
        windows: &["Ntro.io"],
        mac_names: &["Ntro.io"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "linkjob",
        name: "Linkjob AI",
        windows: &["Linkjob AI"],
        mac_names: &["Linkjob AI"],
        ..HIDDEN_HELP
    },
    Listed {
        key: "ultracode",
        name: "UltraCode AI",
        windows: &["ULTRACODE"],
        mac_ids: &["com.ultracode.ai"],
        mac_names: &["ULTRACODE"],
        makers: &["Ultracode"],
        common_word: true,
        only_signed: true,
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "ultracode",
        name: "UltraCode AI",
        windows: &["Ultracode"],
        mac_names: &["Ultracode"],
        common_word: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "ghostdesk",
        name: "GhostDesk",
        windows: &["GhostDesk"],
        mac_names: &["GhostDesk"],
        common_word: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "cloakly",
        name: "Cloakly",
        windows: &["Cloakly"],
        mac_names: &["Cloakly"],
        common_word: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "cheating_daddy",
        name: "Cheating Daddy",
        windows: &["Cheating Daddy"],
        mac_names: &["Cheating Daddy"],
        linux: &["Cheating Daddy"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    // The same program under a name that is meant to look like the system.
    Listed {
        key: "cheating_daddy",
        name: "Cheating Daddy",
        windows: &["system-host"],
        mac_names: &["system-host"],
        common_word: true,
        confirmed: true,
        ..HIDDEN_HELP
    },
    // Its bundle id is that of an Apple service, so it is no way to find it.
    Listed {
        key: "natively",
        name: "Natively",
        windows: &["Natively"],
        mac_names: &["Natively"],
        makers: &["Natively"],
        common_word: true,
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "pluely",
        name: "Pluely",
        windows: &["Pluely"],
        mac_ids: &["com.srikanthnani.pluely"],
        mac_names: &["Pluely"],
        linux: &["Pluely"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "meeting_notes_coder",
        name: "Meeting Notes Coder",
        windows: &["Meeting Notes Coder"],
        mac_names: &["Meeting Notes Coder"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "opencluely",
        name: "OpenCluely",
        windows: &["OpenCluely"],
        mac_ids: &["dev.opencluely.app"],
        mac_names: &["OpenCluely"],
        linux: &["OpenCluely"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    Listed {
        key: "ghostbar",
        name: "Ghostbar",
        mac_ids: &["com.local.ghostbar"],
        mac_names: &["Ghostbar"],
        confirmed: true,
        ..HIDDEN_HELP
    },
    // -- Assistants.
    Listed {
        key: "chatgpt",
        name: "ChatGPT",
        windows: &["ChatGPT"],
        mac_ids: &["com.openai.codex", "com.openai.chat"],
        mac_names: &["ChatGPT"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "claude",
        name: "Claude",
        windows: &["Claude"],
        mac_ids: &["com.anthropic.claudefordesktop"],
        mac_names: &["Claude"],
        makers: &["Anthropic"],
        common_word: true,
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "perplexity",
        name: "Perplexity",
        mac_ids: &["ai.perplexity.macv3"],
        mac_names: &["Perplexity"],
        makers: &["Perplexity"],
        common_word: true,
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "perplexity",
        name: "Perplexity",
        windows: &["Perplexity"],
        mac_ids: &["ai.perplexity.mac"],
        makers: &["Perplexity"],
        common_word: true,
        ..AI_TOOL
    },
    Listed {
        key: "gemini",
        name: "Gemini",
        windows: &["Gemini"],
        mac_names: &["Gemini"],
        makers: &["Google"],
        common_word: true,
        ..AI_TOOL
    },
    Listed {
        key: "grok",
        name: "Grok",
        windows: &["Grok"],
        mac_names: &["Grok"],
        makers: &["xAI", "X.AI"],
        common_word: true,
        ..AI_TOOL
    },
    Listed {
        key: "copilot",
        name: "Microsoft Copilot",
        windows: &["Copilot", "Microsoft Copilot"],
        mac_names: &["Copilot", "Microsoft Copilot"],
        makers: &["Microsoft"],
        common_word: true,
        ..AI_TOOL
    },
    // -- Language models that run on the computer itself. People have them for honest
    // reasons.
    Listed {
        key: "ollama",
        name: "Ollama",
        windows: &["Ollama", "Ollama app"],
        mac_names: &["Ollama"],
        linux: &["Ollama"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "lm_studio",
        name: "LM Studio",
        mac_ids: &["ai.elementlabs.lmstudio"],
        mac_names: &["LM Studio"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "lm_studio",
        name: "LM Studio",
        windows: &["LM Studio"],
        linux: &["LM Studio"],
        ..AI_TOOL
    },
    Listed {
        key: "gpt4all",
        name: "GPT4All",
        windows: &["GPT4All"],
        mac_names: &["GPT4All"],
        linux: &["GPT4All"],
        ..AI_TOOL
    },
    Listed {
        key: "koboldcpp",
        name: "KoboldCpp",
        windows: &["KoboldCpp"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "koboldcpp",
        name: "KoboldCpp",
        mac_names: &["KoboldCpp"],
        linux: &["KoboldCpp"],
        ..AI_TOOL
    },
    Listed {
        key: "llama_cpp",
        name: "llama.cpp",
        windows: &["llama-server"],
        mac_names: &["llama-server"],
        linux: &["llama-server"],
        ..AI_TOOL
    },
    Listed {
        key: "anythingllm",
        name: "AnythingLLM",
        windows: &["AnythingLLM"],
        mac_ids: &["com.anythingllm"],
        mac_names: &["AnythingLLM"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "anythingllm",
        name: "AnythingLLM",
        linux: &["AnythingLLM"],
        ..AI_TOOL
    },
    Listed {
        key: "msty",
        name: "Msty",
        mac_ids: &["app.msty.app"],
        mac_names: &["Msty"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "msty",
        name: "Msty",
        windows: &["Msty"],
        linux: &["Msty"],
        ..AI_TOOL
    },
    Listed {
        key: "jan",
        name: "Jan",
        mac_ids: &["jan.ai.app"],
        mac_names: &["Jan"],
        common_word: true,
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "jan",
        name: "Jan",
        windows: &["Jan"],
        linux: &["Jan"],
        common_word: true,
        ..AI_TOOL
    },
    // -- Remote control, and other screens inside this one.
    Listed {
        key: "teamviewer",
        name: "TeamViewer",
        windows: &["TeamViewer", "TeamViewerHost"],
        mac_ids: &["com.teamviewer.TeamViewer"],
        mac_names: &["TeamViewer"],
        linux: &["TeamViewer"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "anydesk",
        name: "AnyDesk",
        windows: &["AnyDesk"],
        mac_ids: &["com.philandro.anydesk"],
        mac_names: &["AnyDesk"],
        linux: &["AnyDesk"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "rustdesk",
        name: "RustDesk",
        windows: &["RustDesk"],
        mac_ids: &["com.carriez.rustdesk"],
        mac_names: &["RustDesk"],
        linux: &["RustDesk"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "parsec",
        name: "Parsec",
        windows: &["parsecd", "parsec"],
        mac_ids: &["tv.parsec.www"],
        linux: &["parsecd", "parsec"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "nomachine",
        name: "NoMachine",
        windows: &["NoMachine", "nxplayer"],
        mac_ids: &["com.nomachine.nxdock"],
        linux: &["NoMachine"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "nomachine",
        name: "NoMachine",
        mac_names: &["NoMachine", "nxplayer"],
        linux: &["nxplayer"],
        ..REMOTE
    },
    Listed {
        key: "vnc_viewer",
        name: "VNC Viewer",
        windows: &["vncviewer", "tvnviewer"],
        mac_names: &["vncviewer"],
        linux: &["vncviewer"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "vnc_viewer",
        name: "VNC Viewer",
        mac_ids: &["com.realvnc.vncviewer"],
        mac_names: &["VNC Viewer"],
        ..REMOTE
    },
    Listed {
        key: "remote_desktop",
        name: "Remote Desktop",
        windows: &["mstsc"],
        mac_ids: &["com.microsoft.rdc.macos"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "screen_sharing",
        name: "Screen Sharing",
        mac_ids: &["com.apple.ScreenSharing"],
        mac_names: &["Screen Sharing"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "iphone_mirroring",
        name: "iPhone Mirroring",
        mac_ids: &["com.apple.ScreenContinuity"],
        mac_names: &["iPhone Mirroring"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "scrcpy",
        name: "scrcpy",
        windows: &["scrcpy"],
        mac_names: &["scrcpy"],
        linux: &["scrcpy"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "remote_desktop_manager",
        name: "Remote Desktop Manager",
        windows: &["RemoteDesktopManager"],
        confirmed: true,
        ..REMOTE
    },
    // -- Screen recorders.
    Listed {
        key: "obs",
        name: "OBS Studio",
        windows: &["obs64", "obs32", "obs", "OBS Studio"],
        mac_ids: &["com.obsproject.obs-studio"],
        mac_names: &["OBS"],
        linux: &["obs", "obs-studio"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "loom",
        name: "Loom",
        windows: &["Loom"],
        mac_ids: &["com.loom.desktop", "com.loom.desktop.native"],
        mac_names: &["Loom"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "quicktime",
        name: "QuickTime Player",
        mac_ids: &["com.apple.QuickTimePlayerX"],
        mac_names: &["QuickTime Player"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "cleanshot",
        name: "CleanShot X",
        mac_ids: &["pl.maketheweb.cleanshotx"],
        mac_names: &["CleanShot X"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "kap",
        name: "Kap",
        mac_ids: &["com.wulkano.kap"],
        mac_names: &["Kap"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "camtasia",
        name: "Camtasia",
        windows: &["Camtasia"],
        mac_names: &["Camtasia"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "bandicam",
        name: "Bandicam",
        windows: &["Bandicam"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "fraps",
        name: "Fraps",
        windows: &["Fraps"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "dxtory",
        name: "Dxtory",
        windows: &["Dxtory"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "xsplit",
        name: "XSplit",
        windows: &["XSplit.Broadcaster", "XSplit.Gamecaster"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "mirillis_action",
        name: "Mirillis Action!",
        windows: &["Action"],
        makers: &["Mirillis"],
        common_word: true,
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "medal",
        name: "Medal",
        windows: &["Medal"],
        makers: &["Medal"],
        common_word: true,
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "flashback",
        name: "FlashBack",
        windows: &["FlashBack"],
        makers: &["Blueberry"],
        common_word: true,
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "recordit",
        name: "Recordit",
        windows: &["Recordit"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "screenpresso",
        name: "Screenpresso",
        windows: &["Screenpresso"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "sharex",
        name: "ShareX",
        windows: &["ShareX"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "lightshot",
        name: "Lightshot",
        windows: &["Lightshot"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "greenshot",
        name: "Greenshot",
        windows: &["Greenshot"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "snagit",
        name: "Snagit",
        windows: &["Snagit32", "Snagit64", "SnagitEditor"],
        confirmed: true,
        ..RECORDER
    },
    // -- Browsers. Their makers make other programs too, so a maker is no sign here.
    Listed {
        key: "chrome",
        name: "Google Chrome",
        windows: &["chrome"],
        mac_ids: &["com.google.Chrome"],
        mac_names: &["Google Chrome"],
        linux: &["chrome", "google-chrome"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "edge",
        name: "Microsoft Edge",
        windows: &["msedge"],
        mac_ids: &["com.microsoft.edgemac"],
        mac_names: &["Microsoft Edge"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "edge",
        name: "Microsoft Edge",
        linux: &["msedge", "microsoft-edge"],
        ..BROWSER
    },
    Listed {
        key: "safari",
        name: "Safari",
        mac_ids: &["com.apple.Safari"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "firefox",
        name: "Firefox",
        windows: &["firefox"],
        mac_ids: &["org.mozilla.firefox"],
        mac_names: &["firefox"],
        linux: &["firefox"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "chromium",
        name: "Chromium",
        mac_ids: &["org.chromium.Chromium"],
        mac_names: &["Chromium"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "chromium",
        name: "Chromium",
        windows: &["chromium"],
        linux: &["chromium", "chromium-browser"],
        ..BROWSER
    },
    Listed {
        key: "brave",
        name: "Brave",
        windows: &["brave"],
        mac_ids: &["com.brave.Browser"],
        mac_names: &["Brave Browser"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "brave",
        name: "Brave",
        windows: &["Brave Browser"],
        linux: &["brave", "brave-browser"],
        ..BROWSER
    },
    Listed {
        key: "opera",
        name: "Opera",
        windows: &["opera"],
        mac_ids: &["com.operasoftware.Opera"],
        mac_names: &["opera"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "opera",
        name: "Opera",
        mac_ids: &["com.operasoftware.OperaGX"],
        linux: &["opera"],
        ..BROWSER
    },
    Listed {
        key: "vivaldi",
        name: "Vivaldi",
        windows: &["Vivaldi"],
        mac_ids: &["com.vivaldi.Vivaldi"],
        mac_names: &["Vivaldi"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "vivaldi",
        name: "Vivaldi",
        linux: &["vivaldi", "vivaldi-bin"],
        ..BROWSER
    },
    Listed {
        key: "arc",
        name: "Arc",
        mac_ids: &["company.thebrowser.Browser"],
        mac_names: &["Arc"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "arc",
        name: "Arc",
        windows: &["Arc"],
        ..BROWSER
    },
    Listed {
        key: "dia",
        name: "Dia",
        mac_ids: &["company.thebrowser.dia"],
        mac_names: &["Dia"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "comet",
        name: "Comet",
        mac_ids: &["ai.perplexity.comet"],
        mac_names: &["Comet"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "comet",
        name: "Comet",
        windows: &["comet"],
        ..BROWSER
    },
    Listed {
        key: "atlas",
        name: "ChatGPT Atlas",
        mac_ids: &["com.openai.atlas"],
        mac_names: &["ChatGPT Atlas"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "atlas",
        name: "ChatGPT Atlas",
        windows: &["ChatGPT Atlas"],
        ..BROWSER
    },
    Listed {
        key: "duckduckgo",
        name: "DuckDuckGo",
        mac_ids: &["com.duckduckgo.macos.browser"],
        mac_names: &["DuckDuckGo"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "duckduckgo",
        name: "DuckDuckGo",
        windows: &["DuckDuckGo"],
        ..BROWSER
    },
    Listed {
        key: "orion",
        name: "Orion",
        mac_ids: &["com.kagi.kagimacOS"],
        mac_names: &["Orion"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "tor",
        name: "Tor Browser",
        mac_ids: &["org.torproject.torbrowser"],
        mac_names: &["Tor Browser"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "tor",
        name: "Tor Browser",
        windows: &["Tor Browser"],
        ..BROWSER
    },
    Listed {
        key: "zen",
        name: "Zen Browser",
        windows: &["zen"],
        mac_ids: &["app.zen-browser.zen"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "zen",
        name: "Zen Browser",
        windows: &["Zen Browser"],
        linux: &["zen-browser"],
        ..BROWSER
    },
    // -- Chat and calls.
    Listed {
        key: "discord",
        name: "Discord",
        windows: &["Discord"],
        mac_ids: &["com.hnc.Discord"],
        mac_names: &["Discord"],
        linux: &["Discord"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "slack",
        name: "Slack",
        windows: &["Slack"],
        mac_ids: &["com.tinyspeck.slackmacgap"],
        mac_names: &["Slack"],
        linux: &["Slack"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "whatsapp",
        name: "WhatsApp",
        windows: &["WhatsApp"],
        mac_ids: &["net.whatsapp.WhatsApp"],
        mac_names: &["WhatsApp"],
        linux: &["whatsapp-for-linux"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "whatsapp",
        name: "WhatsApp",
        windows: &["WhatsApp.Root"],
        ..CHAT
    },
    Listed {
        key: "telegram",
        name: "Telegram",
        windows: &["Telegram"],
        mac_ids: &["ru.keepcoder.Telegram", "com.tdesktop.Telegram"],
        mac_names: &["Telegram", "Telegram Desktop"],
        linux: &["telegram-desktop", "telegram"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "telegram",
        name: "Telegram",
        windows: &["Telegram Desktop"],
        ..CHAT
    },
    Listed {
        key: "signal",
        name: "Signal",
        windows: &["Signal"],
        mac_ids: &["org.whispersystems.signal-desktop"],
        mac_names: &["Signal"],
        linux: &["signal-desktop"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "teams",
        name: "Microsoft Teams",
        windows: &["ms-teams", "Teams"],
        mac_ids: &["com.microsoft.teams", "com.microsoft.teams2"],
        mac_names: &["Microsoft Teams", "Teams"],
        linux: &["teams"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "teams",
        name: "Microsoft Teams",
        windows: &["Microsoft Teams"],
        linux: &["teams-for-linux"],
        ..CHAT
    },
    Listed {
        key: "zoom",
        name: "Zoom",
        windows: &["Zoom"],
        mac_ids: &["us.zoom.xos"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "zoom",
        name: "Zoom",
        linux: &["zoom"],
        ..CHAT
    },
    Listed {
        key: "skype",
        name: "Skype",
        windows: &["Skype"],
        mac_ids: &["com.skype.skype"],
        mac_names: &["Skype"],
        linux: &["Skype"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "webex",
        name: "Webex",
        windows: &["Webex", "CiscoCollabHost"],
        mac_ids: &["Cisco-Systems.Spark"],
        mac_names: &["Webex"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "webex",
        name: "Webex",
        linux: &["webex"],
        ..CHAT
    },
    Listed {
        key: "messages",
        name: "Messages",
        mac_ids: &["com.apple.MobileSMS"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "facetime",
        name: "FaceTime",
        mac_ids: &["com.apple.FaceTime"],
        confirmed: true,
        ..CHAT
    },
    // -- Editors, most of them with an assistant inside.
    Listed {
        key: "vscode",
        name: "Visual Studio Code",
        mac_ids: &["com.microsoft.VSCode"],
        mac_names: &["Visual Studio Code"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "vscode",
        name: "Visual Studio Code",
        windows: &["Visual Studio Code"],
        ..EDITOR
    },
    Listed {
        key: "vscode",
        name: "Visual Studio Code",
        windows: &["Code"],
        linux: &["code"],
        makers: &["Microsoft"],
        common_word: true,
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "cursor",
        name: "Cursor",
        windows: &["Cursor"],
        linux: &["cursor"],
        makers: &["Anysphere"],
        common_word: true,
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "cursor",
        name: "Cursor",
        mac_ids: &["com.todesktop.230313mzl4w4u92"],
        mac_names: &["Cursor"],
        common_word: true,
        ..EDITOR
    },
    Listed {
        key: "windsurf",
        name: "Windsurf",
        windows: &["Windsurf"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "windsurf",
        name: "Windsurf",
        mac_ids: &["com.exafunction.windsurf"],
        mac_names: &["Windsurf"],
        linux: &["windsurf"],
        ..EDITOR
    },
    Listed {
        key: "antigravity",
        name: "Antigravity",
        windows: &["Antigravity"],
        mac_ids: &["com.google.antigravity"],
        mac_names: &["Antigravity"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "antigravity",
        name: "Antigravity",
        linux: &["antigravity"],
        ..EDITOR
    },
    Listed {
        key: "trae",
        name: "Trae",
        windows: &["Trae"],
        mac_ids: &["com.trae.app"],
        mac_names: &["Trae"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "kiro",
        name: "Kiro",
        windows: &["Kiro"],
        mac_ids: &["dev.kiro.desktop"],
        mac_names: &["Kiro"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "zed",
        name: "Zed",
        windows: &["Zed"],
        mac_ids: &["dev.zed.Zed"],
        mac_names: &["Zed"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "zed",
        name: "Zed",
        linux: &["zed-editor"],
        ..EDITOR
    },
    Listed {
        key: "intellij",
        name: "IntelliJ IDEA",
        windows: &["idea64"],
        mac_ids: &["com.jetbrains.intellij"],
        mac_names: &["IntelliJ IDEA"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "intellij",
        name: "IntelliJ IDEA",
        windows: &["IntelliJ IDEA"],
        mac_ids: &["com.jetbrains.intellij.ce"],
        ..EDITOR
    },
    Listed {
        key: "pycharm",
        name: "PyCharm",
        windows: &["pycharm64"],
        mac_ids: &["com.jetbrains.pycharm"],
        mac_names: &["PyCharm"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "pycharm",
        name: "PyCharm",
        windows: &["PyCharm"],
        mac_ids: &["com.jetbrains.pycharm.ce"],
        ..EDITOR
    },
    Listed {
        key: "clion",
        name: "CLion",
        windows: &["clion64"],
        mac_ids: &["com.jetbrains.CLion"],
        mac_names: &["CLion"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "clion",
        name: "CLion",
        windows: &["CLion"],
        ..EDITOR
    },
    Listed {
        key: "xcode",
        name: "Xcode",
        mac_ids: &["com.apple.dt.Xcode"],
        confirmed: true,
        ..EDITOR
    },
    // -- Virtual computers.
    Listed {
        key: "virtualbox",
        name: "VirtualBox",
        windows: &["VirtualBox"],
        confirmed: true,
        ..VM
    },
    Listed {
        key: "virtualbox",
        name: "VirtualBox",
        windows: &["VirtualBoxVM"],
        mac_ids: &[
            "org.virtualbox.app.VirtualBox",
            "org.virtualbox.app.VirtualBoxVM",
        ],
        mac_names: &["VirtualBox", "VirtualBoxVM"],
        linux: &["VirtualBox", "VirtualBoxVM"],
        ..VM
    },
    Listed {
        key: "vmware",
        name: "VMware",
        mac_names: &["VMware Fusion"],
        confirmed: true,
        ..VM
    },
    Listed {
        key: "vmware",
        name: "VMware",
        windows: &["vmware", "vmplayer"],
        mac_ids: &["com.vmware.fusion"],
        linux: &["vmware", "vmplayer"],
        ..VM
    },
    Listed {
        key: "parallels",
        name: "Parallels Desktop",
        mac_ids: &["com.parallels.desktop.console"],
        mac_names: &["Parallels Desktop"],
        confirmed: true,
        ..VM
    },
    Listed {
        key: "utm",
        name: "UTM",
        mac_ids: &["com.utmapp.UTM"],
        mac_names: &["UTM"],
        confirmed: true,
        ..VM
    },
    // -- Programs that look into others or into the network.
    Listed {
        key: "wireshark",
        name: "Wireshark",
        windows: &["Wireshark"],
        mac_ids: &["org.wireshark.Wireshark"],
        mac_names: &["Wireshark"],
        linux: &["Wireshark"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "charles",
        name: "Charles",
        windows: &["Charles"],
        mac_ids: &["com.xk72.Charles"],
        mac_names: &["Charles"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "proxyman",
        name: "Proxyman",
        mac_ids: &["com.proxyman.NSProxy"],
        mac_names: &["Proxyman"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "proxyman",
        name: "Proxyman",
        windows: &["Proxyman"],
        ..DEBUG
    },
    Listed {
        key: "fiddler",
        name: "Fiddler",
        windows: &["Fiddler"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "fiddler",
        name: "Fiddler",
        windows: &["Fiddler Everywhere"],
        mac_names: &["Fiddler Everywhere"],
        ..DEBUG
    },
    Listed {
        key: "cheat_engine",
        name: "Cheat Engine",
        windows: &["cheatengine", "cheatengine-x86_64", "Cheat Engine"],
        linux: &["cheatengine"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "x64dbg",
        name: "x64dbg",
        windows: &["x64dbg", "x32dbg"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "ollydbg",
        name: "OllyDbg",
        windows: &["ollydbg"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "process_hacker",
        name: "Process Hacker",
        windows: &["ProcessHacker"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "process_explorer",
        name: "Process Explorer",
        windows: &["procexp", "procexp64"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "mitmproxy",
        name: "mitmproxy",
        windows: &["mitmproxy", "mitmdump", "mitmweb"],
        confirmed: true,
        ..DEBUG
    },
    Listed {
        key: "ngrok",
        name: "ngrok",
        windows: &["ngrok"],
        confirmed: true,
        ..DEBUG
    },
    // -- Command windows and launchers.
    Listed {
        key: "raycast",
        name: "Raycast",
        mac_ids: &["com.raycast.macos"],
        mac_names: &["Raycast"],
        confirmed: true,
        ..LAUNCHER
    },
    Listed {
        key: "raycast",
        name: "Raycast",
        windows: &["Raycast"],
        ..LAUNCHER
    },
    Listed {
        key: "alfred",
        name: "Alfred",
        mac_ids: &["com.runningwithcrayons.Alfred"],
        confirmed: true,
        ..LAUNCHER
    },
    Listed {
        key: "terminal",
        name: "Terminal",
        windows: &["WindowsTerminal"],
        mac_ids: &["com.apple.Terminal"],
        mac_names: &["Terminal"],
        confirmed: true,
        ..OTHER
    },
    Listed {
        key: "iterm",
        name: "iTerm2",
        mac_ids: &["com.googlecode.iterm2"],
        mac_names: &["iTerm2", "iTerm"],
        confirmed: true,
        ..OTHER
    },
    Listed {
        key: "overwolf",
        name: "Overwolf",
        windows: &["Overwolf"],
        confirmed: true,
        ..OTHER
    },
    // -- Names on Linux: program files of the Debian and Ubuntu packages, ids and
    // commands on Flathub, names on Snapcraft, the files the makers publish, and what
    // was closed there so far. The names above count as well.
    Listed {
        key: "chatgpt",
        name: "ChatGPT",
        linux: &["ChatGPT", "chatgpt-desktop"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "claude",
        name: "Claude",
        linux: &["claude-desktop", "claude-desktop-unofficial"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "copilot",
        name: "Microsoft Copilot",
        linux: &["copilot-desktop"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "gemini",
        name: "Gemini",
        linux: &["gemini-desktop"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "alpaca",
        name: "Alpaca",
        linux: &["com.jeffser.Alpaca"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "newelle",
        name: "Newelle",
        linux: &["io.github.qwersyk.Newelle", "newelle"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "cherry_studio",
        name: "Cherry Studio",
        linux: &["Cherry Studio", "com.cherry_ai.CherryStudio"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "jan",
        name: "Jan",
        linux: &["ai.jan.Jan"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "gpt4all",
        name: "GPT4All",
        linux: &["io.gpt4all.gpt4all"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "anythingllm",
        name: "AnythingLLM",
        linux: &["AnythingLLMDesktop"],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "koboldcpp",
        name: "KoboldCpp",
        linux: &[
            "koboldcpp-linux-x64",
            "koboldcpp-linux-x64-nocuda",
            "koboldcpp-linux-x64-oldpc",
        ],
        confirmed: true,
        ..AI_TOOL
    },
    Listed {
        key: "teamviewer",
        name: "TeamViewer",
        linux: &["teamviewerd"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "anydesk",
        name: "AnyDesk",
        linux: &["com.anydesk.Anydesk"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "rustdesk",
        name: "RustDesk",
        linux: &["com.rustdesk.RustDesk"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "parsec",
        name: "Parsec",
        linux: &["com.parsecgaming.parsec"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "nomachine",
        name: "NoMachine",
        linux: &["com.nomachine.nxplayer"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "vnc_viewer",
        name: "VNC Viewer",
        linux: &["xtigervncviewer", "org.tigervnc.vncviewer"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "vnc_server",
        name: "VNC server",
        linux: &[
            "x11vnc",
            "krfb",
            "krfb-virtualmonitor",
            "vino-server",
            "x0tigervncserver",
            "X0tigervnc",
        ],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "xrdp",
        name: "xrdp",
        linux: &["xrdp"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "remmina",
        name: "Remmina",
        linux: &["remmina", "org.remmina.Remmina"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "krdc",
        name: "KRDC",
        linux: &["krdc", "org.kde.krdc"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "gnome_connections",
        name: "Connections",
        linux: &["gnome-connections", "org.gnome.Connections"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "moonlight",
        name: "Moonlight",
        linux: &["com.moonlight_stream.Moonlight"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "chrome_remote_desktop",
        name: "Chrome Remote Desktop",
        linux: &["chrome-remote-desktop"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "dwservice",
        name: "DWService",
        linux: &["dwagent", "dwservice"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "deskreen",
        name: "Deskreen",
        linux: &["deskreen"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "barrier",
        name: "Barrier",
        linux: &["barrier", "barrierc", "barriers"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "synergy",
        name: "Synergy",
        linux: &["synergy", "synergyc", "synergys"],
        confirmed: true,
        ..REMOTE
    },
    Listed {
        key: "obs",
        name: "OBS Studio",
        linux: &["com.obsproject.Studio"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "simplescreenrecorder",
        name: "SimpleScreenRecorder",
        linux: &["simplescreenrecorder"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "recordmydesktop",
        name: "recordMyDesktop",
        linux: &["recordmydesktop"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "wf_recorder",
        name: "wf-recorder",
        linux: &["wf-recorder"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "kooha",
        name: "Kooha",
        linux: &["kooha", "io.github.seadve.Kooha"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "gpu_screen_recorder",
        name: "GPU Screen Recorder",
        linux: &[
            "gpu-screen-recorder",
            "gpu-screen-recorder-gtk",
            "com.dec05eba.gpu_screen_recorder",
        ],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "vokoscreen",
        name: "vokoscreen",
        linux: &[
            "vokoscreen",
            "vokoscreenNG",
            "com.github.vkohaupt.vokoscreenNG",
        ],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "kazam",
        name: "Kazam",
        linux: &["kazam"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "peek",
        name: "Peek",
        linux: &["peek", "com.uploadedlobster.peek"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "byzanz",
        name: "Byzanz",
        linux: &["byzanz", "byzanz-record"],
        confirmed: true,
        ..RECORDER
    },
    Listed {
        key: "firefox",
        name: "Firefox",
        linux: &["org.mozilla.firefox"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "zen",
        name: "Zen Browser",
        linux: &["app.zen_browser.zen"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "epiphany",
        name: "GNOME Web",
        linux: &["epiphany", "epiphany-browser"],
        confirmed: true,
        ..BROWSER
    },
    Listed {
        key: "discord",
        name: "Discord",
        linux: &["com.discordapp.Discord"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "element",
        name: "Element",
        linux: &["element-desktop", "im.riot.Riot"],
        confirmed: true,
        ..CHAT
    },
    Listed {
        key: "vscode",
        name: "Visual Studio Code",
        linux: &["com.visualstudio.code"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "vscodium",
        name: "VSCodium",
        linux: &["codium", "com.vscodium.codium"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "intellij",
        name: "IntelliJ IDEA",
        linux: &[
            "jetbrains-idea-ce",
            "com.jetbrains.IntelliJ-IDEA-Community",
            "intellij-idea-community",
        ],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "pycharm",
        name: "PyCharm",
        linux: &["com.jetbrains.PyCharm-Community", "pycharm-community"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "clion",
        name: "CLion",
        linux: &["jetbrains-clion", "com.jetbrains.CLion"],
        confirmed: true,
        ..EDITOR
    },
    Listed {
        key: "terminal",
        name: "Terminal",
        linux: &["gnome-terminal-server", "kgx", "konsole", "xfce4-terminal"],
        confirmed: true,
        ..OTHER
    },
    Listed {
        key: "intellij",
        name: "IntelliJ IDEA",
        linux: &["jetbrains-idea"],
        ..EDITOR
    },
    Listed {
        key: "pycharm",
        name: "PyCharm",
        linux: &["jetbrains-pycharm", "jetbrains-pycharm-ce"],
        ..EDITOR
    },
    Listed {
        key: "freerdp",
        name: "FreeRDP",
        linux: &["xfreerdp", "xfreerdp3"],
        confirmed: true,
        ..REMOTE
    },
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum System {
    Windows,
    Mac,
    Linux,
}

impl System {
    /// The one this app runs on.
    pub const HERE: Self = if cfg!(target_os = "windows") {
        Self::Windows
    } else if cfg!(target_os = "macos") {
        Self::Mac
    } else {
        Self::Linux
    };
}

/// What a system says about a running program. Leave out what it does not know.
#[derive(Clone, Debug, Default)]
pub struct Named<'a> {
    /// All of its names: file, original file, product. A renamed copy keeps some.
    pub names: Vec<&'a str>,
    /// macOS only.
    pub bundle_id: Option<&'a str>,
    /// Who signed it.
    pub maker: Option<&'a str>,
    /// Something else is odd about it: a window that hides from screen pictures or
    /// lies on top of the exam, or an identity that is not its own.
    pub second_sign: bool,
}

/// The listed program this is, also when its file was given another name. A
/// confirmed entry goes before a guess.
pub fn find(system: System, program: &Named) -> Option<&'static Listed> {
    let one = |confirmed| {
        PROGRAMS
            .iter()
            .find(|listed| listed.confirmed == confirmed && is(listed, system, program))
    };
    one(true).or_else(|| one(false))
}

/// The entry with this `key`, the confirmed one if there are two.
pub fn by_key(key: &str) -> Option<&'static Listed> {
    let one = |confirmed| {
        PROGRAMS
            .iter()
            .find(|listed| listed.confirmed == confirmed && listed.key == key)
    };
    one(true).or_else(|| one(false))
}

fn is(listed: &Listed, system: System, program: &Named) -> bool {
    if system == System::Mac {
        if let Some(id) = program.bundle_id {
            let same = |known: &&str| known.eq_ignore_ascii_case(id.trim());
            if listed.mac_ids.iter().any(same) {
                return true;
            }
        }
    }
    let known = match system {
        System::Windows => listed.windows,
        System::Mac => listed.mac_names,
        System::Linux => listed.linux,
    };
    let maker_alone = system == System::Windows && listed.maker_alone;
    if known.is_empty() && !maker_alone {
        return false;
    }
    let named = program
        .names
        .iter()
        .any(|name| known.iter().any(|known| plain(known) == plain(name)));
    let made = program.maker.is_some_and(|maker| {
        let maker = plain(maker);
        let begins = |known: &&str| maker.starts_with(&plain(known));
        listed.makers.iter().any(begins)
    });
    if listed.only_signed {
        named && made
    } else if listed.common_word {
        named && (made || program.second_sign)
    } else {
        named || made
    }
}

/// Whether nobody can read anything in a name, although it may have characters.
pub fn is_blank(name: &str) -> bool {
    name.strip_suffix(".exe").unwrap_or(name).chars().all(|c| {
        c.is_whitespace()
            || c.is_control()
            || matches!(
                c,
                '\u{ad}'
                    | '\u{34f}'
                    | '\u{115f}'
                    | '\u{1160}'
                    | '\u{17b4}'
                    | '\u{17b5}'
                    | '\u{180e}'
                    | '\u{200b}'..='\u{200f}'
                    | '\u{202a}'..='\u{202e}'
                    | '\u{2060}'..='\u{206f}'
                    | '\u{2800}'
                    | '\u{3164}'
                    | '\u{feff}'
                    | '\u{ffa0}'
            )
    })
}

/// Letters and digits in lower case, without `.exe`: how names are compared.
pub fn plain(name: &str) -> String {
    let name = name.trim().to_lowercase();
    let name = name.strip_suffix(".exe").unwrap_or(&name);
    name.chars().filter(|c| c.is_alphanumeric()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SYSTEMS: [System; 3] = [System::Windows, System::Mac, System::Linux];

    fn named(name: &str) -> Named<'_> {
        Named {
            names: vec![name],
            ..Default::default()
        }
    }

    fn key(system: System, program: &Named) -> Option<&'static str> {
        find(system, program).map(|listed| listed.key)
    }

    fn on_windows(program: &Named) -> Option<&'static str> {
        key(System::Windows, program)
    }

    #[test]
    fn a_listed_program_is_found_however_its_name_is_written() {
        for name in [
            "cheating-daddy.exe",
            "Cheating Daddy",
            " CHEATING_DADDY.EXE ",
        ] {
            assert_eq!(on_windows(&named(name)), Some("cheating_daddy"), "{name}");
        }
        assert_eq!(on_windows(&named("ollama app.exe")), Some("ollama"));
        assert_eq!(on_windows(&named("LM Studio.exe")), Some("lm_studio"));
        assert_eq!(on_windows(&named("msedge.exe")), Some("edge"));
        assert_eq!(key(System::Linux, &named("google-chrome")), Some("chrome"));
    }

    #[test]
    fn a_renamed_program_is_found_by_its_original_name_its_maker_or_its_id() {
        let mut program = named("notes.exe");
        assert_eq!(on_windows(&program), None);
        program.names.push("OpenCluely.exe");
        assert_eq!(on_windows(&program), Some("opencluely"));
        let program = Named {
            maker: Some("Cluely, Inc."),
            ..named("notes.exe")
        };
        assert_eq!(on_windows(&program), Some("cluely"));
        let program = Named {
            bundle_id: Some("com.srikanthnani.pluely"),
            ..named("Calendar Notes")
        };
        assert_eq!(key(System::Mac, &program), Some("pluely"));
        assert_eq!(key(System::Linux, &program), None);
    }

    #[test]
    fn a_common_word_needs_a_second_sign() {
        for name in ["claude.exe", "jan.exe", "natively.exe", "system-host.exe"] {
            assert_eq!(on_windows(&named(name)), None, "{name}");
            let odd = Named {
                second_sign: true,
                ..named(name)
            };
            assert!(on_windows(&odd).is_some(), "{name}");
        }
        let made_by = |maker, name| Named {
            maker: Some(maker),
            ..named(name)
        };
        let claude = made_by("Anthropic, PBC", "claude.exe");
        assert_eq!(on_windows(&claude), Some("claude"));
        let code = made_by("Microsoft Corporation", "Code.exe");
        assert_eq!(on_windows(&code), Some("vscode"));
        // Other programs of the same makers are not these.
        let chrome = made_by("Google LLC", "chrome.exe");
        assert_eq!(on_windows(&chrome), Some("chrome"));
        for (maker, name) in [
            ("Google LLC", "GoogleDriveFS.exe"),
            ("Microsoft Corporation", "explorer.exe"),
            ("Microsoft Corporation", "msedgewebview2.exe"),
        ] {
            assert_eq!(on_windows(&made_by(maker, name)), None, "{name}");
        }
    }

    #[test]
    fn names_that_only_contain_a_listed_one_are_left_alone() {
        for name in [
            "claudette.exe",
            "Gemini Printer Service",
            "january.exe",
            "jobs.exe",
            "lmstudiomonitor.exe",
            "Pluely Uninstall Helper",
            "chatgptx.exe",
            "copilot.exe",
            "chromedriver.exe",
            "Google Chrome Helper (Renderer)",
            "SafariBookmarksSyncAgent",
            "",
        ] {
            for system in SYSTEMS {
                assert_eq!(key(system, &named(name)), None, "{name}");
            }
        }
    }

    /// Programs people have open on an ordinary day, some for a disability.
    #[test]
    fn ordinary_programs_are_not_listed() {
        for name in [
            "explorer.exe",
            "Taskmgr.exe",
            "svchost.exe",
            "vmmem",
            "nvda.exe",
            "jfw.exe",
            "Magnify.exe",
            "osk.exe",
            "TabTip.exe",
            "TextInputHost.exe",
            "VoiceOver",
            "orca",
            "onboard",
            "1Password.exe",
            "Notion.exe",
            "spotify.exe",
            "steam.exe",
            "java.exe",
            "python.exe",
            "System Settings",
            "Activity Monitor",
            "gnome-shell",
            "node",
            "electron",
        ] {
            for system in SYSTEMS {
                assert_eq!(key(system, &named(name)), None, "{name}");
            }
        }
    }

    /// The rules at the top of this file.
    #[test]
    fn the_list_keeps_its_own_rules() {
        for listed in PROGRAMS {
            let names = [listed.windows, listed.mac_names, listed.linux].concat();
            let sent = |c: char| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_';
            assert!(!listed.name.is_empty(), "{listed:?}");
            assert!(!listed.key.is_empty() && listed.key.chars().all(sent));
            assert!(
                !names.is_empty() || !listed.mac_ids.is_empty() || listed.maker_alone,
                "{listed:?}"
            );
            assert!(!listed.only_signed || !listed.makers.is_empty());
            for name in names {
                assert!(!plain(name).is_empty(), "{listed:?}");
                assert!(
                    listed.category != Category::AiTool
                        || listed.common_word
                        || plain(name).len() >= 5
                        || name == "Msty",
                    "{name} is too short to count alone"
                );
            }
            for id in listed.mac_ids {
                let id = id.to_lowercase();
                let given = [
                    "com.electron.",
                    "com.github.electron",
                    "com.example.",
                    "com.tauri.",
                ];
                assert!(!given.iter().any(|begin| id.starts_with(begin)), "{id}");
            }
            for maker in listed.makers {
                assert!(
                    listed.common_word || listed.maker_alone || plain(maker) == plain(listed.name),
                    "{maker} also makes other programs"
                );
            }
            for other in PROGRAMS.iter().filter(|other| other.key == listed.key) {
                assert_eq!(other.name, listed.name);
                assert_eq!(other.category, listed.category);
                assert_eq!(other.made_to_hide, listed.made_to_hide);
            }
        }
    }

    #[test]
    fn no_name_belongs_to_two_programs() {
        for listed in PROGRAMS {
            let odd = |names: Vec<&'static str>, bundle_id| Named {
                names,
                bundle_id,
                maker: listed
                    .makers
                    .first()
                    .copied()
                    .filter(|_| listed.only_signed),
                second_sign: true,
            };
            for (system, names) in [
                (System::Windows, listed.windows),
                (System::Mac, listed.mac_names),
                (System::Linux, listed.linux),
            ] {
                for name in names {
                    let found = key(system, &odd(vec![name], None));
                    assert_eq!(found, Some(listed.key), "{name}");
                }
            }
            for id in listed.mac_ids {
                let found = key(System::Mac, &odd(vec![], Some(id)));
                assert_eq!(found, Some(listed.key), "{id}");
            }
        }
    }

    /// Honest note takers have the first of these ids.
    #[test]
    fn an_id_that_a_build_tool_gave_is_no_sign() {
        let on_mac = |name, id| {
            let program = Named {
                bundle_id: Some(id),
                ..named(name)
            };
            key(System::Mac, &program)
        };
        let meetings = "com.electron.meeting-notes";
        assert_eq!(on_mac("Meeting Notes", meetings), None);
        let tool = Some("meeting_notes_coder");
        assert_eq!(on_mac("Meeting Notes Coder", meetings), tool);
        assert_eq!(on_mac("Ollama", "com.electron.ollama"), Some("ollama"));
        assert_eq!(on_mac("Notes", "com.electron.ollama"), None);
    }

    /// As they stand in the makers' own programs.
    #[test]
    fn hidden_help_is_found_by_what_its_makers_wrote() {
        for (names, maker, expected) in [
            (vec!["Cluely.exe", "Cluely"], "Cluely Inc", "cluely"),
            (vec!["a.exe"], "Cluely Inc", "cluely"),
            (
                vec!["interviewcoder.exe", "systemcontainer"],
                "ycaptain",
                "interview_coder",
            ),
            (
                vec!["Leetcode Wizard.exe", "electron.exe", "Leetcode Wizard"],
                "Safe Software Holding",
                "leetcode_wizard",
            ),
            (
                vec!["LockedIn.exe", "LockedIn", "\u{2800}"],
                "Cyber Gravity LLC",
                "lockedin",
            ),
            (
                vec!["\u{2800}.exe", "\u{2800}"],
                "PARAKEETAI d.o.o.",
                "parakeetai_maker",
            ),
            (
                vec!["finalround.exe", "Final Round"],
                "Final Round AI, Inc",
                "final_round",
            ),
            (vec!["FRAI.exe"], "Final Round AI, Inc", "final_round"),
            (
                vec!["ShadeCoder.exe", "ShadeCoder"],
                "shadecoder.com",
                "shadecoder",
            ),
            (
                vec!["ULTRACODE.exe", "ULTRACODE"],
                "Ultracode LLC",
                "ultracode",
            ),
        ] {
            let program = Named {
                names,
                maker: Some(maker),
                ..Default::default()
            };
            let found = find(System::Windows, &program).expect(expected);
            assert_eq!(found.key, expected);
            assert!(found.has_to_be_closed(), "{expected}");
        }
        for (file, id, expected) in [
            ("Cluely (New)", "com.cluely.app.april22", "cluely"),
            (
                "systemcontainer",
                "com.interviewcoder.app",
                "interview_coder",
            ),
            (
                "Leetcode Wizard",
                "com.leetcode-wizard.desktop-app",
                "leetcode_wizard",
            ),
            ("LockedIn", "com.lockedindesktopapp", "lockedin"),
            ("ParakeetAI", "org.parakeetai.ParakeetAI", "parakeet"),
            ("Final Round", "com.finalround.desktop", "final_round"),
            ("ShadeCoder", "com.shadecoder.app", "shadecoder"),
            ("Ghostbar", "com.local.ghostbar", "ghostbar"),
            ("ULTRACODE", "com.ultracode.ai", "ultracode"),
        ] {
            // The id is enough when the file has another name.
            for file in [file, "Notes"] {
                let program = Named {
                    bundle_id: Some(id),
                    ..named(file)
                };
                let found = find(System::Mac, &program).expect(expected);
                assert_eq!(found.key, expected);
                assert!(found.has_to_be_closed(), "{expected}");
            }
        }
    }

    #[test]
    fn honest_programs_with_the_same_name_or_the_same_leftovers_are_nothing() {
        for name in [
            "LockedIn",
            "Final Round",
            "FRAI",
            "Sensei",
            "Veil",
            "systemcontainer",
            "electron.exe",
        ] {
            for maker in [
                None,
                Some("Somebody Else Ltd"),
                Some("GitHub, Inc."),
                Some("Self published"),
                Some("ycaptain"),
                Some("Bounty Studio, Inc."),
            ] {
                // Also in front of the exam.
                let program = Named {
                    maker,
                    second_sign: true,
                    ..named(name)
                };
                for system in SYSTEMS {
                    assert_eq!(key(system, &program), None, "{name} {maker:?}");
                }
            }
        }
        // Its name is a kind of barcode as well: a note at most.
        for system in [System::Windows, System::Mac] {
            assert_eq!(key(system, &named("Ultracode")), None);
            let odd = Named {
                second_sign: true,
                ..named("Ultracode")
            };
            assert!(!find(system, &odd).expect("a guess").confirmed);
        }
    }

    #[test]
    fn a_blank_name_matches_nothing() {
        for name in ["", " ", "\u{2800}", "\u{2800}.exe", "\u{200b}\u{3164}"] {
            assert!(is_blank(name), "{name:?}");
            let program = Named {
                names: vec![name, name],
                maker: Some(name),
                second_sign: true,
                ..Default::default()
            };
            for system in SYSTEMS {
                assert_eq!(key(system, &program), None, "{name:?}");
            }
        }
        for name in ["a", "\u{2800}a", "+", "\u{8a18}\u{4e8b}.exe"] {
            assert!(!is_blank(name), "{name:?}");
        }
    }

    #[test]
    fn the_candidate_is_told_the_file_of_what_is_known_by_its_name_alone() {
        let asked = |key, system, file| by_key(key).expect(key).name_to_close(system, file);
        for (key, system, file, text) in [
            (
                "interview_coder",
                System::Windows,
                "interviewcoder.exe",
                "Interview Coder (running as interviewcoder.exe)",
            ),
            (
                "interview_coder",
                System::Mac,
                "systemcontainer",
                "Interview Coder (running as systemcontainer)",
            ),
            ("cluely", System::Windows, "cluely.exe", "Cluely"),
            (
                "parakeetai_maker",
                System::Windows,
                "\u{2800}.exe",
                "A program by PARAKEETAI d.o.o.",
            ),
        ] {
            assert_eq!(asked(key, system, file), text);
        }
    }

    #[test]
    fn only_hidden_help_has_to_be_closed_and_model_servers_do_not() {
        let hides = |key: &str| {
            let of_key = |listed: &&Listed| listed.key == key;
            PROGRAMS.iter().find(of_key).expect(key).has_to_be_closed()
        };
        for key in ["natively", "pluely", "opencluely", "cheating_daddy"] {
            assert!(hides(key), "{key}");
        }
        for key in ["ollama", "lm_studio", "chatgpt", "claude", "chrome", "obs"] {
            assert!(!hides(key), "{key}");
        }
        for guess in PROGRAMS.iter().filter(|listed| !listed.confirmed) {
            assert!(!guess.has_to_be_closed(), "{}", guess.key);
        }
    }
}
