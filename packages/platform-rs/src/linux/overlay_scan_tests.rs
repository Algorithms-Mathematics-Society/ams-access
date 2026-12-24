use super::*;
use crate::program_watch::{Answer, Place};
use std::io::Read;
use std::process::{Child, Command, Stdio};
use x11rb::connection::Connection;
use x11rb::protocol::shape::{ConnectionExt as _, SK, SO};
use x11rb::protocol::xproto::*;
use x11rb::wrapper::ConnectionExt as _;

#[test]
fn a_look_takes_at_most_a_hundredth_of_the_time() {
    assert_eq!(pause_after(Duration::from_millis(3)), PAUSE);
    assert_eq!(
        pause_after(Duration::from_millis(90)),
        Duration::from_secs(9)
    );
    assert_eq!(pause_after(Duration::from_secs(2)), LONGEST_PAUSE);
}

#[test]
fn a_question_is_answered_at_once_and_the_end_of_the_exam_too() {
    let (ask, asked) = channel();
    let soon = |millis| Instant::now() + Duration::from_millis(millis);
    // Nothing happens: the next look comes when it is due.
    let began = Instant::now();
    assert!(matches!(wait(soon(60), &asked, || true), Ok(None)));
    assert!(began.elapsed() >= Duration::from_millis(60));
    let asks = Asks(ask);
    let answer = std::thread::spawn(move || (asks.left(Instant::now()), asks));
    let began = Instant::now();
    let Ok(Some(Ask::Left { told, .. })) = wait(soon(10_000), &asked, || true) else {
        panic!("no question");
    };
    assert!(began.elapsed() < Duration::from_secs(2));
    told.send(true).expect("somebody waits");
    let (told, asks) = answer.join().expect("an answer");
    assert!(told);
    assert!(wait(soon(10_000), &asked, || false).is_err());
    // Nobody looks any more: the leaving is told by who noticed it.
    drop(asked);
    assert!(!asks.left(Instant::now()));
}

#[test]
fn a_program_that_was_closed_is_told_once_and_only_when_it_is_gone() {
    let round = |closed: &mut Closed, ending: &[(u32, &str)]| {
        closed.round(
            ending
                .iter()
                .map(|(pid, name)| (*pid, name.to_string()))
                .collect(),
        )
    };
    let mut closed = Closed::default();
    assert!(round(&mut closed, &[(7, "obs"), (8, "x11vnc")]).is_empty());
    // One of them belongs to the system and does not end.
    assert_eq!(round(&mut closed, &[(8, "x11vnc")]), ["obs"]);
    // Started again and again: nothing new for staff.
    for pid in 10..20 {
        assert!(round(&mut closed, &[(8, "x11vnc"), (pid, "obs")]).is_empty());
    }
    assert_eq!(round(&mut closed, &[(30, "obs-studio")]), ["x11vnc"]);
    // The same program under another name.
    assert!(round(&mut closed, &[]).is_empty());
}

#[test]
fn only_the_session_of_another_person_is_another_account() {
    let folder = std::env::temp_dir().join(format!("ams-sessions-{}", std::process::id()));
    std::fs::create_dir_all(&folder).expect("a folder");
    let session = |name: &str, text: &str| std::fs::write(folder.join(name), text).expect(name);
    session("1", "UID=1000\nCLASS=user\nSTATE=active\n");
    session("2", "UID=120\nCLASS=greeter\nSTATE=online\n");
    session("3", "UID=1001\nCLASS=user\nSTATE=closing\n");
    assert!(!other_account_signed_in(&folder, 1000));
    session("4", "UID=1001\nCLASS=user\nSTATE=online\n");
    assert!(other_account_signed_in(&folder, 1000));
    std::fs::remove_dir_all(&folder).expect("clean up");
    assert!(!other_account_signed_in(&folder, 1000));
}

/// What the test window of a helper process looks like, as words in its environment.
const WINDOW: &str = "AMS_TEST_WINDOW";

