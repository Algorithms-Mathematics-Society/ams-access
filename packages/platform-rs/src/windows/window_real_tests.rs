//! Real windows of a real second process: this test program, started again.

use super::overlay_rules::{Order, Place, Signature, Standing, Window};
use super::program_scan::{ask_to_close_windows, before_the_exam};
use super::window_watch::{signature_of, Seen};
use super::{
    is_on_top, program_identity as identity, put_on_top, running_programs, scan_processes,
    window_list, WindowWatch,
};
use crate::program_watch::event::Now;
use crate::program_watch::Watch;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use windows::core::w;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::*;

const SHAPE: &str = "AMS_TEST_WINDOW";

/// The window of another process that the new one belongs to.
const OWNER: &str = "AMS_TEST_OWNER";

/// The second process answers nothing any more once its window had the keyboard so long.
const HANGS: &str = "AMS_TEST_HANGS";
pub(super) const HANGS_AFTER_MS: u64 = 300;

/// `style` in the extended styles, `affinity` as Windows takes it.
fn open_window(style: WINDOW_EX_STYLE, affinity: u32, x: i32) -> (HWND, bool) {
    let owner = std::env::var(OWNER).ok().and_then(|id| id.parse().ok());
    let owner = owner.map(|id: isize| HWND(id as *mut _));
    unsafe {
        let window = CreateWindowExW(
            style,
            w!("STATIC"),
            w!("AMS test"),
            WS_POPUP | WS_VISIBLE,
            x,
            100,
            200,
            200,
            owner,
            None,
            None,
            None,
        )
        .unwrap();
        if style.contains(WS_EX_LAYERED) {
            let _ = SetLayeredWindowAttributes(window, Default::default(), 200, LWA_ALPHA);
        }
        let accepted = affinity == 0
            || SetWindowDisplayAffinity(window, WINDOW_DISPLAY_AFFINITY(affinity)).is_ok();
        (window, accepted)
    }
}

pub(super) fn pump() {
    let mut message = MSG::default();
    unsafe {
        while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
            DispatchMessageW(&message);
        }
    }
}

