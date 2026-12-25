//! The rules that ship, fed as each of the three systems does it. Only the systems
//! themselves are played here: who has the keyboard, and how long a look takes.

use super::*;
use crate::focus_watch::FocusWatch;
use crate::kiosk::TickInput;
use crate::program_watch::{list, Reason};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq)]
enum System {
    Mac,
    Windows,
    /// X11: somebody asks twice a second.
    Linux,
    /// Only the looks see anything.
    Wayland,
}
use System::{Linux, Mac, Wayland, Windows};

/// Away from the exam from one moment to another, for this.
#[derive(Clone)]
struct Away {
    from: u64,
    to: u64,
    /// As Windows calls it; None for what may help a person.
    file: Option<&'static str>,
    window: Option<Sighting>,
}

/// What staff read as one: the entries with the same episode.
#[derive(Debug)]
struct Entry {
    kind: String,
    severity: String,
    detail: String,
    at: String,
    states: Vec<String>,
    seconds: Option<u64>,
    times: u64,
    ended_by: Option<String>,
}

struct Exam {
    system: System,
    ms: u64,
    look_takes: u64,
    away: Vec<Away>,
    changes: Feed<Change>,
    record: Record,
    windows: FocusWatch,
    looking: VecDeque<(u64, Looked)>,
    to_look_up: VecDeque<(u64, Away)>,
    next_look: u64,
    had_it: u64,
    was_away: bool,
    events: Vec<Event>,
    words: Vec<Word>,
}

const STEP: u64 = 5;

impl Exam {
    fn new(system: System, away: Vec<Away>) -> Self {
        Self {
            system,
            ms: 0,
            look_takes: 60,
            away,
            changes: Feed::new(),
            record: Record::default(),
            windows: FocusWatch::new(0),
            looking: VecDeque::new(),
            to_look_up: VecDeque::new(),
            next_look: 1_000,
            had_it: 0,
            was_away: false,
            events: Vec::new(),
            words: Vec::new(),
        }
    }

    fn now(&self) -> Now {
        Now {
            unix_ms: 1_798_000_000_000 + self.ms,
            from_server: false,
            steady_ms: self.ms,
        }
    }

    fn in_front(&self) -> Option<&Away> {
        let now = self.ms;
        self.away.iter().find(|it| (it.from..it.to).contains(&now))
    }

    fn left(&mut self, name: Option<&str>) {
        self.changes.push(Change::Left {
            since: match self.system {
                Mac => self.ms,
                _ => self.had_it,
            },
            at: self.ms,
            why: Why::Program,
            name: name.map(Into::into),
        });
    }

    /// Begins a look now. What it saw is known when it is done.
    fn look(&mut self, seen: Option<Away>, about: Option<u64>) {
        let mut look = Look::default();
        look.found.extend(seen.and_then(|it| it.window));
        let done = self.looking.back().map_or(self.ms, |(done, _)| *done);
        let looked = Looked {
            look,
            began: self.ms,
            about,
        };
        let done = done.max(self.ms) + self.look_takes;
        self.looking.push_back((done, looked));
    }

