//! What runs on this computer and which windows it has, as `program_watch` takes
//! it. Programs are only compared with the list here: one that is neither on it
//! nor in front of the exam nor hides a window is not named anywhere.

use super::overlay_rules::{is_windows_helper, says_windows, Signature, Standing, Window};
use super::program_identity::{self as identity, FileIdentity};
use super::window_list;
use crate::program_watch::access::{check, Access, Proof};
use crate::program_watch::list::{find, Listed, Named, System};
use crate::program_watch::{ask_to_close, Answer, Place, Sighting};
use core_rs::exam::OpenProgram;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// A running program with its windows.
pub(super) struct Running<'a> {
    /// From the list of processes, in lower case.
    pub file: &'a str,
    pub identity: Option<Arc<FileIdentity>>,
    /// Windows does not say which file it is, so there will be no identity later either.
    pub unreadable: bool,
    pub windows: Vec<&'a Window>,
}

/// Everything that runs for this account. `until`: files that were not read by
/// then are read at the next look.
pub(super) fn running<'a>(
    processes: &'a [(String, u32)],
    windows: &'a [Window],
    until: Instant,
) -> Vec<Running<'a>> {
    let own = session_of(std::process::id());
    // Services belong to the computer, so to nobody else.
    let is_here = |pid| own.is_none() || [own, Some(0)].contains(&session_of(pid));
    let mut by_process: HashMap<u32, Vec<&Window>> = HashMap::new();
    for window in windows {
        by_process.entry(window.pid).or_default().push(window);
    }
    processes
        .iter()
        .filter(|(_, pid)| *pid != 0 && *pid != std::process::id())
        .filter(|(_, pid)| is_here(*pid))
        .filter_map(|(file, pid)| {
            let windows = by_process.remove(pid).unwrap_or_default();
            if is_only_a_webview(file, &windows) {
                return None;
            }
            let path = identity::path_of(*pid);
            Some(Running {
                file,
                unreadable: path.is_none(),
                identity: path.and_then(|path| identity::identity(&path, until)),
                windows,
            })
        })
        .collect()
}

pub(super) const WEBVIEW: &str = "msedgewebview2.exe";

/// The webview of many programs, ours too: the program has a process of its own, and the
/// windows count for that. One with a window that belongs to nobody else is a program.
fn is_only_a_webview(file: &str, windows: &[&Window]) -> bool {
    file == WEBVIEW && windows.is_empty()
}

/// Somebody else is signed in as well: their desktop runs beside ours.
pub(super) fn other_account(processes: &[(String, u32)]) -> bool {
    let own = session_of(std::process::id());
    own.is_some()
        && processes
            .iter()
            .filter(|(file, _)| file == "explorer.exe")
            .any(|(_, pid)| session_of(*pid).is_some_and(|session| Some(session) != own))
}

fn session_of(pid: u32) -> Option<u32> {
    use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    let mut session = 0;
    unsafe { ProcessIdToSessionId(pid, &mut session) }.ok()?;
    Some(session)
}

/// `signature` gives None until it was read; a program that has to be judged by
/// it waits for the next look.
pub(super) fn sightings(
    running: &[Running],
    mut signature: impl FnMut(&Arc<FileIdentity>) -> Option<Signature>,
) -> Vec<Sighting> {
    let mut found = Vec::new();
    for program in running {
        match listed(program) {
            Some(listed) => found.extend(of_listed(program, listed, &mut signature)),
            None => found.extend(of_unlisted(program, &mut signature)),
        }
    }
    found
}

pub(super) fn listed(program: &Running) -> Option<&'static Listed> {
    let odd = |window: &&Window| window.is_over_exam() || window.hides == Some(true);
    known(program)[usize::from(program.windows.iter().any(odd))]
}