/// The second process. Only does something when a test here starts it.
#[test]
fn second_process() {
    let Ok(shape) = std::env::var(SHAPE) else {
        return;
    };
    let (style, affinity) = shape.split_once(' ').unwrap();
    let style = WINDOW_EX_STYLE(style.parse().unwrap());
    let (window, accepted) = open_window(style, affinity.parse().unwrap(), 100);
    println!("\nwindow {} {accepted}", window.0 as isize);
    std::io::stdout().flush().unwrap();
    // Until the test closes the pipe, also when it fails.
    let waiting = std::thread::spawn(|| std::io::stdin().read(&mut [0u8]));
    let (start, mut hung) = (Instant::now(), 0);
    while !waiting.is_finished() && start.elapsed() < Duration::from_secs(60) {
        pump();
        let hangs = std::env::var_os(HANGS).is_some();
        if hangs && unsafe { GetForegroundWindow() } == window {
            hung += 10;
        }
        if hung >= HANGS_AFTER_MS / 2 {
            let _ = waiting.join();
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

pub(super) struct Other {
    pub(super) process: Child,
    pub(super) window: isize,
    /// Whether Windows took the wish to be left out of pictures.
    hidden: bool,
}

impl Other {
    pub(super) fn with(style: WINDOW_EX_STYLE, affinity: u32) -> Self {
        Self::of(&std::env::current_exe().unwrap(), style, affinity)
    }

    pub(super) fn of(program: &std::path::Path, style: WINDOW_EX_STYLE, affinity: u32) -> Self {
        Self::owned_by(None, program, style, affinity)
    }

    pub(super) fn hanging(style: WINDOW_EX_STYLE) -> Self {
        let program = std::env::current_exe().unwrap();
        Self::started(Some((HANGS, "1".into())), &program, style, 0)
    }

    fn owned_by(
        owner: Option<&Self>,
        program: &std::path::Path,
        style: WINDOW_EX_STYLE,
        affinity: u32,
    ) -> Self {
        let owner = owner.map(|other| (OWNER, other.window.to_string()));
        Self::started(owner, program, style, affinity)
    }

    fn started(
        setting: Option<(&str, String)>,
        program: &std::path::Path,
        style: WINDOW_EX_STYLE,
        affinity: u32,
    ) -> Self {
        let name = "windows::window_real_tests::second_process";
        let mut process = Command::new(program)
            .args([name, "--exact", "--nocapture"])
            .envs(setting)
            .env(SHAPE, format!("{} {affinity}", style.0))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let output = BufReader::new(process.stdout.take().unwrap());
        let line = output
            .lines()
            .map_while(Result::ok)
            .find(|line| line.starts_with("window "))
            .expect("the second process shows its window");
        let mut words = line.split(' ').skip(1);
        Self {
            process,
            window: words.next().unwrap().parse().unwrap(),
            hidden: words.next() == Some("true") && affinity != 0,
        }
    }

    fn seen_from(&self, exam: HWND) -> Option<Window> {
        pump();
        let windows = window_list::look(Some(exam.0 as isize)).expect("the exam is in the list");
        windows.into_iter().find(|window| window.id == self.window)
    }
}

/// Does `step` until these windows are drawn in this order, from the top down.
/// The threads of the windows do the work, each in its own time.
fn until_in_order(order: &[isize], mut step: impl FnMut()) -> bool {
    for _ in 0..10 {
        step();
        for _ in 0..25 {
            pump();
            let all = window_list::all_windows().unwrap();
            let place = |id: &isize| all.iter().position(|window| window.0 as isize == *id);
            if order.iter().map(|id| place(id).unwrap()).is_sorted() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    false
}

fn arrange(order: &[isize]) {
    for bottom in (0..order.len()).rev() {
        let done = until_in_order(&order[bottom..], || put_on_top(order[bottom]));
        assert!(done, "{order:?} from {bottom}");
    }
}

impl Drop for Other {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// There is one desktop, and every test changes the order of its windows.
static DESKTOP: Mutex<()> = Mutex::new(());

pub(super) fn alone_on_the_desktop() -> MutexGuard<'static, ()> {
    DESKTOP.lock().unwrap_or_else(|error| error.into_inner())
}

/// Wine does not take the mark a window sets to stay out of pictures.
pub(super) fn is_wine() -> bool {
    use windows::core::s;
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    unsafe {
        let system = GetModuleHandleW(w!("ntdll.dll")).unwrap();
        GetProcAddress(system, s!("wine_get_version")).is_some()
    }
}

/// Stands for the exam window, on the thread of the test.
pub(super) struct Exam(pub(super) HWND, #[allow(dead_code)] MutexGuard<'static, ()>);
impl Exam {
    pub(super) fn open(style: WINDOW_EX_STYLE) -> Self {
        let alone = alone_on_the_desktop();
        Self(open_window(style, 0, 50).0, alone)
    }
}
impl Drop for Exam {
    fn drop(&mut self) {
        let _ = unsafe { DestroyWindow(self.0) };
    }
}

/// The question no document answers: may another process read this mark?
#[test]
fn the_mark_of_another_process_can_be_read() {
    let exam = Exam::open(WS_EX_TOPMOST);
    for layered in [WINDOW_EX_STYLE(0), WS_EX_LAYERED] {
        for affinity in [0, 0x01, 0x11] {
            let other = Other::with(WS_EX_TOPMOST | WS_EX_NOACTIVATE | layered, affinity);
            // Otherwise this test would answer nothing.
            assert!(
                other.hidden || affinity == 0 || is_wine(),
                "Windows did not take the mark {affinity:#x}, layered {}",
                layered.0 != 0
            );
            arrange(&[other.window, exam.0 .0 as isize]);
            let seen = other.seen_from(exam.0).expect("it lies over the exam");
            println!(
                "layered {} affinity {affinity:#x}: {seen:?}",
                layered.0 != 0
            );
            assert!(seen.is_over_exam(), "{seen:?}");
            assert_eq!(seen.pid, other.process.id());
            assert!(seen.covers.is_some_and(|percent| percent > 50), "{seen:?}");
            assert_eq!(seen.hides, Some(other.hidden), "{layered:?} {affinity:#x}");
        }
    }
}

#[test]
fn a_window_that_clicks_pass_through_is_known() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let through = WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW;
    let other = Other::with(through, 0);
    arrange(&[other.window, exam.0 .0 as isize]);
    let seen = other.seen_from(exam.0).unwrap();
    assert!(seen.click_through && seen.is_over_exam(), "{seen:?}");
    // A tool window has no place in the task bar.
    assert!(!seen.ordinary);
    drop(other);
    let ordinary = Other::with(WS_EX_APPWINDOW, 0);
    let seen = ordinary.seen_from(exam.0).unwrap();
    assert!(seen.ordinary && !seen.click_through, "{seen:?}");
    // Whether Windows gives a new window the keyboard is up to Windows.
    assert!(
        matches!(seen.place, Place::Behind | Place::Front),
        "{seen:?}"
    );
    unsafe {
        let _ = ShowWindowAsync(HWND(ordinary.window as *mut _), SW_SHOWMINNOACTIVE);
    }
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(ordinary.seen_from(exam.0).unwrap().place, Place::Minimised);
}

#[test]
fn the_exam_goes_above_another_window_and_leaves_the_keyboard_where_it_is() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let watch = WindowWatch::new(raw);
    let stranger = Other::with(WS_EX_TOPMOST | WS_EX_NOACTIVATE, 0);
    let helper = Other::with(WS_EX_TOPMOST | WS_EX_NOACTIVATE, 0);
    for _ in 0..3 {
        arrange(&[stranger.window, raw]);
        let front = unsafe { GetForegroundWindow() };
        assert!(until_in_order(&[raw, stranger.window], || watch.put(Order::Top)));
        // Other tests open and close windows meanwhile.
        assert!(front == exam.0 || unsafe { GetForegroundWindow() } != exam.0);
    }
    // Directly below a window that has to stay visible, and above the next one.
    arrange(&[helper.window, stranger.window, raw]);
    let below = || watch.put(Order::Below(helper.window));
    assert!(until_in_order(
        &[helper.window, raw, stranger.window],
        below
    ));
    assert!(is_on_top(raw));
}

/// The style is read from Windows, so a change from outside is noticed.
#[test]
fn an_exam_that_is_no_longer_on_top_is_noticed_and_put_back() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    assert!(is_on_top(raw));
    let how = SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE;
    unsafe { SetWindowPos(exam.0, Some(HWND_NOTOPMOST), 0, 0, 0, 0, how) }.unwrap();
    assert!(!is_on_top(raw));
    put_on_top(raw);
    pump();
    assert!(is_on_top(raw));
}

#[test]
fn a_look_is_cheap() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let _other = Other::with(WS_EX_TOPMOST, 0);
    let start = Instant::now();
    for _ in 0..50 {
        window_list::look(Some(exam.0 .0 as isize)).unwrap();
    }
    let each = start.elapsed() / 50;
    println!("one look at all windows: {each:?}");
    assert!(each < Duration::from_millis(100), "{each:?}");
}

#[test]
fn a_program_is_known_by_its_file() {
    let own = identity::path_of(std::process::id()).unwrap();
    let real = std::env::current_exe().unwrap();
    assert_eq!(own.file_name(), real.file_name());
    let start = Instant::now();
    let found = identity::identity(&own, start + Duration::from_secs(5)).unwrap();
    println!("reading one program: {:?}", start.elapsed());
    assert_eq!(found.signer, None);
    let start = Instant::now();
    let signature = identity::signature(&own);
    println!(
        "checking one signature: {:?} {signature:?}",
        start.elapsed()
    );
    // Nobody signs a test program. Trust needs a yes.
    assert!(!matches!(signature, Signature::Valid(_)));
    assert_eq!(found.standing(signature), Standing::Unknown);
    // Known now, so no time is needed.
    assert!(identity::identity(&own, start).is_some());
    let system = std::env::var("SystemRoot").unwrap();
    let part = std::path::Path::new(&system).join("System32\\notepad.exe");
    assert!(identity::identity(&part, Instant::now()).is_none());
    let found = identity::identity(&part, Instant::now() + Duration::from_secs(5)).unwrap();
    let signature = identity::signature(&part);
    println!("{found:?} {signature:?}");
    assert_eq!(found.standing(signature), Standing::Trusted);
}

/// This test program under the name of another one.
pub(super) struct Copied(pub(super) std::path::PathBuf);
impl Copied {
    pub(super) fn named(file: &str) -> Self {
        let folder =
            std::env::temp_dir().join(format!("ams-windows-{}-{file}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let copy = folder.join(file);
        std::fs::copy(std::env::current_exe().unwrap(), &copy).unwrap();
        Self(copy)
    }
}
impl Drop for Copied {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(self.0.parent().unwrap());
    }
}

/// Looks as the exam does until all signatures are read, and tells what staff get.
fn events_of(exam: isize) -> Vec<serde_json::Value> {
    let mut windows = WindowWatch::new(exam);
    let mut watch = Watch::new();
    let mut events = Vec::new();
    for look in 0..8u64 {
        pump();
        let start = Instant::now();
        let seen: Seen = windows.look(look * 1_500, true, None);
        println!("look {look}: {:?}", start.elapsed());
        let now = Now {
            unix_ms: look * 1_500,
            from_server: false,
            steady_ms: look * 1_500,
        };
        for event in watch.look(seen.programs, now) {
            let mut told = serde_json::Value::Object(event.evidence);
            told["kind"] = event.kind.into();
            told["detail"] = event.detail.into();
            println!("{told}");
            events.push(told);
        }
        std::thread::sleep(Duration::from_millis(400));
    }
    events
}

#[test]
fn staff_are_told_about_a_browser_and_about_an_unknown_window_over_the_exam() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let copied = Copied::named("chrome.exe");
    let chrome = Other::of(&copied.0, WS_EX_APPWINDOW, 0);
    let stranger = Other::with(WS_EX_TOPMOST | WS_EX_NOACTIVATE, 0);
    arrange(&[stranger.window, raw]);
    // Reading a large file takes a while on a slow disk.
    let own = std::env::current_exe().unwrap();
    for program in [&copied.0, &own] {
        let started = Instant::now();
        let path = [&chrome, &stranger]
            .iter()
            .filter_map(|other| identity::path_of(other.process.id()))
            .find(|path| path.file_name() == program.file_name())
            .unwrap();
        let program = identity::identity(&path, started + Duration::from_secs(60)).unwrap();
        while signature_of(&program).is_none() {
            assert!(started.elapsed() < Duration::from_secs(60), "{path:?}");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let events = events_of(raw);
    let of = |kind: &str| -> Vec<_> { events.iter().filter(|it| it["kind"] == kind).collect() };
    let over = of("unknown_window_over_exam");
    assert_eq!(over.len(), 1, "{events:?}");
    let own = own.file_stem().unwrap().to_string_lossy().to_lowercase();
    assert_eq!(over[0]["program"], own);
    // Whether Windows gives a new window the keyboard is up to Windows.
    let place = over[0]["place"].as_str().unwrap();
    assert!(["on_top", "front"].contains(&place), "{place}");
    // If the exam was left for it, this entry stands in for the leaving.
    let weight = if place == "front" { "warning" } else { "info" };
    assert_eq!(over[0]["severity"], weight);
    // Wherever Windows put the window of the browser: told by its name, and once for
    // each way it was open.
    let browser: Vec<_> = events.iter().filter(|it| it["key"] == "chrome").collect();
    assert!((1..=2).contains(&browser.len()), "{events:?}");
    assert_eq!(browser[0]["program"], "Google Chrome");
    // No title and no folder leaves the computer.
    let all = serde_json::to_string(&events).unwrap();
    assert!(
        !all.contains("AMS test") && !all.contains("ams-windows-"),
        "{all}"
    );
    drop(stranger);

    let open = scan_processes();
    assert!(!open.found.iter().any(|name| name.contains("chrome")));
    let open = open.open.expect("Windows lists the windows");
    let asked: Vec<_> = open.iter().filter(|it| it.key == "chrome").collect();
    assert_eq!(asked.len(), 1, "{open:?}");
    assert_eq!(asked[0].over_exam, "unknown");

    let ours = |pid| pid == chrome.process.id();
    assert!(!ask_to_close_windows("firefox", ours));
    assert!(ask_to_close_windows("chrome", ours));
    let gone = (0..100).any(|_| {
        std::thread::sleep(Duration::from_millis(50));
        chrome.seen_from(exam.0).is_none()
    });
    assert!(gone, "the browser closes its window when it is asked");
}

/// Many programs draw with the same webview. Its menus belong to the program; a window
/// that belongs to nobody else is told.
#[test]
fn a_webview_with_a_window_of_its_own_is_told_and_a_menu_of_it_counts_for_its_program() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let copied = Copied::named("msedgewebview2.exe");
    let program = Other::with(WS_EX_APPWINDOW, 0);
    let over = WS_EX_TOPMOST | WS_EX_NOACTIVATE;
    let menu = Other::owned_by(Some(&program), &copied.0, over, 0);
    arrange(&[menu.window, raw]);
    let seen = menu.seen_from(exam.0).unwrap();
    assert!(seen.is_over_exam() && !seen.ordinary, "{seen:?}");
    assert_eq!(seen.pid, program.process.id());
    drop(menu);

    let own = Other::of(&copied.0, over, 0);
    arrange(&[own.window, raw]);
    assert_eq!(own.seen_from(exam.0).unwrap().pid, own.process.id());
    let path = identity::path_of(own.process.id()).unwrap();
    let started = Instant::now();
    let file = identity::identity(&path, started + Duration::from_secs(60)).unwrap();
    while signature_of(&file).is_none() {
        assert!(started.elapsed() < Duration::from_secs(60), "{path:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    let events = events_of(raw);
    let told = events.iter().filter(|it| it["program"] == "msedgewebview2");
    assert_eq!(told.count(), 1, "{events:?}");
}

#[test]
fn a_tool_for_hidden_help_has_to_be_closed_also_without_a_window() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let copied = Copied::named("cluely.exe");
    let tool = Other::of(&copied.0, WS_EX_TOPMOST | WS_EX_TOOLWINDOW, 0x11);
    let scan = scan_processes();
    assert!(scan.found.contains(&"Cluely".to_string()) && !scan.clean);
    // It is asked for once, not a second time among the open programs.
    assert!(scan.open.unwrap().iter().all(|it| it.key != "cluely"));
    // During the exam nobody is asked to close other programs, and this one still counts.
    let programs = running_programs().unwrap();
    let scan = before_the_exam(&programs, |_| false, true);
    assert!(scan.open.is_none());
    assert!(scan.has_to_be_closed.contains(&"Cluely".to_string()));
    assert!(!tool.seen_from(exam.0).unwrap().ordinary);
}