    fn step(&mut self) {
        self.ms += STEP;
        let front = self.in_front().cloned();
        match self.system {
            Mac => {
                if front.is_some() != self.was_away {
                    self.was_away = front.is_some();
                    match self.was_away {
                        true => {
                            self.left(None);
                            self.next_look = self.ms;
                        }
                        false => self.changes.push(Change::Back { at: self.ms }),
                    }
                }
            }
            Windows => {
                if self.ms.is_multiple_of(50) {
                    let was_away = std::mem::replace(&mut self.was_away, front.is_some());
                    match &front {
                        Some(away) if !was_away => {
                            self.left(away.file);
                            self.to_look_up.push_back((self.ms, away.clone()));
                        }
                        None if was_away => self.changes.push(Change::Back { at: self.ms }),
                        _ => {}
                    }
                }
            }
            Linux => {
                if self.ms.is_multiple_of(500) {
                    match (&front, self.was_away) {
                        (Some(_), false) => {
                            self.left(None);
                            self.next_look = self.ms;
                        }
                        (None, _) => self.changes.push(Change::Back { at: self.ms }),
                        _ => {}
                    }
                    self.was_away = front.is_some();
                }
            }
            Wayland => {}
        }
        if front.is_none() {
            self.had_it = self.ms;
        }
        while self
            .looking
            .front()
            .is_some_and(|(done, _)| *done <= self.ms)
        {
            let (_, looked) = self.looking.pop_front().expect("a look");
            let (events, wants) = self.record.look(&self.changes, looked, self.now());
            self.events.extend(events);
            self.windows.looked(self.ms, wants);
            let pause = match self.system {
                Mac => 2_000,
                _ => 5_000,
            };
            let wants = wants.map_or(pause, |wait| wait.as_millis() as u64);
            self.next_look = self.ms + wants.min(pause);
        }
        self.events
            .extend(self.record.catch_up(&self.changes, self.now()));
        self.words.extend(self.record.words());
        // One thread looks, so while it does it does nothing else.
        if !self.looking.is_empty() {
            return;
        }
        if self.system == Windows {
            for (at, away) in FocusWatch::to_look_up(std::mem::take(&mut self.to_look_up)) {
                self.look(Some(away), Some(at));
            }
            let due = self.windows.due(self.ms);
            if due.focus {
                let input = TickInput {
                    now_ms: self.ms,
                    exam_is_foreground: front.is_none(),
                    exam_has_keyboard: front.is_none(),
                    foreground_is_null: false,
                    foreground_hwnd: 7,
                    foreground_is_secure_system: false,
                    foreground_process: front.as_ref().and_then(|it| it.file.map(Into::into)),
                    is_fullscreen: true,
                    is_always_on_top: true,
                };
                self.windows.focus(input, &self.changes);
            }
            if due.windows {
                self.look(front, None);
            }
        } else if self.ms >= self.next_look {
            // The Mac remembers for a second who took the front.
            let lately = self
                .away
                .iter()
                .rfind(|it| self.system == Mac && (it.from..it.from + 1_000).contains(&self.ms));
            let front = front.or_else(|| lately.cloned());
            self.look(front, None);
        }
    }

    fn until(&mut self, ms: u64) {
        while self.ms < ms {
            self.step();
        }
    }

    fn finish(&mut self) {
        let events = self.record.finish(&self.changes, self.now());
        self.events.extend(events);
        self.words.extend(self.record.words());
    }

    fn entries(&self) -> Vec<Entry> {
        let mut entries: Vec<(String, Entry)> = Vec::new();
        for event in &self.events {
            let text = |name: &str| event.evidence.get(name).and_then(|it| it.as_str());
            let number = |name: &str| event.evidence.get(name).and_then(|it| it.as_u64());
            if event.kind == "program_open" || event.kind == "check_unavailable" {
                continue;
            }
            let id = text("episode").expect("an episode");
            if !entries.iter().any(|(it, _)| it == id) {
                let entry = Entry {
                    kind: event.kind.into(),
                    severity: text("severity").expect("a severity").into(),
                    detail: event.detail.clone(),
                    at: text("at").expect("a time").into(),
                    states: Vec::new(),
                    seconds: None,
                    times: 1,
                    ended_by: None,
                };
                entries.push((id.into(), entry));
            }
            let entry = entries.iter_mut().find(|(it, _)| it == id);
            let (_, entry) = entry.expect("just put there");
            entry.states.push(text("state").expect("a state").into());
            entry.seconds = number("seconds").or(entry.seconds);
            entry.times = number("times").unwrap_or(entry.times);
            entry.ended_by = text("ended_by").map(Into::into);
        }
        entries.into_iter().map(|(_, entry)| entry).collect()
    }
}

fn listed(key: &str) -> Sighting {
    Sighting::listed(list::by_key(key).expect("on the list"), Place::Front)
}

fn chrome(from: u64, to: u64) -> Away {
    Away {
        from,
        to,
        file: Some("chrome.exe"),
        window: Some(listed("chrome")),
    }
}

fn guess() -> Sighting {
    let guess = list::PROGRAMS.iter().find(|listed| !listed.confirmed);
    Sighting::listed(guess.expect("a guess"), Place::Front)
}

/// Everything the exam can be left for.
fn windows() -> [(&'static str, Option<&'static str>, Option<Sighting>); 7] {
    let unknown = Sighting::unlisted("/x/notes", "notes", Place::Front);
    let helper = Sighting::perhaps_helper("/x/reader", Place::Front);
    let mut hides = unknown.clone();
    hides.hidden_from_capture = Answer::Yes;
    [
        ("a browser", Some("chrome.exe"), Some(listed("chrome"))),
        ("remote", Some("teamviewer.exe"), Some(listed("teamviewer"))),
        ("a guess", Some("guess.exe"), Some(guess())),
        ("unknown", Some("notes.exe"), Some(unknown)),
        ("may help", None, Some(helper)),
        ("hides", Some("notes.exe"), Some(hides)),
        ("nothing to see", None, None),
    ]
}

