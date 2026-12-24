//! What a program or a window on a Mac means for an exam, decided without macOS so
//! that every host can test it. When something is worth an entry, and how often, is
//! the same on every system: see `program_watch`.
//!
//! Whatever cannot be told for certain is left out.

use crate::program_watch::access::{self, Access, Proof};
use crate::program_watch::list::{self, Listed, Named, System};
use crate::program_watch::{Answer, Place, Sighting, Signature};

/// Programs of macOS by the name they show. A program of somebody else that calls
/// itself one of these hides what it is.
const SYSTEM_NAMES: &[&str] = &[
    "Activity Monitor",
    "Control Center",
    "Control Centre",
    "Dock",
    "Finder",
    "Notification Center",
    "Notification Centre",
    "Siri",
    "Siri AI",
    "Spotlight",
    "System Preferences",
    "System Settings",
    "SystemUIServer",
    "Terminal",
    "WindowServer",
    "loginwindow",
];

/// Script Editor, Automator and Safari give these ids to what people make with them.
const HOME_MADE_IDS: &[&str] = &[
    "com.apple.scripteditor.",
    "com.apple.automator.",
    "com.apple.safari.webapp.",
];

/// Folders that only macOS itself can write to.
const SYSTEM_FOLDERS: &[&str] = &[
    "/System/",
    "/usr/bin/",
    "/usr/sbin/",
    "/usr/lib/",
    "/usr/libexec/",
    "/bin/",
    "/sbin/",
    "/Library/Apple/",
];

/// The way into the same disk that leads to the folders of the people who use it.
const NOT_OF_THE_SYSTEM: &str = "/System/Volumes/Data/";

pub(super) fn is_system_path(path: &str) -> bool {
    !path.starts_with(NOT_OF_THE_SYSTEM)
        && SYSTEM_FOLDERS.iter().any(|folder| path.starts_with(folder))
}

/// Who signed a running program.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Signer {
    Apple,
    /// The team id of an Apple developer account.
    Team(String),
    /// Not signed, or signed on this Mac without an account.
    Nobody,
    /// The signature does not belong to what is there.
    Broken,
    /// macOS gave no clear answer.
    Unclear,
}

#[derive(Clone, Debug)]
pub(super) struct Program {
    pub path: String,
    pub bundle_id: Option<String>,
    /// The name macOS shows for it, which the program can change while it runs.
    pub shown_name: Option<String>,
    pub signer: Signer,
}

/// An id only Apple gives out in the App Store.
pub(super) fn has_apple_id(bundle_id: Option<&str>) -> bool {
    bundle_id.is_some_and(|id| id.trim().to_ascii_lowercase().starts_with("com.apple."))
}

/// Whether a program says it is one of Apple's. Whether it is, only its signature
/// can tell.
pub(super) fn claims_apple(bundle_id: Option<&str>, shown_name: Option<&str>) -> bool {
    let id = bundle_id.unwrap_or_default().trim().to_ascii_lowercase();
    // A name with a space at its end is known from a tool that disguises itself.
    let name = shown_name.unwrap_or_default().trim();
    (has_apple_id(bundle_id) && !HOME_MADE_IDS.iter().any(|made| id.starts_with(made)))
        || SYSTEM_NAMES
            .iter()
            .any(|one| one.eq_ignore_ascii_case(name))
}

/// Web apps carry the id of the browser they run in, with something behind it.
fn browser_of(bundle_id: &str) -> &str {
    let end = bundle_id
        .find(".app.")
        .filter(|_| bundle_id.starts_with("com."))
        .unwrap_or(bundle_id.len());
    match bundle_id.starts_with("com.apple.Safari.WebApp.") {
        true => "com.apple.Safari",
        false => &bundle_id[..end],
    }
}

/// The listed program behind a file name and a bundle id. `odd`: something else is
/// strange about it, see `Named::second_sign`.
pub(super) fn listed(file: &str, bundle_id: Option<&str>, odd: bool) -> Option<&'static Listed> {
    let named = Named {
        names: vec![file],
        bundle_id: bundle_id.map(browser_of),
        maker: None,
        second_sign: odd,
    };
    list::find(System::Mac, &named)
}

/// How the windows of one program lie.
#[derive(Clone, Copy, Debug, Default)]
pub(super) struct Windows {
    /// The largest one over the exam, in percent of it.
    pub over_exam: Option<u8>,
    /// It is the active app, the one that gets the keys.
    pub active: bool,
    pub on_screen: bool,
    pub elsewhere: Elsewhere,
}