/// Not a test: the other programs in the tests below. Without the setting it does
/// nothing.
#[test]
#[ignore = "shows a window for the tests below"]
fn show_a_window() {
    let Ok(words) = std::env::var(WINDOW) else {
        return;
    };
    let _shown = open_window(&words);
    // Until the test is over.
    let _ = std::io::stdin().read(&mut [0]);
}

/// It stays as long as the connection.
fn open_window(words: &str) -> x11rb::rust_connection::RustConnection {
    let has = |word: &str| words.split(' ').any(|it| it == word);
    let (connection, screen) = x11rb::connect(None).expect("X11");
    let root = &connection.setup().roots[screen];
    let atom = |name: &str| {
        let atom = connection.intern_atom(false, name.as_bytes()).expect(name);
        atom.reply().expect(name).atom
    };
    let window = connection.generate_id().expect("an id");
    let (x, y, width, height) = match has("exam") {
        true => (0, 0, root.width_in_pixels, root.height_in_pixels),
        false => (100, 100, 400, 300),
    };
    let settings = CreateWindowAux::new()
        .background_pixel(root.white_pixel)
        .override_redirect(u32::from(has("loose")));
    connection
        .create_window(
            root.root_depth,
            window,
            root.root,
            x,
            y,
            width,
            height,
            0,
            WindowClass::INPUT_OUTPUT,
            root.root_visual,
            &settings,
        )
        .expect("a window");
    let set = |name: &str, values: &[&str]| {
        let values: Vec<u32> = values.iter().map(|value| atom(value)).collect();
        connection
            .change_property32(
                PropMode::REPLACE,
                window,
                atom(name),
                AtomEnum::ATOM,
                &values,
            )
            .expect(name);
    };
    connection
        .change_property32(
            PropMode::REPLACE,
            window,
            atom("_NET_WM_PID"),
            AtomEnum::CARDINAL,
            &[std::process::id()],
        )
        .expect("the process");
    let mut state = Vec::new();
    if has("exam") {
        state.push("_NET_WM_STATE_FULLSCREEN");
    }
    if has("exam") || has("above") {
        state.push("_NET_WM_STATE_ABOVE");
    }
    if has("tool") {
        set("_NET_WM_WINDOW_TYPE", &["_NET_WM_WINDOW_TYPE_UTILITY"]);
        state.push("_NET_WM_STATE_SKIP_TASKBAR");
    }
    set("_NET_WM_STATE", &state);
    if has("click-through") {
        connection
            .shape_rectangles(
                SO::SET,
                SK::INPUT,
                ClipOrdering::UNSORTED,
                window,
                0,
                0,
                &[],
            )
            .expect("no clicks");
    }
    connection.map_window(window).expect("shown");
    connection.sync().expect("an answer");
    for (word, message, data) in [
        ("minimised", "WM_CHANGE_STATE", [3, 0, 0, 0, 0]),
        ("active", "_NET_ACTIVE_WINDOW", [2, 0, 0, 0, 0]),
    ] {
        if has(word) {
            std::thread::sleep(Duration::from_millis(500));
            let event = ClientMessageEvent::new(32, window, atom(message), data);
            let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
            connection
                .send_event(false, root.root, mask, event)
                .expect(word);
        }
    }
    connection.sync().expect("an answer");
    connection
}

/// Shown one above the other. `loose`: not under the control of the desktop.
fn many_windows(count: usize, loose: bool) -> x11rb::rust_connection::RustConnection {
    let (connection, screen) = x11rb::connect(None).expect("X11");
    let root = connection.setup().roots[screen].root;
    for _ in 0..count {
        let window = connection.generate_id().expect("an id");
        let settings = CreateWindowAux::new().override_redirect(u32::from(loose));
        let kind = WindowClass::INPUT_OUTPUT;
        connection
            .create_window(0, window, root, 0, 0, 30, 20, 0, kind, 0, &settings)
            .expect("a window");
        connection.map_window(window).expect("shown");
    }
    connection.sync().expect("an answer");
    connection
}