fn away(window: &(&'static str, Option<&'static str>, Option<Sighting>), at: u64, ms: u64) -> Away {
    Away {
        from: at,
        to: at + ms,
        file: window.1,
        window: window.2.clone(),
    }
}

/// Shorter leavings can pass between two questions of this system. The page sees them.
fn sees_from(system: System) -> u64 {
    match system {
        Mac => 5,
        Windows => 50,
        Linux | Wayland => 500,
    }
}

const LENGTHS: [u64; 13] = [
    5, 20, 60, 200, 700, 1_400, 1_600, 2_800, 3_100, 3_600, 6_100, 20_000, 300_000,
];

#[test]
fn one_leaving_is_one_entry_of_the_same_weight_on_every_system() {
    for system in [Mac, Windows, Linux] {
        for window in &windows() {
            for ms in LENGTHS.into_iter().filter(|ms| *ms >= sees_from(system)) {
                for look_takes in [30, 400, 5_000] {
                    let mut exam = Exam::new(system, vec![away(window, 10_000, ms)]);
                    exam.look_takes = look_takes;
                    exam.until(10_000 + ms + 90_000);
                    let entries = exam.entries();
                    let what = format!("{system:?} {} {ms} ms {look_takes}: {entries:?}", window.0);
                    // That a window hides from recordings is another matter than the leaving.
                    // It has an entry of its own if nobody knew when the leaving was told.
                    let late = window.0 == "hides" && look_takes == 5_000 && entries.len() == 2;
                    assert!(entries.len() == 1 || late, "{what}");
                    let entry = &entries[0];
                    assert!(
                        ["warning", "critical"].contains(&&*entry.severity),
                        "{what}"
                    );
                    let whole = ["single"].as_slice();
                    let two = ["start", "end"].as_slice();
                    assert!(entry.states == whole || entry.states == two, "{what}");
                    let secs = entry.seconds.expect("a length");
                    assert!(secs.abs_diff(ms.div_ceil(1_000)) <= 1, "{what}");
                    assert_eq!(entry.times, 1, "{what}");
                    exam.finish();
                    assert_eq!(exam.entries().len(), entries.len(), "{what}");
                }
            }
        }
    }
}

/// Reported on 25 December 2026: the Mac and Linux wrote a note without weight, a minute
/// late, and Windows wrote that note beside the leaving.
#[test]
fn a_moment_in_a_known_program_is_told_soon_with_its_name_and_the_weight_of_a_leaving() {
    for system in [Mac, Windows, Linux, Wayland] {
        for (key, file) in [("chrome", "chrome.exe"), ("teamviewer", "teamviewer.exe")] {
            let window = (key, Some(file), Some(listed(key)));
            // On Wayland a look has to meet it.
            let ms = if system == Wayland { 5_500 } else { 1_000 };
            let mut exam = Exam::new(system, vec![away(&window, 10_000, ms)]);
            exam.until(10_000 + ms + 10_000);
            let entries = exam.entries();
            assert_eq!(entries.len(), 1, "{system:?} {entries:?}");
            let entry = &entries[0];
            assert_eq!(entry.kind, "program_in_front", "{system:?}");
            let info = Sighting::listed(list::by_key(key).expect("listed"), Place::Front);
            assert!(entry.detail.starts_with(&info.in_a_sentence()), "{entry:?}");
            if system != Wayland {
                assert_eq!(
                    (&*entry.severity, &entry.states[..]),
                    ("warning", &["single".into()][..])
                );
            }
            exam.until(200_000);
            assert_eq!(
                exam.entries().len(),
                1,
                "{system:?}: no note comes after it"
            );
        }
    }
}

#[test]
fn two_leavings_are_two() {
    for system in [Mac, Windows, Linux] {
        let gap = match system {
            Mac | Windows => 200,
            _ => 1_100,
        };
        for window in &windows() {
            for first in [200, 1_600, 4_000, 20_000] {
                for second in [200, 4_000] {
                    if first.min(second) < sees_from(system) {
                        continue;
                    }
                    let all = vec![
                        away(window, 10_000, first),
                        away(window, 10_000 + first + gap, second),
                    ];
                    let mut exam = Exam::new(system, all);
                    exam.until(120_000);
                    exam.finish();
                    let entries = exam.entries();
                    let what = format!("{system:?} {} {first} {second}: {entries:?}", window.0);
                    assert_eq!(entries.len(), 2, "{what}");
                    assert_ne!(entries[0].at, "", "{what}");
                }
            }
        }
    }
}

