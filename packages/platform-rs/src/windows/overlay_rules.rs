//! Windows of other programs above the exam: which are worth a record, which
//! are left alone, and when the exam goes back above them. Decided here without
//! any system, from what the system says about each window.
//!
//! A record is a fact for staff and never a judgement about a person. What is
//! honest or in doubt is left out.

/// Where a window is, seen from the exam.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Place {
    /// It has the keyboard.
    Front,
    /// Lies over the exam without the keyboard.
    OnTop,
    #[default]
    Behind,
    Minimised,
    OtherDesktop,
}

/// What Windows says about a window at one look.
#[derive(Clone, Copy, Debug, Default)]
pub struct Facts {
    pub has_keyboard: bool,
    /// Is drawn above the exam window, not below it.
    pub above: bool,
    pub minimised: bool,
    /// Exists, but the shell does not draw it: it is on another virtual desktop.
    pub kept_back_by_shell: bool,
    /// An app from the Store without a window in use, see `is_store_app_asleep`.
    pub asleep: bool,
    /// Its own program does not draw it.
    pub kept_back_by_itself: bool,
    pub tiny: bool,
    pub covers: Option<u8>,
}

/// None for a window nobody can see and nobody has put away.
pub fn place(facts: Facts) -> Option<Place> {
    if facts.minimised {
        return Some(Place::Minimised);
    }
    if facts.kept_back_by_shell {
        return (!facts.asleep).then_some(Place::OtherDesktop);
    }
    if facts.kept_back_by_itself || facts.tiny {
        return None;
    }
    Some(if facts.has_keyboard {
        Place::Front
    } else if facts.above && facts.covers.is_some() {
        Place::OnTop
    } else {
        Place::Behind
    })
}

pub const STORE_FRAME: &str = "ApplicationFrameWindow";
pub const STORE_CONTENT: &str = "Windows.UI.Core.CoreWindow";

/// Windows keeps apps from the Store ready in the background, and the shell holds their
/// windows back as it does on another desktop. While an app is in use its content lies
/// inside a frame; without the other half nobody has it open and nobody could close it.
/// Only says something about a window that the shell holds back.
pub fn is_store_app_asleep(class: &str, has_content: bool) -> bool {
    class == STORE_CONTENT || (class == STORE_FRAME && !has_content)
}

/// A window at one look.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Window {
    pub id: isize,
    /// The process of the program, not that of a frame around it.
    pub pid: u32,
    pub place: Place,
    /// How much of the exam window lies in the same place, in percent. None when
    /// they do not meet.
    pub covers: Option<u8>,
    /// Of the kind that has a place in the task bar. Only these count for a
    /// browser, a chat program or an editor.
    pub ordinary: bool,
    /// Asks to be left out of screen pictures. None when the system does not say.
    pub hides: Option<bool>,
    pub click_through: bool,
    pub input_method: bool,
    pub task_bar: bool,
}

impl Window {
    /// Whether the exam must not be put above it. None is a program whose
    /// signature is not read yet.
    pub fn must_stay_visible(&self, standing: Option<Standing>) -> bool {
        !self.task_bar
            && (self.input_method
                || match standing {
                    None | Some(Standing::Helper) => true,
                    Some(Standing::Trusted) => !self.ordinary,
                    Some(_) => false,
                })
    }