/// What an app says about windows that are not on the screen. macOS lists closed
/// ones too, so its list alone is no proof.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Elsewhere {
    #[default]
    Nothing,
    Minimised,
    OtherDesktop,
    /// There is one; the app may be hidden.
    Somewhere,
    /// No answer.
    CannotTell,
}

impl Windows {
    pub fn place(&self) -> Place {
        if self.active && (self.on_screen || self.over_exam.is_some()) {
            return Place::Front;
        }
        if self.over_exam.is_some() {
            return Place::OnTop;
        }
        if self.on_screen {
            return Place::Behind;
        }
        match self.elsewhere {
            Elsewhere::Minimised => Place::Minimised,
            Elsewhere::OtherDesktop => Place::OtherDesktop,
            Elsewhere::Somewhere => Place::Unknown,
            Elsewhere::Nothing | Elsewhere::CannotTell => Place::Background,
        }
    }
}

impl Program {
    pub fn name(&self) -> &str {
        self.path.rsplit('/').next().unwrap_or(&self.path)
    }

    fn claims_apple(&self) -> bool {
        claims_apple(self.bundle_id.as_deref(), self.shown_name.as_deref())
            || claims_apple(None, Some(self.name()))
    }

    fn is_apples(&self) -> bool {
        self.signer == Signer::Apple || is_system_path(&self.path)
    }

    /// Somebody else's program with a name or an id of Apple. Without an answer about
    /// the signature it is believed: an app that is being updated gives none.
    fn borrows_from_apple(&self) -> bool {
        !self.is_apples() && self.signer != Signer::Unclear && self.claims_apple()
    }

    pub fn listed(&self, over_exam: bool) -> Option<&'static Listed> {
        let borrowed = self.borrows_from_apple();
        // An id of Apple on a program of somebody else does not make it Apple's.
        let id = self
            .bundle_id
            .as_deref()
            .filter(|id| !(borrowed && has_apple_id(Some(id))));
        listed(self.name(), id, borrowed || over_exam)
    }

    /// Whether it is an accessibility tool of another maker.
    fn access(&self) -> Access {
        let named = Named {
            names: vec![self.name()],
            bundle_id: self.bundle_id.as_deref(),
            ..Default::default()
        };
        let signer = match &self.signer {
            Signer::Team(team) => access::Signer::By(team),
            Signer::Nobody => access::Signer::Nobody,
            Signer::Broken => access::Signer::Broken,
            Signer::Apple | Signer::Unclear => access::Signer::Unknown,
        };
        let path = Some(self.path.as_str());
        access::check(System::Mac, &named, Proof { signer, path })
    }

    /// What staff may be told about it, or nothing if it is of no interest.
    pub fn sighting(&self, windows: &Windows) -> Option<Sighting> {
        let place = windows.place();
        let mut sighting = match self.listed(windows.over_exam.is_some()) {
            Some(listed) => Sighting::listed(listed, place),
            // The windows of macOS itself, and those with the characters to choose
            // from: input methods of other makers live in a folder of their own.
            None if self.is_apples() || self.path.contains("/Library/Input Methods/") => {
                return None;
            }
            None if self.access() == Access::Yes => Sighting::helper(self.path.clone(), place),
            None if self.access() == Access::Perhaps => {
                Sighting::perhaps_helper(self.path.clone(), place)
            }
            None => {
                let mut unlisted = Sighting::unlisted(self.path.clone(), self.name(), place);
                if self.borrows_from_apple() {
                    let shown = self.shown_name.as_deref().unwrap_or(self.name());
                    unlisted.false_name = Some(shown.to_string());
                } else if self.claims_apple() {
                    return None;
                }
                unlisted
            }
        };
        (sighting.publisher, sighting.signature) = match &self.signer {
            Signer::Apple => (Some("Apple".into()), Signature::Valid),
            Signer::Team(team) => (Some(team.clone()), Signature::Valid),
            Signer::Nobody => (None, Signature::Missing),
            Signer::Broken => (None, Signature::Invalid),
            Signer::Unclear => (None, Signature::Unknown),
        };
        sighting.over_exam = match windows.over_exam {
            Some(_) => Answer::Yes,
            None => Answer::No,
        };
        sighting.covers = windows.over_exam;
        sighting.no_answer = windows.elsewhere == Elsewhere::CannotTell;
        Some(sighting)
    }
}

/// A place on the screen in points, from the top left.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug)]
pub(super) struct Window {
    pub layer: i64,
    pub alpha: f64,
    pub area: Area,
}

