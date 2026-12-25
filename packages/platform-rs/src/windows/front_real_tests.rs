//! The exam comes back from a window of a real second process that has the keyboard.
//!
//! Wine never refuses a program that asks to come to the front, as Windows does. So the
//! plain question does nothing here, and the exam has to come back by the other ways. Wine
//! also leaves the keyboard with a window that was minimised. A real click on a real
//! Windows is in `scripts/system-tests/windows`.

use super::front_watch::{ask_as_other, FrontWatch, Left};
use super::window_real_tests::{is_wine, pump, Copied, Exam, Other, HANGS_AFTER_MS};
use super::{is_on_top, window_list, WindowWatch};
use crate::front::{Step, LOOK_MS};
use crate::leaving::{steady_ms, Change, Feed, Looked, Record};
use crate::program_watch::event::Now;
use std::sync::Arc;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::WindowsAndMessaging::*;

const REFUSED: fn(isize) = |_| {};

fn in_front() -> isize {
    unsafe { GetForegroundWindow() }.0 as isize
}

fn above(one: isize, other: isize) -> bool {
    let all = window_list::all_windows().unwrap();
    let place = |id: isize| all.iter().position(|window| window.0 as isize == id);
    place(one) < place(other)
}

/// Lets the threads of the windows work until it is so.
fn soon(mut is_so: impl FnMut() -> bool) -> bool {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(3) {
        pump();
        if is_so() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    false
}

/// Shows the other window and gives it the keyboard. Windows may refuse that too, and
/// then there is nothing to come back from.
fn goes_in_front(other: &Other) -> bool {
    let window = HWND(other.window as *mut _);
    let _ = unsafe { ShowWindowAsync(window, SW_RESTORE) };
    let there = soon(|| {
        let _ = unsafe { SetForegroundWindow(window) };
        in_front() == other.window && !unsafe { IsIconic(window) }.as_bool()
    });
    assert!(there || !is_wine(), "the other window comes to the front");
    if !there {
        println!("Windows did not let the other window come to the front");
    }
    there
}

/// Looks as the thread does, until the exam has the keyboard.
fn back_after(watch: &mut FrontWatch, exam: isize, from: Instant) -> (Duration, Vec<Step>) {
    let (start, mut steps) = (Instant::now(), Vec::new());
    while in_front() != exam && start.elapsed() < Duration::from_secs(3) {
        steps.push(watch.look(from.elapsed().as_millis() as u64));
        let look = Instant::now();
        while look.elapsed() < Duration::from_millis(LOOK_MS) && in_front() != exam {
            pump();
            std::thread::sleep(Duration::from_millis(1));
        }
    }
    let took = start.elapsed();
    watch.look(from.elapsed().as_millis() as u64);
    (took, steps)
}

type Changes = &'static Feed<Change>;

fn front_watch(exam: isize) -> (FrontWatch, Changes, Arc<Feed<Left>>) {
    let changes: Changes = Box::leak(Box::default());
    let to_look_up = Arc::<Feed<Left>>::default();
    let watch = FrontWatch::new(exam, changes, to_look_up.clone());
    (watch, changes, to_look_up)
}

fn now() -> Now {
    let steady_ms = steady_ms(Instant::now());
    Now {
        unix_ms: steady_ms,
        from_server: false,
        steady_ms,
    }
}

/// What staff read once the exam is back, with one look at the windows.
fn told(exam: isize, changes: Changes, left: &Left) -> Vec<(String, String, String)> {
    let mut record = Record::default();
    let looked = Looked {
        began: now().steady_ms,
        look: WindowWatch::new(exam).look(0, Some(left)).programs,
        about: Some(left.at),
    };
    let (mut events, _) = record.look(changes, looked, now());
    std::thread::sleep(Duration::from_millis(150));
    events.extend(record.catch_up(changes, now()));
    let of_leaving = events
        .iter()
        .filter(|event| event.evidence["place"] == "front" || event.kind.starts_with("focus"));
    of_leaving
        .map(|event| {
            let field = |name: &str| event.evidence[name].as_str().unwrap_or_default().into();
            (event.kind.into(), field("state"), field("severity"))
        })
        .collect()
}

#[test]
fn the_exam_comes_back_also_when_windows_refuses_the_question() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let copied = Copied::named("chrome.exe");
    for style in [WS_EX_APPWINDOW, WS_EX_APPWINDOW | WS_EX_TOPMOST] {
        let other = Other::of(&copied.0, style, 0);
        let (mut watch, changes, to_look_up) = front_watch(raw);
        watch.ask = REFUSED;
        let from = Instant::now();
        for time in 0..5 {
            if !goes_in_front(&other) {
                return;
            }
            let (took, steps) = back_after(&mut watch, raw, from);
            println!("{style:?} time {time}: back after {took:?}, {steps:?}");
            assert_eq!(in_front(), raw, "{steps:?}");
            assert!(took < Duration::from_millis(500), "{took:?}, {steps:?}");
            assert!(steps.contains(&Step::PutAway(other.window)), "{steps:?}");
            let window = HWND(other.window as *mut _);
            assert!(unsafe { IsIconic(window) }.as_bool(), "{steps:?}");
            assert!(is_on_top(raw));

            // It is over, and staff still read what it was: one entry.
            let left = to_look_up.take();
            // On a real desktop a window behind the first one may come next.
            assert!(left.len() == 1 || (!is_wine() && !left.is_empty()));
            assert_eq!(left[0].window, other.window);
            let entry = ["program_in_front", "single", "warning"].map(String::from);
            assert_eq!(told(raw, changes, &left[0]), [entry.into()]);
        }
    }
}