/// Every one with its own time, also while the looks are slow.
#[test]
fn a_burst_loses_nothing() {
    for (system, look_takes) in [(Mac, 30), (Windows, 30), (Mac, 900), (Windows, 5_000)] {
        for window in &windows() {
            let burst = (0..15).map(|n| away(window, 10_000 + n * 250, 100));
            let mut exam = Exam::new(system, burst.collect());
            exam.look_takes = look_takes;
            exam.until(100_000);
            let entries = exam.entries();
            assert_eq!(entries.len(), 15, "{system:?} {}: {entries:?}", window.0);
            let first: HashSet<&str> = entries.iter().map(|entry| &*entry.at).collect();
            assert!(
                first.len() >= 4,
                "the times are those of the leavings: {first:?}"
            );
        }
    }
}

#[test]
fn a_program_that_fights_for_the_front_is_counted_and_does_not_fill_the_record() {
    for system in [Mac, Windows] {
        let fight = (0..2_000).map(|n| chrome(10_000 + n * 250, 10_100 + n * 250));
        let mut exam = Exam::new(system, fight.collect());
        exam.until(520_000);
        exam.finish();
        let entries = exam.entries();
        let times: u64 = entries.iter().map(|entry| entry.times).sum();
        assert_eq!(times, 2_000, "{system:?}");
        // 30 in each minute, and one for each ten seconds.
        assert!(entries.len() < 9 * 37, "{system:?} {}", entries.len());
        assert!(entries.iter().all(|entry| entry.severity == "warning"));
        // The page learns of each one, so it writes none.
        assert_eq!(all_written(&exam), 2_000);
    }
}

/// How many times the exam lost the keyboard, if everything about it was written.
fn all_written(exam: &Exam) -> usize {
    let mut open = HashSet::new();
    let mut lost = 0;
    for word in &exam.words {
        match word {
            Word::Left { leaving, .. } => {
                lost += 1;
                open.insert(leaving);
            }
            Word::Written { leaving } => {
                open.remove(leaving);
            }
            Word::Back { .. } => {}
        }
    }
    assert!(open.is_empty(), "never written: {open:?}");
    lost
}

#[test]
fn the_end_of_the_exam_loses_no_leaving() {
    for system in [Mac, Windows, Linux] {
        for window in &windows() {
            for after in [5, 50, 105, 600, 1_600, 3_300, 9_000, 40_000] {
                if after < sees_from(system) {
                    continue;
                }
                for back in [None, Some(after - 5), Some(after)] {
                    let ms = back.unwrap_or(100_000).max(5);
                    if ms < sees_from(system) {
                        continue;
                    }
                    let mut exam = Exam::new(system, vec![away(window, 10_000, ms)]);
                    exam.until(10_000 + after);
                    exam.finish();
                    let entries = exam.entries();
                    let what = format!("{system:?} {} {after} {back:?}: {entries:?}", window.0);
                    assert_eq!(entries.len(), 1, "{what}");
                    if back.is_none() {
                        assert_eq!(entries[0].ended_by.as_deref(), Some("exam_end"), "{what}");
                    }
                    assert_eq!(all_written(&exam), 1, "{what}");
                    exam.finish();
                    assert_eq!(exam.entries().len(), 1);
                }
            }
        }
    }
}

/// Seen on a Mac: a program that asked twice got the front again 14 ms after the exam was
/// back, for a tenth of a second. If it stays the second time, that is told as well.
#[test]
fn the_front_taken_twice_at_once_is_one_leaving_and_its_whole_length_is_told() {
    for window in &windows() {
        let twice = |second| {
            let mut exam = Exam::new(
                Mac,
                vec![away(window, 10_000, 20), away(window, 10_035, second)],
            );
            exam.until(200_000);
            let entries = exam.entries();
            assert_eq!(entries.len(), 1, "{} {second}: {entries:?}", window.0);
            assert_eq!(all_written(&exam), 2);
            entries.into_iter().next().expect("one")
        };
        assert_eq!(twice(115).seconds, Some(1));
        let long = twice(40_000);
        assert_eq!(long.states, ["start", "end"], "{}", window.0);
        assert_eq!(long.seconds, Some(40), "{}", window.0);
    }
    // A tenth of a second in the exam, and it is another one.
    let mut exam = Exam::new(Mac, vec![chrome(10_000, 10_050), chrome(10_150, 10_200)]);
    exam.until(60_000);
    assert_eq!(exam.entries().len(), 2);
}