/// Less than this cannot be seen.
const CLEAR: f64 = 0.02;
/// Windows with less than this on a side are helpers of a program.
const SMALL: f64 = 100.0;
/// Smaller than this nothing can be read in it.
const READABLE: (f64, f64) = (80.0, 24.0);
/// The menu bar with its icons, at most as high as beside a notch.
const MENU_BAR_LAYERS: std::ops::RangeInclusive<i64> = 24..=25;
const MENU_BAR_HEIGHT: f64 = 44.0;

impl Window {
    /// An icon in the menu bar is no window.
    fn is_icon(&self) -> bool {
        MENU_BAR_LAYERS.contains(&self.layer) && self.area.height <= MENU_BAR_HEIGHT
    }

    /// How much of the exam it covers in percent, if something in it can be read.
    pub fn covers(&self, exam: Area) -> Option<u8> {
        let overlap = |start: f64, length: f64, other: f64, other_length: f64| {
            (start + length).min(other + other_length) - start.max(other)
        };
        let width = overlap(self.area.x, self.area.width, exam.x, exam.width);
        let height = overlap(self.area.y, self.area.height, exam.y, exam.height);
        let readable = self.alpha > CLEAR && width >= READABLE.0 && height >= READABLE.1;
        (readable && !self.is_icon())
            .then(|| (100.0 * width * height / (exam.width * exam.height)).ceil() as u8)
    }

    /// Whether it is a window people would call one. `any`: of a program that works
    /// with panels and small windows, so every visible one counts.
    pub fn is_real(&self, any: bool) -> bool {
        let (width, height) = (self.area.width, self.area.height);
        self.alpha > CLEAR
            && !self.is_icon()
            && (any || (self.layer == 0 && width >= SMALL && height >= SMALL))
    }
}