/// What cannot be minimised: the program is asked for its place, and keeps its window.
#[test]
fn the_exam_takes_the_place_of_a_window_that_stays() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let other = Other::with(WS_EX_APPWINDOW | WS_EX_TOPMOST, 0);
    if !goes_in_front(&other) {
        return;
    }
    let window = HWND(other.window as *mut _);
    ask_as_other(raw, window);
    let there = soon(|| in_front() == raw);
    // No document promises this. Where it fails the other ways remain.
    println!("asking as the other program was enough: {there}");
    assert!(there || !is_wine());
    assert!(!unsafe { IsIconic(window) }.as_bool());
}

/// A program that does not answer: nothing here may wait for it.
#[test]
fn a_program_that_hangs_holds_nobody_up() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let other = Other::hanging(WS_EX_APPWINDOW);
    let (mut watch, ..) = front_watch(raw);
    watch.ask = REFUSED;
    if !goes_in_front(&other) {
        return;
    }
    std::thread::sleep(Duration::from_millis(HANGS_AFTER_MS));
    for look in 0..100 {
        let start = Instant::now();
        watch.look(look * LOOK_MS);
        pump();
        let took = start.elapsed();
        assert!(took < Duration::from_millis(500), "look {look}: {took:?}");
    }
}

#[test]
fn where_the_question_is_enough_the_other_window_stays_as_it_was() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let other = Other::with(WS_EX_APPWINDOW | WS_EX_TOPMOST, 0);
    let (mut watch, ..) = front_watch(raw);
    if !goes_in_front(&other) {
        return;
    }
    let (took, steps) = back_after(&mut watch, raw, Instant::now());
    assert_eq!(in_front(), raw, "{steps:?}");
    println!("back after {took:?}, {steps:?}");
    // It stays above all others, and the exam lies over it all the same.
    assert!(soon(|| above(raw, other.window)));
    if is_wine() {
        assert_eq!(steps, [Step::Ask]);
        assert!(!unsafe { IsIconic(HWND(other.window as *mut _)) }.as_bool());
    }
}

/// The name of a screen reader that is always signed, and no signature.
#[test]
fn a_borrowed_name_keeps_the_keyboard_only_until_its_signature_is_read() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let copied = Copied::named("nvda.exe");
    let other = Other::of(&copied.0, WS_EX_APPWINDOW, 0);
    let (mut watch, changes, to_look_up) = front_watch(raw);
    watch.ask = REFUSED;
    if !goes_in_front(&other) {
        return;
    }
    // In doubt it is one.
    assert_eq!(watch.look(0), Step::Wait);
    assert!(changes.take().is_empty());
    let start = Instant::now();
    let mut step = Step::Wait;
    while step == Step::Wait && start.elapsed() < Duration::from_secs(5) {
        pump();
        std::thread::sleep(Duration::from_millis(LOOK_MS));
        step = watch.look(start.elapsed().as_millis() as u64);
    }
    assert_eq!(step, Step::Ask, "it is answered");
    // And told, though it was there before.
    assert!(matches!(changes.take().front(), Some(Change::Left { .. })));
    assert_eq!(to_look_up.take().len(), 1);
    let (took, steps) = back_after(&mut watch, raw, start);
    println!("back after {took:?}, {steps:?}");
    assert!(soon(
        || unsafe { IsIconic(HWND(other.window as *mut _)) }.as_bool()
    ));
}

/// The name of a screen reader whose signature nobody knows: in doubt it is one.
#[test]
fn a_program_that_may_help_a_person_is_not_touched() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let copied = Copied::named("jaws.exe");
    let helper = Other::of(&copied.0, WS_EX_APPWINDOW, 0);
    let (mut watch, changes, _) = front_watch(exam.0 .0 as isize);
    if !goes_in_front(&helper) {
        return;
    }
    for look in 0..20 {
        assert_eq!(watch.look(look * LOOK_MS), Step::Wait);
        pump();
    }
    assert_eq!(in_front(), helper.window);
    // The slower watch sees it for itself, as it always did.
    assert!(changes.take().is_empty());
}