#[test]
fn a_leaving_nobody_can_explain_is_told_while_it_lasts() {
    for system in [Mac, Windows, Linux] {
        let mut exam = Exam::new(system, vec![away(&windows()[6], 10_000, 60_000)]);
        exam.until(12_500);
        let entries = exam.entries();
        assert_eq!(entries.len(), 1, "{system:?}");
        assert_eq!(entries[0].states, ["start"]);
        assert_eq!(entries[0].kind, "focus_loss");
        // Also while no look answers.
        let mut exam = Exam::new(system, vec![chrome(10_000, 60_000)]);
        exam.look_takes = 1_000_000;
        exam.until(17_000);
        assert_eq!(exam.entries().len(), 1, "{system:?}");
    }
}

#[test]
fn over_the_limit_of_a_program_the_leavings_are_told_themselves() {
    for system in [Mac, Windows, Linux] {
        for ms in [600, 10_000] {
            let many = (0..12).map(|n| chrome(10_000 + n * 80_000, 10_000 + n * 80_000 + ms));
            let mut exam = Exam::new(system, many.collect());
            exam.until(1_000_000);
            let entries = exam.entries();
            assert_eq!(entries.len(), 12, "{system:?} {entries:?}");
            let named = |entry: &&Entry| entry.kind == "program_in_front";
            assert_eq!(entries.iter().filter(named).count(), 5);
            let itself = entries.last().expect("the last");
            assert_eq!(itself.kind, "focus_loss");
            let begins = match system {
                Windows => "chrome.exe was in front",
                _ => "Google Chrome was in front",
            };
            assert!(itself.detail.starts_with(begins), "{itself:?}");
        }
    }
}

#[test]
fn what_may_help_a_person_is_not_named_in_the_record_of_a_leaving() {
    for system in [Mac, Windows, Linux] {
        for ms in [600, 2_000, 30_000] {
            let mut exam = Exam::new(system, vec![away(&windows()[4], 10_000, ms)]);
            exam.until(100_000);
            let all = format!("{:?}", exam.events);
            assert!(!all.contains("reader"), "{all}");
        }
    }
}

/// First a browser, then a window nobody knows, and never the exam in between.
#[test]
fn what_follows_a_program_in_the_same_leaving_is_not_covered_by_its_entry() {
    for system in [Mac, Windows, Linux] {
        let nothing = away(&windows()[6], 20_000, 300_000);
        let mut exam = Exam::new(system, vec![chrome(10_000, 20_000), nothing]);
        exam.until(400_000);
        let entries = exam.entries();
        let kinds: Vec<&str> = entries.iter().map(|entry| &*entry.kind).collect();
        assert_eq!(kinds, ["program_in_front", "focus_loss"], "{system:?}");
        let rest = entries[1].seconds.expect("a length");
        assert!((290..=300).contains(&rest), "{system:?} {rest}");
    }
}

/// A program that lay over the exam already has its entry; the leaving is another matter.
#[test]
fn a_program_that_lay_on_top_does_not_hide_that_the_exam_was_left_for_it() {
    let mut exam = Exam::new(Mac, vec![chrome(20_000, 25_000)]);
    let on_top = |exam: &mut Exam| {
        let mut window = listed("chrome");
        window.place = Place::OnTop;
        let looked = Looked {
            look: Look {
                found: vec![window],
                ..Look::default()
            },
            began: exam.ms,
            about: None,
        };
        let (events, _) = exam.record.look(&exam.changes, looked, exam.now());
        exam.events.extend(events);
    };
    exam.changes.push(Change::Back { at: 0 });
    for second in 1..=9 {
        exam.ms = second * 1_000;
        on_top(&mut exam);
    }
    exam.ms = 19_995;
    on_top(&mut exam);
    exam.until(40_000);
    let kinds: Vec<_> = exam.entries().into_iter().map(|it| it.kind).collect();
    assert_eq!(kinds, ["program_in_front", "focus_loss"]);
}