    pub fn is_over_exam(&self) -> bool {
        matches!(self.place, Place::Front | Place::OnTop)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Area {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

impl Area {
    fn size(self) -> i64 {
        let side = |from: i32, to: i32| (i64::from(to) - i64::from(from)).max(0);
        side(self.left, self.right) * side(self.top, self.bottom)
    }

    /// Nobody can read anything in it. Many programs keep such windows.
    pub fn is_tiny(self) -> bool {
        let thin = |from: i32, to: i32| i64::from(to) - i64::from(from) < 8;
        thin(self.left, self.right) || thin(self.top, self.bottom) || self.size() < 32 * 32
    }
}

const EDGE: i32 = 24;

pub fn covered_percent(exam: Area, window: Area) -> Option<u8> {
    let both = Area {
        left: exam.left.max(window.left),
        top: exam.top.max(window.top),
        right: exam.right.min(window.right),
        bottom: exam.bottom.min(window.bottom),
    };
    // A window beside the exam, on another screen, reaches over the edge with its
    // invisible frame.
    let meets = both.right - both.left >= EDGE && both.bottom - both.top >= EDGE;
    meets.then(|| (both.size() * 100 / exam.size()) as u8)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Signature {
    /// Checked by the system, with the name of who signed.
    Valid(String),
    /// There is none.
    None,
    /// There is one, and it does not hold.
    Broken,
    /// The system gave no answer.
    Unknown,
}

/// Whose program a window belongs to. Whether it is on the list of programs is
/// asked separately.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Standing {
    /// Helps to see, hear, read or type. Never in a record and never covered.
    Helper,
    /// Part of Windows, or from the maker of a device or a virus scanner. Its
    /// notices and flyouts are left alone, an ordinary window of it is not.
    Trusted,
    /// Calls itself a part of Windows and is not.
    FalseName,
    Unknown,
}

pub struct Owner<'a> {
    /// File name in lower case.
    pub file: &'a str,
    /// Name and description its maker wrote into the file.
    pub says: Vec<&'a str>,
    pub in_system_folder: bool,
    pub signature: Signature,
}

/// Programs of Windows whose names are known to everybody. They exist nowhere
/// but in the folder of Windows.
const PARTS_OF_WINDOWS: &[&str] = &[
    "csrss.exe",
    "ctfmon.exe",
    "dwm.exe",
    "explorer.exe",
    "lsass.exe",
    "rundll32.exe",
    "runtimebroker.exe",
    "services.exe",
    "sihost.exe",
    "smss.exe",
    "svchost.exe",
    "taskhostw.exe",
    "taskmgr.exe",
    "wininit.exe",
    "winlogon.exe",
];

/// What Windows writes into its own files, without the signs in between.
const SAYS_IT_IS_WINDOWS: &str = "microsoft windows operating system";

/// Programs of Microsoft that run what somebody else wrote.
const RUNS_ANYTHING: &[&str] = &[
    "powershell.exe",
    "powershell_ise.exe",
    "pwsh.exe",
    "wscript.exe",
    "cscript.exe",
    "mshta.exe",
    "rundll32.exe",
    "dotnet.exe",
];

/// Parts of Windows that ask for a password or help to write. What helps people with
/// a disability is on `program_watch::access`.
const WINDOWS_HELPERS: &[&str] = &[
    "consent.exe",
    "credentialuibroker.exe",
    "ctfmon.exe",
    "textinputhost.exe",
];

pub fn is_windows_helper(file: &str) -> bool {
    WINDOWS_HELPERS.contains(&file)
}

/// How the names of trusted signers begin. A missing one costs nothing: its
/// program only counts as unknown.
const TRUSTED_SIGNERS: &[&str] = &[
    // Graphics, touchpads, sound, mice
    "NVIDIA",
    "Advanced Micro Devices",
    "Intel",
    "Synaptics",
    "ELAN Microelectronics",
    "Realtek",
    "Logitech",
    "Razer",
    // Laptop makers
    "Lenovo",
    "HP Inc",
    "Hewlett",
    "Dell",
    "ASUSTeK",
    "Acer Incorporated",
    "Micro-Star",
    "GIGA-BYTE",
    "Samsung Electronics",
    "LG Electronics",
    "Huawei",
    "Xiaomi",
    // Virus scanners
    "Avast",
    "AVG",
    "Avira",
    "Bitdefender",
    "ESET",
    "Kaspersky",
    "McAfee",
    "Malwarebytes",
    "NortonLifeLock",
    "Gen Digital",
    "Quick Heal",
    "Sophos",
    "Trend Micro",
];

pub fn standing(owner: &Owner) -> Standing {
    let runs_anything = RUNS_ANYTHING.contains(&owner.file);
    match &owner.signature {
        Signature::Valid(signer) => {
            let by = |known: &[&str]| known.iter().any(|known| starts_with_words(signer, known));
            if by(&["Microsoft Corporation", "Microsoft Windows"]) {
                return if runs_anything {
                    Standing::Unknown
                } else if is_windows_helper(owner.file) {
                    Standing::Helper
                } else {
                    Standing::Trusted
                };
            }
            if by(TRUSTED_SIGNERS) {
                return Standing::Trusted;
            }
        }
        // Nobody is told to wear a false name when that could not be checked.
        Signature::Unknown if !owner.in_system_folder => return Standing::Unknown,
        _ => {}
    }
    // Only an administrator can put a file there: in doubt it is honest.
    if owner.in_system_folder {
        return if runs_anything {
            Standing::Unknown
        } else if is_windows_helper(owner.file) {
            Standing::Helper
        } else {
            Standing::Trusted
        };
    }
    if owner.claims_windows() {
        return Standing::FalseName;
    }
    Standing::Unknown
}

impl Owner<'_> {
    /// Calls itself a part of Windows. True for the real ones as well.
    pub fn claims_windows(&self) -> bool {
        PARTS_OF_WINDOWS.contains(&self.file) || self.says.iter().any(|text| says_windows(text))
    }
}

/// The product name of everything that comes with Windows.
pub fn says_windows(text: &str) -> bool {
    let text = text.to_lowercase();
    let words = text.split(|c: char| !c.is_alphanumeric());
    let words: Vec<&str> = words.filter(|word| !word.is_empty()).collect();
    words.join(" ") == SAYS_IT_IS_WINDOWS
}

/// The signs of Microsoft in the names of its apps from the Store.
const APPS_OF_MICROSOFT: [&str; 2] = ["_8wekyb3d8bbwe", "_cw5n1h2txyewy"];

/// Only the Store writes there, and the program files of its apps often have no
/// signature of their own.
fn is_store_app_of_microsoft(windows: &str, program: &str) -> bool {
    windows
        .split_once('\\')
        .and_then(|(drive, _)| program.strip_prefix(drive))
        .and_then(|rest| rest.strip_prefix(r"\program files\windowsapps\"))
        .and_then(|rest| rest.split_once('\\'))
        .is_some_and(|(app, _)| APPS_OF_MICROSOFT.iter().any(|sign| app.ends_with(sign)))
}

/// Whether a program lies where only an administrator can put it. Some folders
/// inside that of Windows can be written by everybody. Both in lower case.
pub fn is_system_folder(windows: &str, program: &str) -> bool {
    let windows = windows.trim_end_matches('\\');
    if is_store_app_of_microsoft(windows, program) {
        return true;
    }
    let Some(rest) = program
        .strip_prefix(windows)
        .and_then(|rest| rest.strip_prefix('\\'))
        .filter(|_| !windows.is_empty())
    else {
        return false;
    };
    let (folder, _) = rest.rsplit_once('\\').unwrap_or_default();
    ["", "system32", "syswow64", "sysarm32"].contains(&folder)
        || [
            "systemapps\\",
            "immersivecontrolpanel",
            "winsxs\\",
            "system32\\ime\\",
        ]
        .iter()
        .any(|known| folder.starts_with(known))
}

/// "Intel Corporation" begins with the word "Intel", "Intelligent Overlays" does
/// not.
fn starts_with_words(signer: &str, known: &str) -> bool {
    let signer = signer.trim().to_lowercase();
    signer
        .strip_prefix(&known.to_lowercase())
        .is_some_and(|rest| !rest.starts_with(|next: char| next.is_alphanumeric()))
}

/// Whether the name of a window class belongs to an input method. Only for the
/// order of windows, never for the record: any program can choose such a name.
pub fn looks_like_input_method(class: &str) -> bool {
    let name: String = class
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect();
    class
        .split(['.', '_', ' ', ':'])
        .any(|word| word.eq_ignore_ascii_case("ime") || word.eq_ignore_ascii_case("msctfime"))
        || name.contains("candidate")
        || name.contains("composition")
        || name.contains("inputmethod")
}

/// A window above the exam, from the top down.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Above {
    pub id: isize,
    /// Must stay visible: help for reading and writing, and parts of the system.
    pub keep: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Order {
    #[default]
    Leave,
    /// Above all other windows.
    Top,
    /// Directly below this one.
    Below(isize),
}

/// Puts the exam above other windows again, rarely enough that two programs
/// that both want to be first do not make the screen flicker.
#[derive(Default)]
pub struct OnTop {
    looks: u32,
    tries: u32,
    next_ms: u64,
    clear_since_ms: Option<u64>,
}

/// A menu or a notice may come and go without an answer.
/// The record needs as many looks: a window the exam covers earlier would never
/// be written down.
const LOOKS_BEFORE_RAISING: u32 = 3;
const FIRST_PAUSE_MS: u64 = 1_500;
const LONGEST_PAUSE_MS: u64 = 60_000;

impl OnTop {
    pub fn decide(&mut self, now_ms: u64, above: &[Above]) -> Order {
        let Some(stranger) = above.iter().position(|window| !window.keep) else {
            self.looks = 0;
            let since = *self.clear_since_ms.get_or_insert(now_ms);
            if now_ms.saturating_sub(since) >= LONGEST_PAUSE_MS {
                self.tries = 0;
            }
            return Order::Leave;
        };
        self.clear_since_ms = None;
        self.looks += 1;
        // The exam would cover a window that has to stay visible.
        let covers = above[stranger..].iter().any(|window| window.keep);
        if self.looks < LOOKS_BEFORE_RAISING || now_ms < self.next_ms || covers {
            return Order::Leave;
        }
        let pause = FIRST_PAUSE_MS << self.tries.min(6);
        self.next_ms = now_ms + pause.min(LONGEST_PAUSE_MS);
        self.tries += 1;
        match stranger.checked_sub(1) {
            Some(last_kept) => Order::Below(above[last_kept].id),
            None => Order::Top,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_has_one_place() {
        let shown = Facts {
            covers: Some(10),
            ..Default::default()
        };
        let above = Facts {
            above: true,
            ..shown
        };
        for (facts, expected) in [
            (shown, Some(Place::Behind)),
            (above, Some(Place::OnTop)),
            // On another screen, however high it is.
            (
                Facts {
                    covers: None,
                    ..above
                },
                Some(Place::Behind),
            ),
            (
                Facts {
                    has_keyboard: true,
                    ..above
                },
                Some(Place::Front),
            ),
            (
                Facts {
                    has_keyboard: true,
                    covers: None,
                    ..above
                },
                Some(Place::Front),
            ),
            (
                Facts {
                    minimised: true,
                    tiny: true,
                    ..above
                },
                Some(Place::Minimised),
            ),
            (
                Facts {
                    kept_back_by_shell: true,
                    ..above
                },
                Some(Place::OtherDesktop),
            ),
            // Ready in the background, not on another desktop.
            (
                Facts {
                    kept_back_by_shell: true,
                    asleep: true,
                    ..above
                },
                None,
            ),
            // In use, or put away by the person: the shell does not hold these back.
            (
                Facts {
                    asleep: true,
                    ..above
                },
                Some(Place::OnTop),
            ),
            (
                Facts {
                    kept_back_by_itself: true,
                    ..above
                },
                None,
            ),
            (
                Facts {
                    tiny: true,
                    ..above
                },
                None,
            ),
        ] {
            assert_eq!(place(facts), expected, "{facts:?}");
        }
    }

    #[test]
    fn a_store_app_in_use_has_its_content_in_a_frame() {
        assert!(!is_store_app_asleep(STORE_FRAME, true));
        assert!(is_store_app_asleep(STORE_FRAME, false));
        assert!(is_store_app_asleep("Windows.UI.Core.CoreWindow", false));
        // A browser on another desktop, and an app from the Store without such a frame.
        for class in ["Chrome_WidgetWin_1", "WinUIDesktopWin32WindowClass"] {
            assert!(!is_store_app_asleep(class, false), "{class}");
        }
    }

    #[test]
    fn a_trusted_program_stays_visible_except_for_its_ordinary_windows() {
        let notice = Window {
            place: Place::OnTop,
            ..Default::default()
        };
        let notes = Window {
            ordinary: true,
            ..notice.clone()
        };
        for (window, standing, stays) in [
            (&notice, Some(Standing::Trusted), true),
            (&notes, Some(Standing::Trusted), false),
            (&notes, Some(Standing::Helper), true),
            (&notice, Some(Standing::Unknown), false),
            (&notice, Some(Standing::FalseName), false),
            (&notes, None, true),
        ] {
            assert_eq!(window.must_stay_visible(standing), stays, "{standing:?}");
        }
        let task_bar = Window {
            task_bar: true,
            ..notice
        };
        assert!(!task_bar.must_stay_visible(Some(Standing::Trusted)));
    }

    #[test]
    fn folders_everybody_can_write_to_are_not_the_systems() {
        for program in [
            r"c:\windows\explorer.exe",
            r"c:\windows\system32\osk.exe",
            r"c:\windows\syswow64\notepad.exe",
            r"c:\windows\systemapps\microsoftwindows.client.cbs_cw5n1h2txyewy\textinputhost.exe",
            r"c:\program files\windowsapps\microsoft.windowscalculator_11.2_x64__8wekyb3d8bbwe\calculatorapp.exe",
        ] {
            assert!(is_system_folder(r"c:\windows", program), "{program}");
        }
        for program in [
            r"c:\windows\temp\x.exe",
            r"c:\windows\tasks\x.exe",
            r"c:\windows\system32\spool\drivers\color\x.exe",
            r"c:\windows2\x.exe",
            r"c:\program files\windowsapps\microsoft.calculator_1_x64__abcdefghjkmnp\x.exe",
            r"c:\users\me\program files\windowsapps\a_8wekyb3d8bbwe\x.exe",
            r"c:\users\me\windows\system32\x.exe",
            "",
        ] {
            assert!(!is_system_folder(r"c:\windows", program), "{program}");
        }
        assert!(!is_system_folder("", r"\x.exe"));
    }

    fn owner(file: &'static str, signature: Signature) -> Owner<'static> {
        Owner {
            file,
            says: vec![],
            in_system_folder: false,
            signature,
        }
    }

    fn signed(by: &str) -> Signature {
        Signature::Valid(by.into())
    }

    #[test]
    fn parts_of_windows_and_helpers_are_left_alone() {
        for (file, signer, expected) in [
            ("textinputhost.exe", "Microsoft Windows", Standing::Helper),
            ("consent.exe", "Microsoft Windows", Standing::Helper),
            (
                "shellexperiencehost.exe",
                "Microsoft Windows",
                Standing::Trusted,
            ),
            ("gamebar.exe", "Microsoft Corporation", Standing::Trusted),
            (
                "msedgewebview2.exe",
                "Microsoft Corporation",
                Standing::Trusted,
            ),
            ("nvcontainer.exe", "NVIDIA Corporation", Standing::Trusted),
            ("igfxem.exe", "Intel Corporation", Standing::Trusted),
            ("lenovovantage.exe", "Lenovo", Standing::Trusted),
            ("asusosd.exe", "ASUSTeK COMPUTER INC.", Standing::Trusted),
            ("avastui.exe", "Avast Software s.r.o.", Standing::Trusted),
        ] {
            assert_eq!(standing(&owner(file, signed(signer))), expected, "{file}");
        }
    }

    #[test]
    fn a_trusted_name_without_the_signature_is_not_trusted() {
        for signature in [Signature::None, Signature::Broken, Signature::Unknown] {
            let found = standing(&owner("consent.exe", signature.clone()));
            assert_eq!(found, Standing::Unknown, "{signature:?}");
        }
        for signer in [
            "Intelligent Overlays",
            "Microsoft Windows11 Tools",
            "Dellight",
        ] {
            let found = standing(&owner("x.exe", signed(signer)));
            assert_eq!(found, Standing::Unknown, "{signer}");
        }
    }

    #[test]
    fn a_program_that_runs_scripts_is_not_trusted_for_its_maker() {
        let mut host = owner("powershell.exe", signed("Microsoft Windows"));
        host.in_system_folder = true;
        assert_eq!(standing(&host), Standing::Unknown);
    }

    #[test]
    fn without_an_answer_about_the_signature_the_system_folder_counts() {
        let mut part = owner("sndvol.exe", Signature::Unknown);
        assert_eq!(standing(&part), Standing::Unknown);
        part.in_system_folder = true;
        assert_eq!(standing(&part), Standing::Trusted);
        part.signature = Signature::None;
        assert_eq!(standing(&part), Standing::Trusted);
    }

    #[test]
    fn a_false_name_needs_a_signature_that_was_looked_at() {
        let windows = "Microsoft\u{ae} Windows\u{ae} Operating System";
        let with = |file, says: &[&'static str], signature| {
            standing(&Owner {
                says: says.to_vec(),
                ..owner(file, signature)
            })
        };
        assert_eq!(
            with("notes.exe", &[windows], Signature::None),
            Standing::FalseName
        );
        assert_eq!(
            with("svchost.exe", &[], Signature::None),
            Standing::FalseName
        );
        assert_eq!(
            with("svchost.exe", &[], signed("Somebody")),
            Standing::FalseName
        );
        for signature in [Signature::Unknown, signed("Microsoft Windows")] {
            let found = with("svchost.exe", &[windows], signature);
            assert_ne!(found, Standing::FalseName);
        }
        // Honest programs name Windows too, and share a file name with it.
        for says in ["Windows Terminal Helper", "Notes for Microsoft Windows", ""] {
            assert_eq!(
                with("notes.exe", &[says], Signature::None),
                Standing::Unknown,
                "{says}"
            );
        }
        assert_eq!(with("notepad.exe", &[], Signature::None), Standing::Unknown);
    }

    #[test]
    fn the_covered_part_is_that_of_the_exam() {
        let area = |left, top, right, bottom| Area {
            left,
            top,
            right,
            bottom,
        };
        let exam = area(0, 0, 1000, 1000);
        for (window, covers) in [
            (area(0, 0, 1000, 1000), Some(100)),
            (area(-500, -500, 3000, 3000), Some(100)),
            (area(900, 0, 1900, 1000), Some(10)),
            (area(10, 10, 60, 60), Some(0)),
            (area(992, 0, 2000, 1000), None),
            (area(1000, 0, 2000, 1000), None),
            (area(500, 500, 400, 600), None),
        ] {
            assert_eq!(covered_percent(exam, window), covers, "{window:?}");
        }
        assert!(area(0, 0, 5000, 1).is_tiny() && area(0, 0, 0, 0).is_tiny());
        assert!(!area(0, 0, 40, 40).is_tiny());
    }

    #[test]
    fn input_methods_are_known_by_their_windows() {
        for class in [
            "IME",
            "MSCTFIME UI",
            "Microsoft.IME.UIManager.CandidateWindow.Host",
            "GoogleJapaneseInputCandidateWindow",
        ] {
            assert!(looks_like_input_method(class), "{class}");
        }
        for class in [
            "Chrome_WidgetWin_1",
            "TimeWindow",
            "Anime Player",
            "RuntimeHost",
        ] {
            assert!(!looks_like_input_method(class), "{class}");
        }
    }

    fn stranger(id: isize) -> Above {
        Above { id, keep: false }
    }
    fn helper(id: isize) -> Above {
        Above { id, keep: true }
    }

    #[test]
    fn the_exam_goes_above_a_window_that_stays() {
        let mut order = OnTop::default();
        assert_eq!(order.decide(0, &[stranger(1)]), Order::Leave);
        assert_eq!(order.decide(1_500, &[stranger(1)]), Order::Leave);
        assert_eq!(order.decide(3_000, &[stranger(1)]), Order::Top);
        assert_eq!(order.decide(4_500, &[]), Order::Leave);
    }

    #[test]
    fn nothing_moves_for_helpers_and_for_what_is_gone_at_once() {
        let mut order = OnTop::default();
        for look in 0..20 {
            assert_eq!(
                order.decide(look * 1_500, &[helper(1), helper(2)]),
                Order::Leave
            );
        }
        for look in 20..40 {
            let above = [stranger(3)];
            let above = &above[..usize::from(look % 3 != 0)];
            assert_eq!(order.decide(look * 1_500, above), Order::Leave);
        }
    }

    #[test]
    fn a_helper_is_never_covered() {
        let mut order = OnTop::default();
        order.decide(0, &[helper(1), helper(2), stranger(3)]);
        order.decide(1_500, &[helper(1), helper(2), stranger(3)]);
        assert_eq!(
            order.decide(3_000, &[helper(1), helper(2), stranger(3)]),
            Order::Below(2)
        );
        let mut order = OnTop::default();
        for look in 0..20 {
            let above = [stranger(3), helper(1)];
            assert_eq!(order.decide(look * 1_500, &above), Order::Leave);
        }
    }

    #[test]
    fn a_window_that_keeps_coming_back_is_answered_less_and_less() {
        let raised = |order: &mut OnTop, from: u64, to: u64| {
            (from / 1_500..to / 1_500)
                .filter(|look| order.decide(look * 1_500, &[stranger(1)]) != Order::Leave)
                .count()
        };
        let mut order = OnTop::default();
        let first_minute = raised(&mut order, 0, 60_000);
        assert!((4..=7).contains(&first_minute), "{first_minute}");
        let hour = raised(&mut order, 60_000, 3_660_000);
        assert!((55..=60).contains(&hour), "{hour}");
        // After a quiet minute the first answer comes quickly again.
        for look in 0..60 {
            order.decide(3_700_000 + look * 1_500, &[]);
        }
        for (look, expected) in [Order::Leave, Order::Leave, Order::Top].iter().enumerate() {
            let now = 3_800_000 + look as u64 * 1_500;
            assert_eq!(order.decide(now, &[stranger(1)]), *expected);
        }
    }
}