type Known = HashMap<String, (Option<Arc<FileIdentity>>, [Option<&'static Listed>; 2])>;

/// Its entry, without and with a second sign. Comparing all names is too much work
/// for every look, and the answer stays the same as long as the file does.
fn known(program: &Running) -> [Option<&'static Listed>; 2] {
    static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
    let place = match &program.identity {
        Some(identity) => identity.path.to_string_lossy().into_owned(),
        None => program.file.to_owned(),
    };
    let mut known = KNOWN.lock().unwrap_or_else(|error| error.into_inner());
    let known = known.get_or_insert_default();
    if let Some((identity, answer)) = known.get(&place) {
        let same = match (identity, &program.identity) {
            (Some(one), Some(other)) => Arc::ptr_eq(one, other),
            (None, None) => true,
            _ => false,
        };
        if same {
            return *answer;
        }
    }
    let identity = program.identity.as_deref();
    let mut names = vec![program.file];
    names.extend(identity.into_iter().flat_map(FileIdentity::names));
    let answer = [false, true].map(|second_sign| {
        // The signer as it stands in the file, not checked: a name is no proof either.
        let by = |maker| {
            let named = Named {
                names: names.clone(),
                bundle_id: None,
                maker,
                second_sign,
            };
            find(System::Windows, &named)
        };
        let signer = identity.and_then(|it| it.signer.as_deref());
        let company = identity.and_then(|it| it.company.as_deref());
        by(signer).or_else(|| {
            let without_signer = by(company.filter(|_| signer.is_none()))?;
            let needs_signer = without_signer.only_signed || without_signer.maker_alone;
            (!needs_signer).then_some(without_signer)
        })
    });
    if known.len() >= 2_000 {
        known.clear();
    }
    known.insert(place, (program.identity.clone(), answer));
    answer
}

fn of_listed(
    program: &Running,
    listed: &'static Listed,
    signature: &mut impl FnMut(&Arc<FileIdentity>) -> Option<Signature>,
) -> Vec<Sighting> {
    let unseen = listed.category.works_unseen();
    let mut found: Vec<Sighting> = program
        .windows
        .iter()
        // A menu or a hidden helper window does not make a browser open.
        .filter(|window| unseen || window.ordinary || window.is_over_exam())
        .map(|window| with_window(Sighting::listed(listed, place(window)), window))
        .collect();
    if found.is_empty() && unseen {
        found.push(Sighting::listed(listed, Place::Background));
    }
    if !found.is_empty() {
        let signature = program.identity.as_ref().and_then(signature);
        for one in &mut found {
            signed(one, signature.as_ref());
        }
    }
    found
}

fn of_unlisted(
    program: &Running,
    signature: &mut impl FnMut(&Arc<FileIdentity>) -> Option<Signature>,
) -> Vec<Sighting> {
    let Some(identity) = &program.identity else {
        return match program.unreadable {
            true => of_unreadable(program),
            false => Vec::new(),
        };
    };
    let false_name = identity.looks_false();
    let odd = |window: &&Window| {
        let hides = window.hides == Some(true);
        // Any program can give its window the name of an input method, so that is
        // not enough for one that hides.
        !window.task_bar
            && (!window.input_method || hides)
            && (window.is_over_exam() || hides || (false_name && window.ordinary))
    };
    let windows: Vec<&&Window> = program
        .windows
        .iter()
        .filter(|window| odd(window))
        .collect();
    if windows.is_empty() {
        return Vec::new();
    }
    let Some(signature) = signature(identity) else {
        return Vec::new();
    };
    let access = identity.access(&signature);
    let standing = identity.standing(signature.clone());
    let signed_name = [&identity.product, &identity.description]
        .into_iter()
        .flatten()
        // All parts of Windows are one product.
        .find(|name| !says_windows(name));
    let name = match (&signature, signed_name) {
        (Signature::Valid(_), Some(name)) => name,
        _ => &identity.file,
    };
    windows
        .into_iter()
        .filter(|window| match standing {
            // Prompts and input of Windows itself, and nothing else, are left out.
            Standing::Helper => matches!(access, Access::Yes | Access::Perhaps),
            Standing::Trusted => window.ordinary && window.is_over_exam(),
            Standing::FalseName | Standing::Unknown => true,
        })
        .map(|window| {
            let (path, place) = (identity.path.to_string_lossy(), place(window));
            let one = match access {
                Access::Yes => Sighting::helper(path, place),
                Access::Perhaps => Sighting::perhaps_helper(path, place),
                Access::No | Access::False => Sighting::unlisted(path, name, place),
            };
            let mut one = with_window(one, window);
            signed(&mut one, Some(&signature));
            if standing == Standing::FalseName {
                let says = identity.description.as_ref().or(identity.product.as_ref());
                one.false_name = Some(says.unwrap_or(&identity.file).clone());
            }
            one
        })
        .collect()
}

/// Windows over the exam whose program Windows does not let us read, as one that runs
/// with more rights than we have. That is no sign against anybody: it is told with the
/// name of the process and as a note.
fn of_unreadable(program: &Running) -> Vec<Sighting> {
    let named = Named {
        names: vec![program.file],
        ..Named::default()
    };
    // Its name alone is no proof, and in doubt staff do not learn it.
    let may_help = is_windows_helper(program.file)
        || check(System::Windows, &named, Proof::default()) != Access::No;
    let over_exam =
        |window: &&&Window| !window.task_bar && !window.input_method && window.is_over_exam();
    program
        .windows
        .iter()
        .filter(over_exam)
        .map(|window| {
            let place = place(window);
            let one = match may_help {
                true => Sighting::perhaps_helper(program.file, place),
                false => Sighting::unlisted(program.file, program.file, place),
            };
            with_window(one, window)
        })
        .collect()
}

fn signed(one: &mut Sighting, signature: Option<&Signature>) {
    use crate::program_watch::Signature as Told;
    one.signature = match signature {
        Some(Signature::Valid(signer)) => {
            one.publisher = Some(signer.clone());
            Told::Valid
        }
        Some(Signature::Broken) => Told::Invalid,
        Some(Signature::None) => Told::Missing,
        Some(Signature::Unknown) | None => Told::Unknown,
    };
}

fn with_window(mut one: Sighting, window: &Window) -> Sighting {
    let answer = |yes: bool| if yes { Answer::Yes } else { Answer::No };
    one.over_exam = answer(window.is_over_exam() && window.covers.is_some());
    one.hidden_from_capture = window.hides.map_or(Answer::Unknown, answer);
    one.click_through = answer(window.click_through);
    one.covers = window.is_over_exam().then_some(window.covers.unwrap_or(0));
    one
}

fn place(window: &Window) -> Place {
    use super::overlay_rules::Place as On;
    match window.place {
        On::Front => Place::Front,
        On::OnTop => Place::OnTop,
        On::Behind => Place::Behind,
        On::Minimised => Place::Minimised,
        On::OtherDesktop => Place::OtherDesktop,
    }
}

/// So long the setup may read files it has not seen. What is left is read at the
/// next look, and until then known by its file name alone.
const READING: Duration = Duration::from_millis(1_000);

/// What the setup asks the candidate to close.
pub(super) struct BeforeTheExam {
    /// Tools made for hidden help.
    pub has_to_be_closed: Vec<String>,
    /// None: Windows did not list the windows, or it is not asked for.
    pub open: Option<Vec<OpenProgram>>,
}

/// `is_blocked`: programs that are asked for already. During the exam nobody is asked to
/// close anything; the windows are still looked at, because some tools for hidden help
/// have an ordinary name and are known by a window that hides.
pub(super) fn before_the_exam(
    processes: &[(String, u32)],
    is_blocked: fn(&str) -> bool,
    during_the_exam: bool,
) -> BeforeTheExam {
    let windows = window_list::look(None);
    let known = windows.as_deref().unwrap_or_default();
    let mut running = running(processes, known, Instant::now() + READING);
    running.retain(|program| !is_blocked(program.file));
    let mut has_to_be_closed: Vec<String> = running
        .iter()
        .filter_map(|program| {
            let tool = listed(program).filter(|tool| tool.has_to_be_closed())?;
            Some(tool.name_to_close(System::Windows, program.file))
        })
        .collect();
    has_to_be_closed.sort_unstable();
    has_to_be_closed.dedup();
    // The signature changes nothing here and takes time.
    let asked = windows.is_some() && !during_the_exam;
    let open = asked.then(|| {
        let mut found = sightings(&running, |_| None);
        for one in &mut found {
            // The exam is not in front of anything yet.
            one.over_exam = Answer::Unknown;
        }
        ask_to_close(found)
    });
    BeforeTheExam {
        has_to_be_closed,
        open,
    }
}

/// Asks a listed program to close, as the X of its window does: it can still ask
/// about unsaved work, and it may refuse. Whether it was asked.
pub fn ask_program_to_close(key: &str) -> bool {
    ask_to_close_windows(key, |_| true)
}

/// Only in processes that `may` be asked, so that a test leaves other programs alone.
pub(super) fn ask_to_close_windows(key: &str, may: impl Fn(u32) -> bool) -> bool {
    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE};
    let (Ok(processes), Some(windows)) = (super::running_programs(), window_list::look(None))
    else {
        return false;
    };
    let mut asked = false;
    for program in running(&processes, &windows, Instant::now() + READING) {
        if !listed(&program).is_some_and(|it| it.confirmed && it.key == key) {
            continue;
        }
        let windows = program.windows.iter();
        for window in windows.filter(|window| window.ordinary && may(window.pid)) {
            let window = HWND(window.id as *mut _);
            asked |= unsafe { PostMessageW(Some(window), WM_CLOSE, WPARAM(0), LPARAM(0)) }.is_ok();
        }
    }
    asked
}

#[cfg(test)]
mod tests {
    use super::super::overlay_rules::Place as On;
    use super::*;
    use std::path::PathBuf;

    fn file(name: &str) -> Arc<FileIdentity> {
        Arc::new(FileIdentity {
            path: PathBuf::from(format!("C:\\Programs\\{name}")),
            file: name.into(),
            ..Default::default()
        })
    }

    fn window(place: On) -> Window {
        Window {
            place,
            ordinary: true,
            covers: Some(40),
            hides: Some(false),
            ..Default::default()
        }
    }

    fn seen(
        identity: &Arc<FileIdentity>,
        windows: &[Window],
        signature: Option<Signature>,
    ) -> Vec<Sighting> {
        let program = Running {
            file: &identity.file,
            identity: Some(identity.clone()),
            unreadable: false,
            windows: windows.iter().collect(),
        };
        sightings(&[program], |_| signature.clone())
    }

    fn valid(signer: &str) -> Option<Signature> {
        Some(Signature::Valid(signer.into()))
    }

    #[test]
    fn a_browser_counts_with_a_window_and_a_remote_control_always() {
        let chrome = file("chrome.exe");
        assert!(seen(&chrome, &[], None).is_empty());
        let menu = Window {
            ordinary: false,
            ..window(On::Behind)
        };
        assert!(seen(&chrome, std::slice::from_ref(&menu), None).is_empty());
        for place in [On::Behind, On::Minimised, On::OtherDesktop, On::Front] {
            assert_eq!(seen(&chrome, &[window(place)], None).len(), 1, "{place:?}");
        }
        // Picture in picture has no place in the task bar.
        let small = Window {
            place: On::OnTop,
            ..menu
        };
        assert_eq!(seen(&chrome, &[small], None)[0].place, Place::OnTop);
        let remote = seen(&file("anydesk.exe"), &[], valid("AnyDesk Software GmbH"));
        assert_eq!(remote[0].place, Place::Background);
        assert_eq!(
            remote[0].publisher.as_deref(),
            Some("AnyDesk Software GmbH")
        );
    }

    #[test]
    fn a_renamed_copy_is_known_by_what_its_file_says() {
        let mut renamed = (*file("notes.exe")).clone();
        renamed.original = Some("anydesk.exe".into());
        assert_eq!(seen(&Arc::new(renamed), &[], None).len(), 1);
    }

    #[test]
    fn an_unlisted_program_is_named_only_when_it_is_in_front_or_hides() {
        let notes = file("notes.exe");
        let none = Some(Signature::None);
        let hides = Window {
            hides: Some(true),
            ..window(On::Behind)
        };
        assert!(seen(&notes, &[window(On::Behind)], none.clone()).is_empty());
        assert!(seen(&notes, &[], none.clone()).is_empty());
        let over = &seen(&notes, &[window(On::OnTop)], none.clone())[0];
        assert_eq!((over.over_exam, over.covers), (Answer::Yes, Some(40)));
        assert_eq!(over.false_name, None);
        let hidden = &seen(&notes, &[hides], none)[0];
        assert_eq!(hidden.hidden_from_capture, Answer::Yes);
        assert_eq!((hidden.over_exam, hidden.covers), (Answer::No, None));
        // Not judged before the signature was read.
        assert!(seen(&notes, &[window(On::OnTop)], None).is_empty());
    }

    #[test]
    fn helpers_and_notices_of_the_system_are_never_named() {
        let over = window(On::OnTop);
        let notice = Window {
            ordinary: false,
            ..over.clone()
        };
        let events = |file: &Arc<FileIdentity>, signature: Option<Signature>, window: &Window| {
            let mut watch = crate::program_watch::Watch::new();
            let mut events = Vec::new();
            for secs in [0, 2, 4, 6] {
                let look = crate::program_watch::Look {
                    found: seen(file, std::slice::from_ref(window), signature.clone()),
                    failed: vec![],
                };
                let now = crate::program_watch::event::Now {
                    unix_ms: secs * 1_000,
                    from_server: false,
                    steady_ms: secs * 1_000,
                };
                events.extend(watch.look(look, now));
            }
            events
        };
        let large = Window {
            covers: Some(100),
            ..over.clone()
        };
        for (path, signer) in [
            (r"C:\Program Files\NVDA\nvda.exe", "NV Access Limited"),
            (r"C:\Windows\System32\magnify.exe", "Microsoft Windows"),
            (r"C:\Windows\System32\osk.exe", "Microsoft Windows"),
        ] {
            let mut tool = (*file(path.rsplit('\\').next().unwrap())).clone();
            tool.path = path.into();
            let tool = Arc::new(tool);
            assert!(events(&tool, valid(signer), &over).is_empty(), "{path}");
            assert!(events(&tool, valid(signer), &notice).is_empty(), "{path}");
            assert_eq!(tool.standing(valid(signer).unwrap()), Standing::Helper);
            // Over most of the exam it is a note that does not say what it was.
            let told = events(&tool, valid(signer), &large);
            assert_eq!(told.len(), 1, "{path}");
            let told = format!("{told:?}").to_lowercase();
            for word in [tool.file.trim_end_matches(".exe"), &signer.to_lowercase()] {
                assert!(!told.contains(word), "{told}");
            }
            // Signed by somebody else, it is an unknown program with a borrowed name.
            assert_eq!(events(&tool, valid("Somebody"), &over).len(), 1, "{path}");
        }
        let windows = Some("Microsoft Windows");
        let shell = file("shellexperiencehost.exe");
        assert!(seen(
            &shell,
            std::slice::from_ref(&notice),
            windows.and_then(valid)
        )
        .is_empty());
        // An ordinary window of a trusted maker over the exam is one all the same.
        assert_eq!(
            seen(&file("notepad.exe"), &[over], windows.and_then(valid)).len(),
            1
        );
        for own in [
            Window {
                input_method: true,
                ..notice.clone()
            },
            Window {
                task_bar: true,
                ..notice
            },
        ] {
            assert!(seen(&file("x.exe"), &[own], Some(Signature::None)).is_empty());
        }
    }

    #[test]
    fn a_window_whose_program_cannot_be_read_is_a_note_after_three_looks() {
        use crate::program_watch::{event::Now, Look, Watch};
        let events = |file: &str, unreadable: bool, window: Window| {
            let mut watch = Watch::new();
            let mut events = Vec::new();
            for look in 0..4u64 {
                let program = Running {
                    file,
                    identity: None,
                    unreadable,
                    windows: vec![&window],
                };
                let found = sightings(&[program], |_| None);
                let now = Now {
                    unix_ms: look * 1_500,
                    from_server: false,
                    steady_ms: look * 1_500,
                };
                let look_ = Look {
                    found,
                    ..Look::default()
                };
                let told = watch.look(look_, now);
                assert!(told.is_empty() || look == 2, "{look}: {told:?}");
                events.extend(told);
            }
            events
        };
        for place in [On::OnTop, On::Front] {
            let told = events("tool.exe", true, window(place));
            assert_eq!(told.len(), 1, "{place:?}");
            assert_eq!(told[0].kind, "unknown_window_over_exam");
            assert_eq!(told[0].evidence["program"], "tool");
            assert_eq!(told[0].evidence["severity"], "info");
            assert_eq!(told[0].evidence["signature"], "unknown");
        }
        // What may help somebody, or asks for a password, is not named.
        for file in ["magnify.exe", "consent.exe"] {
            let told = events(file, true, window(On::OnTop));
            assert_eq!(told.len(), 1, "{file}");
            let told = format!("{told:?}").to_lowercase();
            assert!(!told.contains(file.trim_end_matches(".exe")), "{told}");
        }
        // Behind the exam it is nothing, and a file that is read at the next look waits.
        assert!(events("tool.exe", true, window(On::Behind)).is_empty());
        assert!(events("tool.exe", false, window(On::OnTop)).is_empty());
    }

    #[test]
    fn a_webview_counts_only_with_a_window_of_its_own() {
        let over = window(On::OnTop);
        assert!(is_only_a_webview(WEBVIEW, &[]));
        assert!(!is_only_a_webview(WEBVIEW, &[&over]));
        assert!(!is_only_a_webview("notes.exe", &[]));
        let mut webview = (*file(WEBVIEW)).clone();
        webview.product = Some("Microsoft Edge WebView2".into());
        webview.description = webview.product.clone();
        let webview = Arc::new(webview);
        let microsoft = || valid("Microsoft Corporation");
        let told = seen(&webview, std::slice::from_ref(&over), microsoft());
        assert_eq!(told.len(), 1);
        // A small window of it is left alone, and so is every one behind the exam.
        let small = Window {
            ordinary: false,
            ..over.clone()
        };
        assert!(seen(&webview, &[small], microsoft()).is_empty());
        assert!(seen(&webview, &[window(On::Behind)], microsoft()).is_empty());
        // Anybody can take the name.
        assert_eq!(seen(&webview, &[over], Some(Signature::None)).len(), 1);
    }

    /// Magnifiers, keyboards, reading aids and tinted overlays that we know.
    #[test]
    fn the_exam_never_covers_a_tool_that_helps_to_see_read_or_type() {
        let over = window(On::OnTop);
        for (path, signature) in [
            (
                r"C:\Windows\System32\magnify.exe",
                valid("Microsoft Windows"),
            ),
            (r"C:\Windows\System32\osk.exe", valid("Microsoft Windows")),
            (r"C:\Programs\zt.exe", valid("Freedom Scientific Inc.")),
            (r"C:\Programs\zoomtext.exe", Some(Signature::Unknown)),
            (r"C:\Programs\readandwrite.exe", valid("Texthelp Ltd")),
            (r"C:\Programs\ruler.exe", valid("Claro Software Limited")),
            (r"C:\Programs\supernova.exe", Some(Signature::None)),
        ] {
            let mut tool = (*file(path.rsplit('\\').next().unwrap())).clone();
            tool.path = path.into();
            let standing = tool.standing(signature.unwrap());
            assert!(
                over.must_stay_visible(Some(standing)),
                "{path} {standing:?}"
            );
        }
        // One that nobody knows is an unknown window like any other.
        let unknown = file("tint.exe").standing(Signature::None);
        assert!(!over.must_stay_visible(Some(unknown)));
    }

    #[test]
    fn a_false_name_is_told_with_the_name_it_wears() {
        let mut host = (*file("svchost.exe")).clone();
        host.description = Some("Host Process for Windows Services".into());
        let host = Arc::new(host);
        let behind = [window(On::Behind)];
        let found = seen(&host, &behind, Some(Signature::None));
        let says = found[0].false_name.as_deref();
        assert_eq!(says, Some("Host Process for Windows Services"));
        // Not when the signature could not be read, and not for the real one.
        assert!(seen(&host, &behind, Some(Signature::Unknown))
            .iter()
            .all(|one| one.false_name.is_none()));
        assert!(seen(&host, &behind, valid("Microsoft Windows")).is_empty());
    }

    #[test]
    fn before_the_exam_only_listed_programs_with_a_window_are_asked_for() {
        let found = [
            seen(&file("chrome.exe"), &[window(On::Minimised)], None),
            seen(&file("chrome.exe"), &[window(On::Behind)], None),
            seen(&file("discord.exe"), &[], None),
            seen(
                &file("notes.exe"),
                &[window(On::OnTop)],
                Some(Signature::None),
            ),
        ];
        let open = ask_to_close(found.concat());
        assert_eq!(open.len(), 1, "{open:?}");
        assert_eq!(
            (open[0].key.as_str(), open[0].place.as_str()),
            ("chrome", "behind")
        );
    }
}