#[test]
fn windows_tells_a_lock_and_a_question_of_its_own_as_what_they_are() {
    let now = |ms| Now {
        unix_ms: 1_798_000_000_000 + ms,
        from_server: false,
        steady_ms: ms,
    };
    for (why, kind) in [
        (Why::Locked, "workstation_locked"),
        (Why::SystemDialog, "system_dialog_foreground"),
    ] {
        let (mut record, changes) = (Record::default(), Feed::new());
        let left = |at, why| Change::Left {
            since: at,
            at,
            why,
            name: None,
        };
        // It is said at every look.
        changes.push(left(1_000, why));
        changes.push(left(1_750, why));
        let mut events = record.catch_up(&changes, now(1_800));
        assert_eq!(events.len(), 1);
        changes.push(Change::Back { at: 61_000 });
        events.extend(record.catch_up(&changes, now(61_200)));
        // A reader joins them by the kind and the episode.
        let of =
            |name: &str| -> Vec<_> { events.iter().map(|it| it.evidence[name].clone()).collect() };
        assert!(events.iter().all(|event| event.kind == kind), "{events:?}");
        assert_eq!(of("state"), ["start", "end"]);
        assert_eq!(of("episode")[0], of("episode")[1]);
        assert_eq!(events[1].evidence["seconds"], 60);
        let locked = why == Why::Locked;
        assert!(record.words().contains(&Word::Back { ms: 60_000, locked }));

        // Another program has the keyboard after it.
        changes.push(left(100_000, why));
        changes.push(left(105_000, Why::Program));
        changes.push(Change::Back { at: 150_000 });
        let events = record.catch_up(&changes, now(160_000));
        let kinds: Vec<_> = events.iter().map(|event| event.kind).collect();
        assert_eq!(kinds, [kind, kind, "focus_loss"]);
    }
}

#[test]
fn old_news_from_a_second_thread_change_nothing() {
    let mut exam = Exam::new(Mac, vec![chrome(10_000, 10_600)]);
    exam.until(12_000);
    exam.changes.push(Change::Left {
        since: 10_300,
        at: 10_300,
        why: Why::Program,
        name: None,
    });
    exam.until(60_000);
    assert_eq!(exam.entries().len(), 1);
}

/// Before the session is there nobody gets anything, and nothing of it comes later.
#[test]
fn a_new_sitting_begins_without_the_leavings_of_the_one_before() {
    let mut exam = Exam::new(Mac, vec![chrome(5_000, 5_300), chrome(6_000, 30_000)]);
    exam.until(5_500);
    exam.record.start_anew(5_500);
    exam.until(12_000);
    exam.events.clear();
    exam.record.start_anew(12_000);
    exam.until(60_000);
    let entries = exam.entries();
    assert_eq!(entries.len(), 1, "what is still left is told: {entries:?}");
    assert_eq!(entries[0].states, ["start", "end"]);
}

/// A failed look says nothing about who is in front.
#[test]
fn a_look_that_fails_on_wayland_does_not_bring_the_exam_back() {
    let (mut record, changes) = (Record::default(), Feed::new());
    let mut events = Vec::new();
    for second in 1..=20u64 {
        let ms = second * 1_000;
        let failed = second.is_multiple_of(3);
        let look = Look {
            found: if failed {
                vec![]
            } else {
                vec![listed("chrome")]
            },
            failed: match failed {
                true => vec![(Check::WindowsAbove, Reason::TimedOut)],
                false => vec![(Check::WindowsAbove, Reason::NotSupported)],
            },
        };
        let now = Now {
            unix_ms: ms,
            from_server: false,
            steady_ms: ms,
        };
        let looked = Looked {
            look,
            began: ms,
            about: None,
        };
        events.extend(record.look(&changes, looked, now).0);
    }
    events.retain(|event: &Event| event.kind == "program_in_front");
    assert_eq!(events.len(), 1, "{events:?}");
}

#[test]
fn the_feed_keeps_the_order_and_wakes_who_waits() {
    static FEED: Feed<usize> = Feed::new();
    assert!(!FEED.wait(Duration::from_millis(5)));
    let feeder = std::thread::spawn(|| (0..5_000).for_each(|n| FEED.push(n)));
    let mut all = Vec::new();
    while all.len() < 5_000 {
        assert!(FEED.wait(Duration::from_secs(10)));
        all.extend(FEED.take());
    }
    feeder.join().expect("it only pushes");
    assert!(all.into_iter().eq(0..5_000));
}
