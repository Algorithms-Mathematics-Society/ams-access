//! The exam comes back from a window of a real second process that has the keyboard.
//!
//! Wine never refuses a program that asks to come to the front, as Windows does. So the
//! plain question does nothing here, and the exam has to come back by the other ways. Wine
//! also leaves the keyboard with a window that was minimised. A real click on a real
//! Windows is in `scripts/system-tests/windows`.

use super::front_watch::{ask_as_other, FrontWatch};
use super::window_real_tests::{is_wine, pump, Copied, Exam, Other, HANGS_AFTER_MS};
use super::{is_on_top, window_list, WindowWatch};
use crate::front::{Step, LOOK_MS};
use crate::leavings::{Leavings, Left};
use crate::program_watch::{event::Now, Watch};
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

/// What staff read instead of a bare leaving, from one look at the windows now.
fn told(exam: isize, left: Option<&Left>) -> Option<&'static str> {
    let seen = WindowWatch::new(exam).look(0, true, left);
    let now = Now {
        unix_ms: 0,
        from_server: false,
        steady_ms: 0,
    };
    let mut watch = Watch::new();
    watch.look(seen.programs, now);
    watch.left_for()
}

#[test]
fn the_exam_comes_back_also_when_windows_refuses_the_question() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let raw = exam.0 .0 as isize;
    let copied = Copied::named("chrome.exe");
    for style in [WS_EX_APPWINDOW, WS_EX_APPWINDOW | WS_EX_TOPMOST] {
        let other = Other::of(&copied.0, style, 0);
        let leavings = Leavings::default();
        let mut watch = FrontWatch::new(raw, leavings.clone());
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

            // It is over, and the record still has it as it was.
            let mut changes: Vec<_> = std::iter::from_fn(|| leavings.take()).collect();
            let back = changes.pop().expect("the return is kept");
            assert_eq!(back.left, None);
            // On a real desktop a window behind the first one may come next.
            assert!(changes.len() == 1 || !is_wine(), "once");
            let left = changes.swap_remove(0);
            assert!(left.at <= back.at);
            let left = left.left.expect("every leaving is kept");
            assert_eq!(left.observed.4.as_deref(), Some("chrome.exe"));
            assert!(!left.observed.0 && left.window == other.window);
            assert_eq!(told(raw, Some(&left)), Some("program_in_front"));
            assert_eq!(told(raw, None), None);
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
    let mut watch = FrontWatch::new(raw, Leavings::default());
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
    let mut watch = FrontWatch::new(raw, Leavings::default());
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

/// The name of a screen reader whose signature nobody knows: in doubt it is one.
#[test]
fn a_program_that_may_help_a_person_is_not_touched() {
    let exam = Exam::open(WS_EX_TOPMOST);
    let copied = Copied::named("jaws.exe");
    let helper = Other::of(&copied.0, WS_EX_APPWINDOW, 0);
    let leavings = Leavings::default();
    let mut watch = FrontWatch::new(exam.0 .0 as isize, leavings.clone());
    if !goes_in_front(&helper) {
        return;
    }
    for look in 0..20 {
        assert_eq!(watch.look(look * LOOK_MS), Step::Wait);
        pump();
    }
    assert_eq!(in_front(), helper.window);
    // The slower watch sees it for itself, as it always did.
    assert_eq!(leavings.take(), None);
}