/// Programs with a window each, under any name. They end with the test.
struct Programs {
    folder: std::path::PathBuf,
    running: Vec<Child>,
}

impl Programs {
    fn new() -> Self {
        let folder = std::env::temp_dir().join(format!("ams-windows-{}", std::process::id()));
        std::fs::create_dir_all(&folder).expect("a folder");
        Self {
            folder,
            running: Vec::new(),
        }
    }

    /// Not as a child of this process, whose children are taken for the exam's.
    fn start_apart(&mut self, name: &str, window: &str) {
        self.start_with(
            &["sh", "-c", "exec 3<&0; \"$0\" \"$@\" <&3 &"],
            name,
            window,
        );
    }

    fn start(&mut self, name: &str, window: &str) -> u32 {
        self.start_with(&[], name, window)
    }

    fn start_with(&mut self, before: &[&str], name: &str, window: &str) -> u32 {
        let file = self.folder.join(name);
        std::fs::copy(std::env::current_exe().expect("this file"), &file).expect("a copy");
        let test = "linux::overlay_scan::tests::show_a_window";
        let file = file.to_string_lossy();
        let mut words = before.iter().copied().chain([&*file]);
        let child = Command::new(words.next().expect("a program"))
            .args(words)
            .args(["--ignored", "--exact", test])
            .env(WINDOW, window)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .expect("started");
        let pid = child.id();
        self.running.push(child);
        std::thread::sleep(Duration::from_millis(1_200));
        pid
    }