/// Whether a second person is signed in on this Mac, from the answer of `who`.
pub(super) fn other_account(who: &str) -> bool {
    let mut people: Vec<&str> = who
        .lines()
        .filter_map(|line| {
            let mut words = line.split_whitespace();
            let person = words.next()?;
            (words.next()? == "console").then_some(person)
        })
        .collect();
    people.sort_unstable();
    people.dedup();
    people.len() > 1
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXAM: Area = Area {
        x: 0.0,
        y: 0.0,
        width: 1470.0,
        height: 956.0,
    };
    const ON_TOP: Windows = Windows {
        over_exam: Some(10),
        active: false,
        on_screen: true,
        elsewhere: Elsewhere::Nothing,
    };
    const BEHIND: Windows = Windows {
        over_exam: None,
        ..ON_TOP
    };

    fn program(path: &str, bundle_id: &str, signer: Signer) -> Program {
        Program {
            path: path.into(),
            bundle_id: (!bundle_id.is_empty()).then(|| bundle_id.into()),
            shown_name: None,
            signer,
        }
    }

    fn team() -> Signer {
        Signer::Team("ABCDE12345".into())
    }

    fn window(x: f64, y: f64, width: f64, height: f64) -> Window {
        Window {
            layer: 101,
            alpha: 1.0,
            area: Area {
                x,
                y,
                width,
                height,
            },
        }
    }

    fn false_name(program: &Program) -> Option<String> {
        program.sighting(&ON_TOP).expect("something").false_name
    }

    #[test]
    fn windows_of_macos_are_nothing() {
        for path in [
            "/System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer",
            "/System/Library/CoreServices/Dock.app/Contents/MacOS/Dock",
            "/System/Library/CoreServices/ControlCenter.app/Contents/MacOS/ControlCenter",
            "/System/Library/CoreServices/NotificationCenter.app/Contents/MacOS/NotificationCenter",
            "/System/Library/CoreServices/OSDUIHelper.app/Contents/MacOS/OSDUIHelper",
            "/System/Library/CoreServices/VoiceOver.app/Contents/MacOS/VoiceOver",
            // Safe Exam Browser acted on these two.
            "/System/Library/CoreServices/Siri.app/Contents/MacOS/Siri",
            "/System/Applications/Siri AI.app/Contents/MacOS/Siri AI",
            "/System/Library/Input Methods/Assistive Control.app/Contents/MacOS/Assistive Control",
            "/System/Library/Input Methods/CharacterPalette.app/Contents/MacOS/CharacterPalette",
            "/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle/Contents/MacOS/SecurityAgent",
            "/usr/bin/osascript",
        ] {
            // Also when macOS does not answer the question about the signature.
            for signer in [Signer::Apple, Signer::Unclear, Signer::Nobody] {
                let program = program(path, "com.apple.anything", signer);
                assert!(program.sighting(&ON_TOP).is_none(), "{path}");
            }
        }
        // The same way leads to the folders of the people who use the disk.
        let own = "/System/Volumes/Data/Users/me/Notes.app/Contents/MacOS/Notes";
        let own = program(own, "com.example.notes", Signer::Nobody);
        assert!(own.sighting(&ON_TOP).is_some());
        let pages = "/Applications/Pages.app/Contents/MacOS/Pages";
        let pages = program(pages, "com.apple.iWork.Pages", Signer::Apple);
        assert!(pages.sighting(&ON_TOP).is_none());
    }

    #[test]
    fn a_listed_program_of_apple_is_still_listed() {
        let safari = "/System/Cryptexes/App/System/Applications/Safari.app/Contents/MacOS/Safari";
        let safari = program(safari, "com.apple.Safari", Signer::Apple);
        assert_eq!(safari.listed(false).expect("listed").key, "safari");
        for helper in ["com.apple.WebKit.WebContent", "com.apple.Safari.History"] {
            let path = "/System/Library/Frameworks/WebKit.framework/com.apple.WebKit";
            assert!(program(path, helper, Signer::Apple).listed(true).is_none());
        }
        // Somebody else with that id is not Safari.
        let other = program("/Applications/x", "com.apple.Safari", Signer::Nobody);
        assert!(other.listed(false).is_none());
        assert_eq!(false_name(&other).as_deref(), Some("x"));
    }

    #[test]
    fn a_web_app_is_the_browser_it_runs_in_and_a_helper_is_nothing() {
        let key = |id| listed("app_mode_loader", Some(id), false).map(|listed| listed.key);
        assert_eq!(key("com.google.Chrome.app.abcdef"), Some("chrome"));
        assert_eq!(key("com.microsoft.edgemac.app.abcdef"), Some("edge"));
        assert_eq!(key("com.apple.Safari.WebApp.0B2C"), Some("safari"));
        assert_eq!(key("app.zen-browser.zen"), Some("zen"));
        for id in [
            "com.google.Chrome.helper",
            "com.google.Chrome.helper.renderer",
        ] {
            assert_eq!(key(id), None);
        }
    }

    #[test]
    fn input_methods_of_other_makers_are_nothing() {
        for folder in ["/Library/Input Methods", "/Users/a/Library/Input Methods"] {
            let path = format!("{folder}/Typing.app/Contents/MacOS/Typing");
            for signer in [team(), Signer::Nobody] {
                let typing = program(&path, "org.example.inputmethod.Typing", signer);
                assert!(typing.sighting(&ON_TOP).is_none());
            }
        }
    }

    #[test]
    fn an_accessibility_tool_is_known_by_who_signed_it() {
        let path = "/Applications/Talon.app/Contents/MacOS/Talon";
        let access = |signer| program(path, "com.talonvoice.Talon", signer).access();
        assert_eq!(access(Signer::Team("D7SCFBXQXZ".into())), Access::Yes);
        assert_eq!(access(Signer::Unclear), Access::Perhaps);
        assert_eq!(access(team()), Access::False);
        // A browser under that name is a browser.
        let chrome = program(path, "com.google.Chrome", team());
        assert_eq!(chrome.listed(true).expect("listed").key, "chrome");
    }

    #[test]
    fn without_an_answer_about_the_signature_a_name_of_apple_is_believed() {
        let path = "/Applications/Note.app/Contents/MacOS/Note";
        let unclear = |id| program(path, id, Signer::Unclear).sighting(&ON_TOP);
        assert!(unclear("com.apple.dt.Something").is_none());
        let note = unclear("org.example.note").expect("something");
        assert_eq!(note.false_name, None);
        assert_eq!(note.signature, Signature::Unknown);
    }

    #[test]
    fn a_known_tool_is_named_as_what_it_is_and_as_its_file() {
        let tool = |file, id| listed(file, id, false).expect("listed");
        let daddy = tool("cheating-daddy", None);
        let to_close = |tool: &Listed, file| tool.name_to_close(System::Mac, file);
        assert_eq!(to_close(daddy, "cheating-daddy"), "Cheating Daddy");
        let renamed = tool("Calendar Notes", Some("com.srikanthnani.pluely"));
        assert_eq!(
            to_close(renamed, "Calendar Notes"),
            "Pluely (running as Calendar Notes)"
        );
    }

    #[test]
    fn an_ordinary_word_needs_a_window_over_the_exam_or_a_borrowed_identity() {
        let path = "/Applications/Natively.app/Contents/MacOS/Natively";
        let plain = program(path, "org.example.natively", team());
        assert!(plain.listed(false).is_none());
        assert!(plain.listed(true).is_some());
        let borrowed = program(path, "com.apple.corespeechd", team());
        assert_eq!(borrowed.listed(false).expect("listed").key, "natively");
    }

    #[test]
    fn a_borrowed_apple_identity_is_told_apart_from_home_made_apps() {
        let path = "/Applications/Helper.app/Contents/MacOS/Helper";
        for signer in [team(), Signer::Nobody, Signer::Broken] {
            let borrowed = program(path, "com.apple.corespeechd", signer.clone());
            assert_eq!(false_name(&borrowed).as_deref(), Some("Helper"));
            let mut renamed = program(path, "org.example.helper", signer.clone());
            renamed.shown_name = Some("Activity Monitor ".into());
            assert_eq!(false_name(&renamed).as_deref(), Some("Activity Monitor "));
            for id in [
                "com.apple.ScriptEditor.id.Timer",
                "com.apple.automator.Timer",
                "com.appleseed.timer",
            ] {
                assert_eq!(false_name(&program(path, id, signer.clone())), None);
            }
        }
    }

    #[test]
    fn only_a_window_over_the_exam_that_can_be_read_counts() {
        assert_eq!(window(100.0, 100.0, 400.0, 300.0).covers(EXAM), Some(9));
        // Half outside, and one that covers everything.
        assert_eq!(window(-200.0, 900.0, 400.0, 300.0).covers(EXAM), Some(1));
        assert_eq!(window(0.0, 0.0, 1470.0, 956.0).covers(EXAM), Some(100));
        assert_eq!(window(-9.0, -9.0, 3000.0, 3000.0).covers(EXAM), Some(100));
        // Beside the exam on a second screen, and a dot.
        assert_eq!(window(1470.0, 0.0, 800.0, 600.0).covers(EXAM), None);
        assert_eq!(window(100.0, 100.0, 20.0, 20.0).covers(EXAM), None);
        let mut clear = window(100.0, 100.0, 400.0, 300.0);
        clear.alpha = 0.0;
        assert_eq!(clear.covers(EXAM), None);
        assert!(!clear.is_real(true));
        // An icon in the menu bar, and a panel at the same level.
        let mut icon = window(900.0, 0.0, 140.0, 37.0);
        icon.layer = 25;
        assert_eq!(icon.covers(EXAM), None);
        assert!(!icon.is_real(true));
        icon.area.height = 300.0;
        assert_eq!(icon.covers(EXAM), Some(3));
    }

    #[test]
    fn small_windows_and_panels_count_only_for_programs_that_work_with_them() {
        let mut one = window(0.0, 0.0, 300.0, 200.0);
        assert!(one.is_real(true) && !one.is_real(false));
        one.layer = 0;
        assert!(one.is_real(false));
        one.area.width = 40.0;
        assert!(one.is_real(true) && !one.is_real(false));
    }

    #[test]
    fn a_place_says_the_most_that_is_known() {
        let active = |windows| Windows {
            active: true,
            ..windows
        };
        let away = |elsewhere| Windows {
            on_screen: false,
            elsewhere,
            ..BEHIND
        };
        for (windows, place) in [
            (ON_TOP, Place::OnTop),
            (active(ON_TOP), Place::Front),
            (BEHIND, Place::Behind),
            (active(BEHIND), Place::Front),
            (away(Elsewhere::Minimised), Place::Minimised),
            (away(Elsewhere::OtherDesktop), Place::OtherDesktop),
            (away(Elsewhere::Somewhere), Place::Unknown),
            // Active without any window is what every app is after its last one closed.
            (active(away(Elsewhere::Nothing)), Place::Background),
            (away(Elsewhere::CannotTell), Place::Background),
        ] {
            assert_eq!(windows.place(), place, "{windows:?}");
        }
    }

    #[test]
    fn an_app_that_does_not_answer_says_so() {
        let chrome = program(
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "com.google.Chrome",
            Signer::Unclear,
        );
        for (elsewhere, no_answer) in [(Elsewhere::CannotTell, true), (Elsewhere::Nothing, false)] {
            let windows = Windows {
                on_screen: false,
                elsewhere,
                ..BEHIND
            };
            let sighting = chrome.sighting(&windows).expect("listed");
            assert_eq!(sighting.no_answer, no_answer);
        }
    }

    #[test]
    fn a_second_account_is_counted_only_at_the_screen() {
        let one = "a  console  Dec 24 09:00\na  ttys000  Dec 24 09:01\nb  ttys001  Dec 24 09:02\n";
        assert!(!other_account(one));
        assert!(!other_account(""));
        assert!(other_account(
            "a console Dec 24 09:00\nb console Dec 24 09:10\n"
        ));
    }
}