    fn end(&mut self, pid: u32) {
        for child in self.running.iter_mut().filter(|child| child.id() == pid) {
            let _ = child.kill();
            let _ = child.wait();
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

impl Drop for Programs {
    fn drop(&mut self) {
        for child in &mut self.running {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

fn look_as(exam: u32, desktop: &Desktop) -> Look {
    let programs = running().expect("programs");
    judge(
        exam,
        &programs,
        Windows::All(desktop.windows().expect("windows")),
    )
}

/// Needs a desktop of its own with a window manager, for example Xvfb with openbox.
#[test]
#[ignore = "needs an X11 desktop with a window manager and no other windows"]
fn real_windows_are_seen_where_they_are() {
    let mut programs = Programs::new();
    let desktop = Desktop::open().expect("a desktop");
    let behind = programs.start("chrome", "");
    let minimised = programs.start("codium", "minimised");
    let exam = programs.start("exam", "exam");
    let look = look_as(exam, &desktop);
    let place = |look: &Look, key: &str| {
        let found = ask_to_close(look.found.clone());
        found
            .into_iter()
            .find(|it| it.key == key)
            .map(|it| it.place)
    };
    assert_eq!(place(&look, "chrome").as_deref(), Some("behind"));
    assert_eq!(place(&look, "vscodium").as_deref(), Some("minimised"));
    let failed: Vec<_> = look.failed.iter().map(|(check, _)| *check).collect();
    assert_eq!(failed, [Check::CaptureMark]);

    // Each kind of window that can lie over a full-screen exam.
    for (window, click_through) in [
        ("above tool active", false),
        ("above click-through active", true),
        ("loose", false),
        ("loose click-through", true),
    ] {
        let over = programs.start("helper-thing", window);
        let look = look_as(exam, &desktop);
        let found: Vec<_> = look
            .found
            .iter()
            .filter(|found| matches!(found.place, Place::OnTop | Place::Front))
            .collect();
        assert_eq!(found.len(), 1, "{window}: {look:?}");
        assert_eq!(found[0].over_exam, Answer::Yes, "{window}");
        let answer = if click_through {
            Answer::Yes
        } else {
            Answer::No
        };
        assert_eq!(found[0].click_through, answer, "{window}");
        assert!((5..=60).contains(&found[0].covers.expect(window)));
        programs.end(over);
        let gone = look_as(exam, &desktop);
        assert!(gone.found.iter().all(|it| it.over_exam != Answer::Yes));
    }

    // A tool for hidden help in the background, then with a window.
    let tool = programs.start("pluely", "loose tool click-through");
    let look = look_as(exam, &desktop);
    assert!(look.found.iter().any(|it| it.place == Place::OnTop));
    programs.end(tool);
    programs.end(behind);
    programs.end(minimised);

    let (screens, shown) = desktop.screens().expect("screens");
    assert_eq!((screens, shown.len()), (1, 1));
}

#[test]
#[ignore = "stops the X server whose process is in XSERVER for a while"]
fn a_desktop_that_hangs_is_a_failed_look_and_the_next_one_works() {
    let server: i32 = std::env::var("XSERVER")
        .expect("it")
        .parse()
        .expect("a number");
    let mut eyes = Eyes::default();
    let programs_failed = |look: Look| {
        let failed = look.failed.into_iter();
        failed
            .filter(|(check, _)| *check == Check::Programs)
            .map(|(_, reason)| reason)
            .collect::<Vec<_>>()
    };
    std::env::set_var("XDG_SESSION_TYPE", "x11");
    assert!(programs_failed(eyes.look()).is_empty());
    // SAFETY: a signal to the server of this test.
    assert_eq!(unsafe { libc::kill(server, libc::SIGSTOP) }, 0);
    let (send, answer) = channel();
    std::thread::spawn(move || {
        let began = Instant::now();
        let look = eyes.look();
        let _ = send.send((look, began.elapsed(), eyes));
    });
    let answer = answer.recv_timeout(Duration::from_secs(12));
    // SAFETY: as above.
    assert_eq!(unsafe { libc::kill(server, libc::SIGCONT) }, 0);
    let (look, took, mut eyes) = answer.expect("still waiting");
    println!("a failed look took {took:?}");
    assert_eq!(programs_failed(look), [Reason::StoppedAnswering]);
    std::thread::sleep(Duration::from_secs(1));
    assert!(programs_failed(eyes.look()).is_empty());
}

#[test]
#[ignore = "needs an X11 desktop with a window manager and no other windows"]
fn the_topmost_window_is_seen_however_many_there_are() {
    let mut programs = Programs::new();
    let exam = programs.start("exam", "exam");
    // Many small ones, then one that covers a part of the exam.
    let _many = many_windows(700, true);
    programs.start("helper-thing", "loose");
    let look = look_as(exam, &Desktop::open().expect("a desktop"));
    let covers = look.found.iter().filter_map(|found| found.covers).max();
    assert_eq!(covers, Some(8), "{} found", look.found.len());
}

/// The compositor's own window lies over everything and belongs to nobody.
#[test]
#[ignore = "needs an X11 desktop with a window manager and no other windows"]
fn the_window_a_desktop_draws_through_is_nothing() {
    use x11rb::protocol::composite::ConnectionExt as _;
    let mut programs = Programs::new();
    let exam = programs.start("exam", "exam active");
    let (connection, screen) = x11rb::connect(None).expect("X11");
    let root = connection.setup().roots[screen].root;
    connection.composite_query_version(0, 4).expect("composite");
    let overlay = connection.composite_get_overlay_window(root);
    let overlay = overlay.expect("composite").reply().expect("composite");
    let look = look_as(exam, &Desktop::open().expect("a desktop"));
    assert!(look.found.is_empty(), "{overlay:?} {:?}", look.found);
}

/// The two threads of a real exam, without the desktop settings.
#[test]
#[ignore = "ends programs by name; needs a desktop of its own"]
fn an_exam_looks_at_the_desktop_and_tells_what_it_closed() {
    use super::super::{spawn_kill_shield, SHIELD_ACTIVE, SHIELD_GENERATION};
    static LOOKS: AtomicUsize = AtomicUsize::new(0);
    static CLOSED: std::sync::Mutex<Vec<Sighting>> = std::sync::Mutex::new(Vec::new());
    set_look_callback(|look, _| {
        assert!(look
            .failed
            .contains(&(Check::CaptureMark, Reason::NotSupported)));
        assert!(!look
            .failed
            .iter()
            .any(|(check, _)| *check == Check::Programs));
        LOOKS.fetch_add(1, Ordering::SeqCst);
        false
    });
    set_closed_program_callback(|program| CLOSED.lock().expect("the list").push(program));
    SHIELD_ACTIVE.store(true, Ordering::SeqCst);
    let generation = SHIELD_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let mut programs = Programs::new();
    spawn_overlay_watch(generation);
    spawn_kill_shield(generation);
    for _ in 0..2 {
        programs.start("x11vnc", "");
        std::thread::sleep(Duration::from_secs(3));
        for child in &mut programs.running {
            let _ = child.try_wait();
        }
    }
    std::thread::sleep(Duration::from_secs(3));
    let closed = CLOSED.lock().expect("the list").clone();
    assert_eq!(closed.len(), 1, "{closed:?}");
    assert!((2..=4).contains(&LOOKS.load(Ordering::SeqCst)));
    // The exam is over: nobody looks any more.
    SHIELD_ACTIVE.store(false, Ordering::SeqCst);
    std::thread::sleep(Duration::from_secs(1));
    let looks = LOOKS.load(Ordering::SeqCst);
    std::thread::sleep(Duration::from_secs(6));
    assert_eq!(LOOKS.load(Ordering::SeqCst), looks);
}

/// The page hears about it in time, and staff read one entry and not two.
#[test]
#[ignore = "needs an X11 desktop with a window manager, xdotool and no other windows"]
fn leaving_the_exam_for_a_program_is_told_once_and_soon() {
    use super::super::{
        set_lockdown_event_callback, spawn_focus_watchdog, SHIELD_ACTIVE, SHIELD_GENERATION,
    };
    use crate::program_watch::{event::Now, Watch};
    use std::sync::{atomic::AtomicBool, Mutex};
    static SILENT: AtomicBool = AtomicBool::new(false);
    static TOLD: Mutex<Vec<(Instant, String)>> = Mutex::new(Vec::new());
    static WATCH: OnceLock<Mutex<Watch>> = OnceLock::new();
    let tell = |what: &str| {
        TOLD.lock()
            .expect("told")
            .push((Instant::now(), what.into()))
    };
    set_lockdown_event_callback(move |kind, _| tell(kind));
    let start = Instant::now();
    set_look_callback(move |look, _| {
        if SILENT.load(Ordering::SeqCst) {
            return false;
        }
        let now = Now {
            unix_ms: 1_798_000_000_000,
            from_server: false,
            steady_ms: start.elapsed().as_millis() as u64,
        };
        let mut watch = WATCH.get_or_init(Mutex::default).lock().expect("the watch");
        for event in watch.look(look, now) {
            if event.kind == "unknown_window_over_exam" {
                let first = event.evidence["state"] == "start";
                let weight = if first { "warning" } else { "info" };
                assert_eq!(event.evidence["severity"], weight);
            }
            if event.kind == "program_in_front" {
                tell("start of program_in_front");
            }
        }
        let left_for = watch.left_for();
        left_for.into_iter().for_each(tell);
        left_for.is_some()
    });
    SHIELD_ACTIVE.store(true, Ordering::SeqCst);
    let generation = SHIELD_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let _exam = open_window("exam active");
    std::thread::sleep(Duration::from_secs(1));
    spawn_focus_watchdog(generation, spawn_overlay_watch(generation));
    std::thread::sleep(Duration::from_secs(3));
    assert!(TOLD.lock().expect("told").is_empty());

    let hear = |what: &str| {
        let told = std::mem::take(&mut *TOLD.lock().expect("told"));
        println!("{what}: {told:?}");
        told.into_iter()
            .map(|(_, kind)| kind)
            .collect::<Vec<String>>()
    };
    for (name, kind) in [
        ("chrome", "program_in_front"),
        ("helper-thing", "unknown_window_over_exam"),
    ] {
        let mut programs = Programs::new();
        // It takes the keyboard after this.
        let left = Instant::now();
        programs.start_apart(name, "above active");
        let heard = TOLD.lock().expect("told").first().map(|(at, _)| *at);
        let heard = heard.expect("a word").saturating_duration_since(left);
        println!("{name}: heard after {heard:?}");
        assert!(heard < Duration::from_millis(1_500));
        std::thread::sleep(Duration::from_millis(3_600));
        let told = hear(name);
        assert_eq!(told.first().map(String::as_str), Some(kind));
        assert!(!told.contains(&"focus_loss".to_string()), "{told:?}");
        // Back in the exam, and to the same program again.
        for _ in 0..2 {
            give_keyboard_to(true);
            std::thread::sleep(Duration::from_millis(1_300));
            assert!(hear("back").is_empty());
            give_keyboard_to(false);
            std::thread::sleep(Duration::from_millis(1_300));
            assert_eq!(hear("again"), [kind]);
        }
        give_keyboard_to(true);
        std::thread::sleep(Duration::from_millis(1_300));
        drop(programs);
        std::thread::sleep(Duration::from_secs(1));
        assert!(hear("closed").is_empty());
    }
    // Nothing that staff would hear about: then the leaving itself is told.
    SILENT.store(true, Ordering::SeqCst);
    let mut programs = Programs::new();
    programs.start_apart("helper-thing", "above active");
    std::thread::sleep(Duration::from_secs(1));
    assert_eq!(hear("nothing to tell"), ["focus_loss"]);
    SHIELD_ACTIVE.store(false, Ordering::SeqCst);
}

/// As a click on it would do: to the window of this process, or to the other one.
fn give_keyboard_to(own: bool) {
    let (connection, screen) = x11rb::connect(None).expect("X11");
    let root = connection.setup().roots[screen].root;
    let numbers = |window, name: &str| -> Vec<u32> {
        let atom = connection.intern_atom(false, name.as_bytes()).expect(name);
        let atom = atom.reply().expect(name).atom;
        let property = connection.get_property(false, window, atom, AtomEnum::ANY, 0, 99);
        let property = property.expect(name).reply().expect(name);
        property
            .value32()
            .map(Iterator::collect)
            .unwrap_or_default()
    };
    let of_this = |window: &u32| numbers(*window, "_NET_WM_PID") == [std::process::id()];
    let windows = numbers(root, "_NET_CLIENT_LIST");
    let window = windows.into_iter().find(|window| of_this(window) == own);
    let active = connection.intern_atom(false, b"_NET_ACTIVE_WINDOW");
    let active = active.expect("an atom").reply().expect("an atom").atom;
    let window = window.expect("a window");
    let event = ClientMessageEvent::new(32, window, active, [2, 0, 0, 0, 0]);
    let mask = EventMask::SUBSTRUCTURE_REDIRECT | EventMask::SUBSTRUCTURE_NOTIFY;
    connection
        .send_event(false, root, mask, event)
        .expect("a message");
    connection.sync().expect("an answer");
}

/// Prints what one look costs here.
#[test]
#[ignore = "measures; run it with --nocapture"]
fn the_cost_of_a_look() {
    let spent = || {
        // SAFETY: plain data that the call fills in.
        let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) }, 0);
        let micros = |time: libc::timeval| time.tv_sec * 1_000_000 + time.tv_usec;
        micros(usage.ru_utime) + micros(usage.ru_stime)
    };
    let cost = |name: &str, work: &mut dyn FnMut() -> usize| {
        let (began, before, mut count) = (Instant::now(), spent(), 0);
        for _ in 0..50 {
            count = work();
        }
        let (took, cpu) = (began.elapsed() / 50, (spent() - before) / 50);
        println!("{name}: {count} found, {took:?} each, {cpu} us of processor time");
    };
    cost("programs", &mut || running().expect("programs").len());
    if let Ok(desktop) = Desktop::open() {
        // As many as on a full desktop.
        let _many = many_windows(60, false);
        std::thread::sleep(Duration::from_secs(3));
        cost("windows", &mut || desktop.windows().expect("windows").len());
        cost("screens", &mut || {
            desktop.screens().expect("screens").1.len()
        });
    }
}
