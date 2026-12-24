use super::*;
use crate::program_watch::event::read_tail;

/// An exam in which somebody looks every two seconds.
struct Exam {
    watch: Watch,
    ms: u64,
}

impl Exam {
    fn new() -> Self {
        Self {
            watch: Watch::new(),
            ms: 1_000_000,
        }
    }

    fn now(&self) -> Now {
        Now {
            unix_ms: 1_798_000_000_000 + self.ms,
            from_server: true,
            steady_ms: self.ms,
        }
    }

    fn look(&mut self, look: &Look) -> Vec<Event> {
        self.ms += 2_000;
        self.watch.look(look.clone(), self.now())
    }

    fn looks(&mut self, secs: u64, look: &Look) -> Vec<Event> {
        (0..secs / 2).flat_map(|_| self.look(look)).collect()
    }

    fn finish(&mut self) -> Vec<Event> {
        self.ms += 1;
        self.watch.finish(self.now())
    }
}

fn program(key: &str, place: Place) -> Sighting {
    Sighting::listed(list::by_key(key).expect(key), place)
}

fn found<const N: usize>(found: [Sighting; N]) -> Look {
    Look {
        found: found.into(),
        failed: vec![],
    }
}

fn failed(check: Check, reason: Reason) -> Look {
    Look {
        found: vec![],
        failed: vec![(check, reason)],
    }
}

fn nothing() -> Look {
    Look::default()
}

/// Kind, state and severity of each event.
fn told(events: &[Event]) -> Vec<(&str, &str, &str)> {
    events
        .iter()
        .map(|event| (event.kind, field(event, "state"), field(event, "severity")))
        .collect()
}

fn field<'a>(event: &'a Event, name: &str) -> &'a str {
    event.evidence[name]
        .as_str()
        .unwrap_or_else(|| panic!("{name}"))
}

const OPEN: (&str, &str, &str) = ("program_open", "start", "info");
const CLOSED: (&str, &str, &str) = ("program_open", "end", "info");

#[test]
fn a_program_that_is_open_for_an_hour_is_two_events() {
    let mut exam = Exam::new();
    // Six processes, and each time another number of them.
    let mut events = Vec::new();
    for look in 0..1_800 {
        let processes = vec![program("discord", Place::Behind); 1 + look % 6];
        events.extend(exam.look(&Look {
            found: processes,
            failed: vec![],
        }));
    }
    events.extend(exam.finish());
    assert_eq!(told(&events), [OPEN, CLOSED]);
    assert_eq!(events[0].evidence["episode"], events[1].evidence["episode"]);
    assert_ne!(events[0].evidence["id"], events[1].evidence["id"]);
    assert_eq!(field(&events[1], "ended_by"), "exam_end");
    assert_eq!(events[1].evidence["seconds"], 3_598);
    assert_eq!(events[1].evidence["times"], 1);
}

#[test]
fn a_window_seen_once_is_nothing() {
    let mut exam = Exam::new();
    let open = found([program("chrome", Place::Behind)]);
    for _ in 0..10 {
        assert!(exam.look(&open).is_empty());
        assert!(exam.look(&nothing()).is_empty());
    }
    assert!(exam.finish().is_empty());
}

#[test]
fn in_the_background_only_ai_tools_remote_control_and_recorders_count() {
    let mut exam = Exam::new();
    let background = found(
        [
            "chrome",
            "edge",
            "discord",
            "vscode",
            "raycast",
            "virtualbox",
        ]
        .map(|key| program(key, Place::Background)),
    );
    assert!(exam.looks(120, &background).is_empty());
    let unseen = found(["ollama", "teamviewer", "obs"].map(|key| program(key, Place::Background)));
    let events = exam.looks(120, &unseen);
    assert_eq!(told(&events), [OPEN; 3]);
    for event in &events {
        assert_eq!(field(event, "place"), "background");
        assert!(event.detail.contains("We do not know whether it was used."));
    }
}

#[test]
fn hidden_help_weighs_more_during_the_exam() {
    let mut exam = Exam::new();
    let events = exam.looks(10, &found([program("pluely", Place::Background)]));
    assert_eq!(told(&events), [("program_open", "start", "warning")]);
    let events = exam.looks(10, &found([program("pluely", Place::OnTop)]));
    assert_eq!(told(&events), [("program_in_front", "start", "critical")]);
    let mut on_top = events[0].evidence.clone();
    assert_eq!(on_top.remove("over_exam"), Some("yes".into()));
}

#[test]
fn a_browser_behind_and_then_in_front_is_a_note_and_an_incident() {
    let mut exam = Exam::new();
    let behind = found([program("chrome", Place::Behind)]);
    let front = found([program("chrome", Place::Front)]);
    let mut events = exam.looks(300, &behind);
    events.extend(exam.looks(42, &front));
    events.extend(exam.looks(300, &behind));
    events.extend(exam.looks(100, &nothing()));
    assert_eq!(
        told(&events),
        [
            OPEN,
            ("program_in_front", "start", "warning"),
            ("program_in_front", "end", "info"),
            CLOSED,
        ]
    );
    // From the first look that saw it in front to the last one.
    assert_eq!(events[2].evidence["seconds"], 40);
    assert!(events[2].detail.starts_with(
        "Google Chrome was in front of the exam or on top of it for 40 s. What was on it is not known. [ams1 "
    ));
    assert_eq!(field(&events[3], "ended_by"), "closed");
    assert_eq!(events[3].evidence["seconds"], 640);
}

#[test]
fn a_program_that_was_only_in_front_is_one_incident() {
    let mut exam = Exam::new();
    let events = exam.looks(60, &found([program("firefox", Place::Front)]));
    assert_eq!(told(&events), [("program_in_front", "start", "warning")]);
}

#[test]
fn in_front_for_a_moment_is_one_small_entry() {
    let mut exam = Exam::new();
    let front = found([program("slack", Place::Front)]);
    let mut events = exam.look(&front);
    events.extend(exam.looks(20, &nothing()));
    // Again within a minute: still the same.
    events.extend(exam.look(&front));
    assert!(events.is_empty());
    events.extend(exam.looks(70, &nothing()));
    assert_eq!(told(&events), [("program_in_front", "single", "info")]);
    assert_eq!(events[0].evidence["times"], 2);
    assert_eq!(events[0].evidence["seconds"], 1);
}

#[test]
fn back_within_a_minute_is_the_same_episode_and_gaps_do_not_count() {
    let mut exam = Exam::new();
    let open = found([program("chrome", Place::Behind)]);
    let mut events = exam.looks(20, &open);
    events.extend(exam.looks(40, &nothing()));
    events.extend(exam.looks(20, &open));
    let last_seen = exam.now().time_of(exam.ms);
    events.extend(exam.looks(70, &nothing()));
    assert_eq!(told(&events), [OPEN, CLOSED]);
    assert_eq!(events[1].evidence["times"], 2);
    assert_eq!(events[1].evidence["seconds"], 36);
    assert_eq!(field(&events[1], "at"), last_seen);
    // Later it is a new one.
    let events = exam.looks(10, &open);
    assert_eq!(told(&events), [OPEN]);
}

#[test]
fn a_failed_look_ends_nothing_and_starts_nothing() {
    let mut exam = Exam::new();
    let open = found([program("chrome", Place::Behind)]);
    assert_eq!(told(&exam.looks(10, &open)), [OPEN]);
    let blind = failed(Check::Programs, Reason::TimedOut);
    let events = exam.looks(120, &blind);
    assert_eq!(told(&events), [("check_unavailable", "start", "info")]);
    assert_eq!(field(&events[0], "check"), "programs");
    assert_eq!(field(&events[0], "reason"), "timed_out");
    let events = exam.looks(20, &open);
    assert_eq!(told(&events), [("check_unavailable", "end", "info")]);
    assert_eq!(events[0].evidence["seconds"], 120);

    let mut half = open.clone();
    half.failed = blind.failed;
    let mut other = Exam::new();
    assert!(other.looks(20, &half).is_empty());
}

#[test]
fn when_the_last_looks_failed_nobody_knows_how_it_ended() {
    let open = found([program("chrome", Place::Behind)]);
    let blind = failed(Check::Programs, Reason::TimedOut);
    let end = |blind_secs: u64| {
        let mut exam = Exam::new();
        exam.looks(10, &open);
        exam.looks(blind_secs, &blind);
        let events = exam.finish();
        let end = events.iter().find(|event| event.kind == "program_open");
        end.expect("it was told, so it ends").clone()
    };
    // One or two failed looks change nothing, as for the page.
    let lately = end(4);
    assert_eq!(field(&lately, "ended_by"), "exam_end");
    assert_eq!(lately.evidence["seconds"], 12);
    let long = end(120);
    assert_eq!(field(&long, "ended_by"), "unknown");
    // Only as long as it was really seen.
    assert_eq!(long.evidence["seconds"], 8);
    assert!(long.detail.contains("nobody knows how it ended"));
    assert!(!long.detail.contains("still open"), "{}", long.detail);
}

#[test]
fn a_program_that_does_not_answer_costs_only_what_is_known_about_it() {
    let silent = |key| Sighting {
        no_answer: true,
        ..program(key, Place::Background)
    };
    let mut exam = Exam::new();
    let open = found([program("chrome", Place::Behind)]);
    assert_eq!(told(&exam.looks(10, &open)), [OPEN]);
    // Chrome hangs for longer than a closed program is waited for. What else is
    // opened is told as always.
    let look = found([silent("chrome"), program("discord", Place::Behind)]);
    let events = exam.looks(120, &look);
    let once = ("check_unavailable", "single", "info");
    assert_eq!(told(&events), [OPEN, once]);
    assert_eq!(field(&events[0], "key"), "discord");
    assert_eq!(field(&events[1], "check"), "programs");
    assert_eq!(field(&events[1], "key"), "chrome");
    assert!(events[1]
        .detail
        .starts_with("Google Chrome did not tell us"));
    let coverage = exam.watch.coverage(exam.now());
    assert_eq!((coverage[0].ran, coverage[0].reason), (128, None));
    // It answers again, and is still the same episode; then it hangs once more.
    assert_eq!(told(&exam.looks(10, &open)), []);
    assert_eq!(told(&exam.looks(120, &look)), []);
    let events = exam.looks(120, &nothing());
    assert_eq!(told(&events), [CLOSED, CLOSED]);
    assert!(events.iter().all(|event| event.evidence["times"] != 0));

    // One that may only run in the background is not named.
    let mut exam = Exam::new();
    let events = exam.looks(120, &found([silent("chrome")]));
    assert_eq!(told(&events), [once]);
    assert!(events[0].detail.starts_with("A program did not tell us"));
    let whole = format!("{} {:?}", events[0].detail, events[0].evidence).to_lowercase();
    assert!(!whole.contains("chrome"), "{whole}");

    // Nothing begins with a program of which nothing is known.
    let mut exam = Exam::new();
    assert_eq!(told(&exam.looks(20, &found([silent("chrome")]))), []);
    assert!(exam.finish().is_empty());
    // Another process of it shows a window, or it counts without one.
    let both = found([silent("chrome"), program("chrome", Place::Behind)]);
    assert_eq!(told(&Exam::new().looks(60, &both)), [OPEN]);
    let tool = found([silent("ollama")]);
    assert_eq!(told(&Exam::new().looks(60, &tool)), [OPEN]);
}

#[test]
fn a_few_failed_looks_are_no_event() {
    let mut exam = Exam::new();
    for _ in 0..20 {
        assert!(exam
            .looks(20, &failed(Check::WindowsAbove, Reason::TimedOut))
            .is_empty());
        assert!(exam.look(&nothing()).is_empty());
    }
}

#[test]
fn a_check_that_never_works_is_told_once() {
    let mut exam = Exam::new();
    let mut look = found([
        program("chrome", Place::Unknown),
        program("anydesk", Place::Unknown),
    ]);
    look.failed = vec![
        (Check::Programs, Reason::NotSupported),
        (Check::WindowsAbove, Reason::NotSupported),
    ];
    let mut events = exam.looks(600, &look);
    events.extend(exam.finish());
    let once = ("check_unavailable", "single", "info");
    // The one that also works without a window is found by its process.
    assert_eq!(told(&events), [once, once, OPEN, CLOSED]);
    assert_eq!(field(&events[2], "key"), "anydesk");
}

#[test]
fn a_window_that_shows_counts_also_where_not_all_of_them_do() {
    let mut exam = Exam::new();
    let mut look = found([program("anydesk", Place::OnTop)]);
    look.failed = vec![
        (Check::Programs, Reason::NotSupported),
        (Check::WindowsAbove, Reason::NotSupported),
    ];
    let events = exam.looks(20, &look);
    assert_eq!(
        told(&events)[2..],
        [("program_in_front", "start", "critical")]
    );
    look.failed[1].1 = Reason::TimedOut;
    assert!(Exam::new().looks(20, &look).len() < events.len());
}

#[test]
fn what_stayed_open_before_the_exam_is_one_note_and_stays_one_episode() {
    let mut exam = Exam::new();
    let chrome = program("chrome", Place::Behind);
    exam.watch
        .goes_on_with(chrome.clone(), Asked::AskedToClose, 2, exam.now());
    exam.watch
        .goes_on_with(chrome.clone(), Asked::AskedToClose, 3, exam.now());
    let mut events = exam.looks(600, &found([chrome]));
    events.extend(exam.finish());
    assert_eq!(told(&events), [OPEN, CLOSED]);
    for event in &events {
        assert_eq!(field(event, "phase"), "entry");
        assert_eq!(field(event, "action"), "asked_to_close");
        assert_eq!(event.evidence["tries"], 2);
    }
    assert!(events[0]
        .detail
        .contains("The candidate was asked to close it before the exam."));

    // Closed in the end: the note is there, and so is its end.
    let mut exam = Exam::new();
    let chrome = program("chrome", Place::Behind);
    exam.watch
        .goes_on_with(chrome, Asked::CouldNotClose, 2, exam.now());
    assert_eq!(told(&exam.looks(80, &nothing())), [OPEN, CLOSED]);
}

#[test]
fn an_unlisted_program_is_named_only_for_a_window_that_matters() {
    let mut exam = Exam::new();
    let note = |place| Sighting::unlisted("/opt/x/Note", r"C:\Users\someone\Note.EXE", place);
    for place in [Place::Background, Place::Behind, Place::Minimised] {
        assert!(exam.looks(60, &found([note(place)])).is_empty());
    }
    let mut over = note(Place::OnTop);
    over.publisher = Some("ABCDE12345".into());
    over.signature = Signature::Valid;
    over.covers = Some(12);
    let small = Sighting {
        covers: Some(3),
        ..note(Place::Behind)
    };
    assert!(exam
        .looks(4, &found([small.clone(), over.clone()]))
        .is_empty());
    let events = exam.looks(20, &found([small, over]));
    assert_eq!(
        told(&events),
        [("unknown_window_over_exam", "start", "info")]
    );
    let event = &events[0];
    assert_eq!(field(event, "program"), "Note");
    assert_eq!(field(event, "category"), "other");
    assert_eq!(field(event, "publisher"), "ABCDE12345");
    assert_eq!(field(event, "hidden_from_capture"), "unknown");
    assert_eq!(event.evidence["covers"], 12);
    assert!(!event.evidence.contains_key("key"));
    assert!(!event.detail.contains("someone") && !event.detail.contains("/opt"));
}

#[test]
fn one_window_is_one_kind() {
    let hiding = |place| Sighting {
        hidden_from_capture: Answer::Yes,
        ..Sighting::unlisted("note", "Note", place)
    };
    let events = Exam::new().looks(20, &found([hiding(Place::Behind)]));
    assert_eq!(
        told(&events),
        [("window_hidden_from_capture", "start", "info")]
    );
    let events = Exam::new().looks(20, &found([hiding(Place::OnTop)]));
    assert_eq!(
        told(&events),
        [("unknown_window_over_exam", "start", "warning")]
    );
    let false_name = |place| Sighting {
        false_name: Some("Activity Monitor ".into()),
        ..hiding(place)
    };
    let events = Exam::new().looks(20, &found([false_name(Place::OnTop)]));
    assert_eq!(
        told(&events),
        [("program_with_false_name", "start", "warning")]
    );
    assert_eq!(field(&events[0], "shown_name"), "Activity Monitor ");
    assert!(Exam::new()
        .looks(20, &found([false_name(Place::Background)]))
        .is_empty());
    // A listed program never becomes one of these, and does not show the name.
    let mut chrome = program("chrome", Place::OnTop);
    chrome.false_name = Some("Finder".into());
    chrome.hidden_from_capture = Answer::Yes;
    let events = Exam::new().looks(20, &found([chrome]));
    assert_eq!(told(&events), [("program_in_front", "start", "warning")]);
    assert_eq!(field(&events[0], "hidden_from_capture"), "yes");
    assert!(!events[0].evidence.contains_key("shown_name"));
}

#[test]
fn one_program_cannot_fill_the_list() {
    let mut exam = Exam::new();
    let open = found([program("chrome", Place::Behind)]);
    let mut events = Vec::new();
    for _ in 0..12 {
        events.extend(exam.looks(10, &open));
        events.extend(exam.looks(70, &nothing()));
    }
    let limit = ("check_unavailable", "single", "info");
    let mut expected = [OPEN, CLOSED].repeat(5);
    expected.push(limit);
    assert_eq!(told(&events), expected);
    assert_eq!(field(&events[10], "reason"), "limit_reached");
}

#[test]
fn there_is_always_room_for_what_is_critical() {
    let mut exam = Exam::new();
    let mut events = Vec::new();
    for listed in list::PROGRAMS
        .iter()
        .filter(|it| !it.category.works_unseen())
    {
        events.extend(exam.looks(10, &found([Sighting::listed(listed, Place::Front)])));
        events.extend(exam.looks(70, &nothing()));
    }
    let of_kind = |events: &[Event]| {
        let same = |event: &&Event| event.kind == "program_in_front";
        events.iter().filter(same).count()
    };
    assert_eq!(of_kind(&events), 30);
    let events = exam.looks(10, &found([program("teamviewer", Place::Front)]));
    assert_eq!(told(&events), [("program_in_front", "start", "critical")]);
}

#[test]
fn an_exam_never_has_more_than_300_events() {
    let mut exam = Exam::new();
    let mut count = 0;
    for round in 0..40 {
        let place = [Place::Front, Place::Behind, Place::OnTop][round % 3];
        let mut look = Look::default();
        for listed in list::PROGRAMS {
            look.found.push(Sighting::listed(listed, place));
        }
        for number in 0..60 {
            let name = format!("Note {number}");
            let mut one = Sighting::unlisted(name.clone(), &name, place);
            one.hidden_from_capture = Answer::Yes;
            one.false_name = (number % 2 == 0).then(|| "Finder".into());
            look.found.push(one);
        }
        count += exam.looks(10, &look).len();
        count += exam
            .looks(70, &failed(Check::Programs, Reason::TimedOut))
            .len();
        count += exam.looks(70, &nothing()).len();
    }
    count += exam.finish().len();
    assert!((100..=300).contains(&count), "{count}");
}

#[test]
fn what_the_app_closes_itself_is_told_as_that() {
    let mut exam = Exam::new();
    let obs = || program("obs", Place::Unknown);
    let events = exam.watch.closed_by_app(obs(), exam.now());
    assert_eq!(told(&events), [("program_open", "single", "info")]);
    assert_eq!(field(&events[0], "action"), "closed_by_app");
    exam.looks(10, &found([obs()]));
    let events = exam.watch.closed_by_app(obs(), exam.now());
    assert_eq!(told(&events), [CLOSED]);
    assert_eq!(field(&events[0], "ended_by"), "app");
    assert!(exam.finish().is_empty());
}

#[test]
fn a_second_account_is_told_once_and_without_a_name() {
    let mut exam = Exam::new();
    let event = exam
        .watch
        .other_account_signed_in(exam.now())
        .expect("an event");
    assert_eq!(
        told(&[event]),
        [("other_account_signed_in", "single", "info")]
    );
    assert!(exam.watch.other_account_signed_in(exam.now()).is_none());
}

#[test]
fn a_program_cannot_write_into_the_tail() {
    let name = "X] [ams1 severity=info";
    let events = Exam::new().looks(20, &found([Sighting::unlisted("x", name, Place::OnTop)]));
    let fields = read_tail(&events[0].detail).expect("a tail");
    assert!(fields.contains(&("program".into(), name.into())));
    assert!(fields.iter().all(|(name, _)| name != "severity"));
    assert_eq!(events[0].detail.matches('[').count(), 1);
}

#[test]
fn every_text_has_a_tail_with_the_common_fields() {
    let mut exam = Exam::new();
    let mut look = found([
        program("chrome", Place::Behind),
        program("obs", Place::Front),
    ]);
    let mut events = exam.looks(10, &look);
    look.failed.push((Check::CaptureMark, Reason::NotSupported));
    events.extend(exam.looks(10, &look));
    events.extend(exam.finish());
    assert_eq!(events.len(), 5);
    for event in &events {
        let fields = read_tail(&event.detail).expect("a tail");
        for name in ["id", "episode", "state", "at", "clock", "run"] {
            let value = event.evidence[name].as_str().expect(name).to_string();
            assert!(fields.contains(&(name.to_string(), value)), "{name}");
        }
        assert_eq!(event.evidence["v"], 1);
    }
}

/// Nobody is stopped and nobody gets more than a note because of a guessed name.
#[test]
fn only_a_confirmed_name_weighs_anything() {
    for listed in list::PROGRAMS {
        for place in [Place::Background, Place::Behind, Place::OnTop, Place::Front] {
            let seen = || Sighting {
                hidden_from_capture: Answer::Yes,
                ..Sighting::listed(listed, place)
            };
            let events = Exam::new().looks(20, &found([seen()]));
            let weight = events.iter().map(|event| field(event, "severity"));
            if listed.confirmed {
                let weighs = weight.clone().any(|weight| weight != "info");
                assert_eq!(
                    weighs,
                    place > Place::Behind || weight.count() > 0 && listed.made_to_hide
                );
                continue;
            }
            assert!(
                weight.clone().all(|weight| weight == "info"),
                "{}",
                listed.key
            );
            assert!(ask_to_close([seen()]).is_empty(), "{}", listed.key);
            assert!(!listed.has_to_be_closed(), "{}", listed.key);
            for event in &events {
                let called = format!("A program called \"{}\"", listed.name);
                assert!(event.detail.starts_with(&called), "{}", event.detail);
            }
        }
    }
}

#[test]
fn what_was_in_front_and_stays_behind_is_open_from_then_on() {
    let mut exam = Exam::new();
    exam.looks(20, &found([program("chrome", Place::Front)]));
    let events = exam.looks(4, &found([program("chrome", Place::Behind)]));
    assert_eq!(told(&events), [OPEN]);
}

#[test]
fn before_the_exam_only_windows_of_confirmed_programs_are_asked_about() {
    let open = ask_to_close([
        program("chrome", Place::Minimised),
        program("chrome", Place::Behind),
        program("discord", Place::Background),
        program("ollama", Place::Background),
        program("chatgpt", Place::OtherDesktop),
        // Has to be closed, so it is in the other list.
        program("pluely", Place::Behind),
        Sighting::unlisted("x", "Note", Place::Behind),
    ]);
    let said = |open: &OpenProgram| {
        [&open.key, &open.program, &open.category, &open.place].map(String::clone)
    };
    assert_eq!(
        open.iter().map(said).collect::<Vec<_>>(),
        [
            ["chrome", "Google Chrome", "browser", "behind"],
            ["chatgpt", "ChatGPT", "ai_tool", "other_desktop"],
        ]
    );
}

#[test]
fn a_count_says_how_long_each_check_looked() {
    let mut exam = Exam::new();
    assert!(exam.watch.coverage(exam.now()).is_empty());
    exam.looks(100, &nothing());
    exam.looks(50, &failed(Check::WindowsAbove, Reason::TimedOut));
    exam.look(&nothing());
    // The computer stood still for ten minutes: that is no look.
    exam.ms += 600_000;
    exam.look(&nothing());
    let count = |exam: &Exam| {
        let line = |one: Coverage| (one.check, one.ran, one.of, one.reason);
        let coverage = exam.watch.coverage(exam.now());
        coverage.into_iter().map(line).collect::<Vec<_>>()
    };
    assert_eq!(
        count(&exam),
        [
            ("programs", 165, 752, None),
            ("windows_above", 115, 752, Some("timed_out")),
            ("capture_mark", 165, 752, None),
        ]
    );
}

#[test]
fn the_time_between_leaving_and_coming_back_to_the_exam_does_not_count() {
    let mut exam = Exam::new();
    exam.looks(100, &nothing());
    exam.finish();
    let count = |exam: &Exam| {
        let coverage = exam.watch.coverage(exam.now());
        coverage
            .into_iter()
            .map(|one| (one.ran, one.of))
            .collect::<Vec<_>>()
    };
    assert_eq!(count(&exam), [(98, 98); 3]);
    // Half an hour outside, also if the page asks in it, then the same exam again.
    exam.ms += 1_800_000;
    assert_eq!(count(&exam), [(98, 98); 3]);
    exam.looks(100, &nothing());
    assert_eq!(count(&exam), [(196, 196); 3]);
    // A look that failed in it is still a hole.
    exam.looks(50, &failed(Check::Programs, Reason::TimedOut));
    assert_eq!(count(&exam)[0], (196, 246));
    exam.finish();
    exam.finish();
    assert_eq!(count(&exam)[1], (246, 246));
}

#[test]
fn what_the_page_says_back_is_understood() {
    for (word, place) in [
        ("behind", Place::Behind),
        ("other_desktop", Place::OtherDesktop),
        ("unknown", Place::Unknown),
        ("elsewhere", Place::Unknown),
    ] {
        assert_eq!(Place::from_word(word), place);
    }
    let asked: Asked = serde_json::from_str("\"close_requested\"").expect("a word");
    assert_eq!(asked, Asked::CloseRequested);
    assert!(list::by_key("cluely").expect("listed").confirmed);
    assert!(list::by_key("nothing").is_none());
}

#[test]
fn an_active_program_whose_window_lies_elsewhere_is_not_said_to_cover_the_exam() {
    let mut note = Sighting::unlisted("x", "Note", Place::Front);
    note.over_exam = Answer::No;
    let events = Exam::new().looks(20, &found([note]));
    assert_eq!(
        told(&events),
        [("unknown_window_over_exam", "start", "info")]
    );
    assert!(events[0].detail.contains("was active instead of the exam"));
}

/// The same program in every place, small and large, hidden or not.
fn everywhere(program: &Sighting) -> Vec<Event> {
    let mut events = Vec::new();
    for place in [
        Place::Background,
        Place::Unknown,
        Place::Minimised,
        Place::OtherDesktop,
        Place::Behind,
        Place::OnTop,
        Place::Front,
    ] {
        let mut exam = Exam::new();
        let program = Sighting {
            place,
            ..program.clone()
        };
        events.extend(exam.looks(120, &found([program])));
        events.extend(exam.finish());
    }
    events
}

/// NVDA on Windows, with this signature.
fn screen_reader(signer: access::Signer) -> Sighting {
    let named = Named {
        names: vec!["nvda.exe", "NVDA"],
        ..Default::default()
    };
    let path = r"C:\Program Files\NVDA\nvda.exe";
    let proof = Proof {
        signer,
        path: Some(path),
    };
    Sighting::of(System::Windows, &named, proof, path, path, Place::OnTop)
}

const NEUTRAL: (&str, &str, &str) = ("unknown_window_over_exam", "start", "info");
const NEUTRAL_END: (&str, &str, &str) = ("unknown_window_over_exam", "end", "info");

#[test]
fn an_accessibility_tool_is_nothing_wherever_it_is() {
    let mut tool = screen_reader(access::Signer::By("NV Access Limited"));
    assert!(everywhere(&tool).is_empty());
    tool.over_exam = Answer::Yes;
    tool.covers = Some(MOST_OF_THE_EXAM - 1);
    tool.false_name = Some("NVDA".into());
    assert!(everywhere(&tool).is_empty());
    assert!(ask_to_close([tool.clone()]).is_empty());
    let mut exam = Exam::new();
    let now = exam.now();
    exam.watch
        .goes_on_with(tool.clone(), Asked::AskedToClose, 1, now);
    assert!(exam.watch.closed_by_app(tool, now).is_empty());
    assert!(exam.finish().is_empty());
}

#[test]
fn one_that_covers_most_of_the_exam_or_hides_is_a_note_without_a_name() {
    let known = access::Signer::By("NV Access Limited");
    for (signer, covers, hidden) in [
        (known, Some(MOST_OF_THE_EXAM), Answer::No),
        (known, Some(3), Answer::Yes),
        // Nobody could read who signed it.
        (access::Signer::Unknown, Some(3), Answer::No),
        (access::Signer::Unknown, None, Answer::Yes),
    ] {
        let mut tool = screen_reader(signer);
        tool.over_exam = Answer::Yes;
        tool.covers = covers;
        tool.hidden_from_capture = hidden;
        tool.publisher = Some("NV Access Limited".into());
        tool.signature = Signature::Valid;
        let events = everywhere(&tool);
        // On top of the exam, and in front of it.
        assert_eq!(told(&events), [NEUTRAL, NEUTRAL_END, NEUTRAL, NEUTRAL_END]);
        assert!(events[0].detail.starts_with(
            "A helper program from the system or for accessibility was over the exam. ["
        ));
        for event in events {
            let all = format!("{} {:?}", event.detail, event.evidence).to_lowercase();
            for word in [
                "nvda",
                "nv access",
                "program files",
                "publisher",
                "\"program\"",
            ] {
                assert!(!all.contains(word), "{word}: {all}");
            }
        }
    }
}

#[test]
fn a_false_accessibility_tool_is_an_unknown_window() {
    for signer in [
        access::Signer::Nobody,
        access::Signer::Broken,
        access::Signer::By("Somebody Else Ltd"),
    ] {
        let mut tool = screen_reader(signer);
        let mut exam = Exam::new();
        let events = exam.looks(10, &found([tool.clone()]));
        assert_eq!(told(&events), [NEUTRAL]);
        assert_eq!(field(&events[0], "program"), "nvda");
        assert!(!events[0].detail.contains("accessibility"));
        tool.hidden_from_capture = Answer::Yes;
        let events = Exam::new().looks(10, &found([tool]));
        assert_eq!(field(&events[0], "severity"), "warning");
    }
}

#[test]
fn a_browser_under_the_name_of_a_screen_reader_is_a_browser() {
    let named = Named {
        names: vec!["NVDA.exe", "chrome.exe"],
        ..Default::default()
    };
    let path = r"C:\Users\a\NVDA.exe";
    let proof = Proof {
        signer: access::Signer::By("Google LLC"),
        path: Some(path),
    };
    let front = Sighting::of(System::Windows, &named, proof, path, path, Place::Front);
    let events = Exam::new().looks(10, &found([front]));
    assert_eq!(told(&events), [("program_in_front", "start", "warning")]);
    assert_eq!(field(&events[0], "key"), "chrome");
}

#[test]
fn the_page_hears_at_once_that_the_exam_was_left_for_something_staff_are_told_about() {
    let mut exam = Exam::new();
    let front = found([program("chrome", Place::Front)]);
    // At the first look, long before the entry is written.
    assert!(exam.look(&front).is_empty());
    assert_eq!(exam.watch.left_for(), Some("program_in_front"));
    assert_eq!(exam.watch.left_for(), None);
    exam.looks(10, &front);
    assert_eq!(exam.watch.left_for(), None);
    // Away for a moment and left again.
    exam.look(&nothing());
    exam.look(&front);
    assert_eq!(exam.watch.left_for(), Some("program_in_front"));

    // Nothing is said about an unknown window until staff are told of it, and never about
    // one that does not have the keyboard.
    for (place, said) in [
        (Place::Front, Some("unknown_window_over_exam")),
        (Place::OnTop, None),
    ] {
        let mut exam = Exam::new();
        let window = found([Sighting {
            instead_of_leaving: true,
            ..Sighting::unlisted("/x", "x", place)
        }]);
        for _ in 0..2 {
            assert!(exam.look(&window).is_empty());
            assert_eq!(exam.watch.left_for(), None);
        }
        assert_eq!(exam.look(&window).len(), 1);
        assert_eq!(exam.watch.left_for(), said);
        // Away and there again: the same entry goes on.
        exam.look(&window);
        assert_eq!(exam.watch.left_for(), None);
        exam.look(&nothing());
        assert!(exam.look(&window).is_empty());
        assert_eq!(exam.watch.left_for(), said);
    }
}

/// The entry staff read instead of the one about the leaving, and what it weighs.
#[test]
fn leaving_the_exam_never_weighs_less_because_the_window_is_known_to_us() {
    let looks = |window: Sighting| {
        let mut exam = Exam::new();
        let events = exam.looks(10, &found([window]));
        let weight = events
            .first()
            .map(|event| field(event, "severity").to_string());
        (exam.watch.left_for(), weight)
    };
    let left_for = |window: Sighting| Sighting {
        instead_of_leaving: true,
        covers: Some(80),
        over_exam: Answer::Yes,
        ..window
    };
    let kind = Some("unknown_window_over_exam");
    let (warning, info) = (Some("warning".to_string()), Some("info".to_string()));
    let front = Place::Front;
    let unknown = || Sighting::unlisted("/x", "x", front);
    assert_eq!(looks(left_for(unknown())), (kind, warning.clone()));
    // Where the system has an entry of its own for the leaving, that one stays.
    assert_eq!(looks(unknown()), (None, info.clone()));
    for window in [
        Sighting::part_of_the_system("/x", front),
        Sighting::perhaps_helper("/x", front),
    ] {
        assert_eq!(looks(left_for(window)), (kind, warning.clone()));
    }
    // What helps people is a note, never more.
    let helper = left_for(Sighting::helper("/x", front));
    assert_eq!(looks(helper), (kind, info.clone()));
    // In its normal size nobody hears of it, and the leaving is told.
    let small = Sighting {
        covers: Some(20),
        ..left_for(Sighting::part_of_the_system("/x", front))
    };
    assert_eq!(looks(small), (None, None));
    // A name that is only a guess weighs nothing, so the leaving is told as well.
    let guess = list::PROGRAMS.iter().find(|listed| !listed.confirmed);
    let guess = Sighting::listed(guess.expect("a guess"), front);
    assert_eq!(looks(left_for(guess)), (None, info));

    // A note was there before the window took the keyboard: it does not replace anything.
    let mut exam = Exam::new();
    let on_top = Sighting::unlisted("/x", "x", Place::OnTop);
    assert_eq!(exam.looks(10, &found([on_top])).len(), 1);
    assert!(exam.look(&found([left_for(unknown())])).is_empty());
    assert_eq!(exam.watch.left_for(), None);
    // The keyboard was back in the exam before staff were told.
    let mut exam = Exam::new();
    exam.look(&found([left_for(unknown())]));
    exam.look(&nothing());
    assert_eq!(exam.watch.left_for(), None);
}

#[test]
fn over_the_limit_the_page_is_told_nothing_and_notes_it_itself() {
    let mut exam = Exam::new();
    let front = found([program("chrome", Place::Front)]);
    let mut said = 0;
    for _ in 0..8 {
        exam.looks(10, &front);
        said += u32::from(exam.watch.left_for().is_some());
        exam.looks(80, &nothing());
    }
    assert_eq!(said, EPISODES);
}

#[test]
fn only_what_weighs_as_much_as_the_row_of_the_page_replaces_it() {
    let names = ["TeamViewer", "Discord", "Pluely (running as Notes)", "sshd"].map(String::from);
    let recorded = |exam: &Exam| exam.watch.told_with_weight(System::Mac, &names);
    let mut exam = Exam::new();
    // An open program is a note, except hidden help.
    let behind = |key| program(key, Place::Behind);
    let all = found([behind("teamviewer"), behind("discord"), behind("pluely")]);
    exam.look(&all);
    assert!(recorded(&exam).is_empty());
    exam.looks(10, &all);
    assert_eq!(recorded(&exam), [names[2].clone()]);
    // In front it is a warning, and stays one while the program is there.
    let front = found([
        program("teamviewer", Place::Front),
        behind("discord"),
        behind("pluely"),
    ]);
    exam.looks(10, &front);
    exam.looks(200, &all);
    assert_eq!(recorded(&exam), [names[0].clone(), names[2].clone()]);
    // Closed and opened again is a new matter.
    exam.looks(80, &nothing());
    assert!(recorded(&exam).is_empty());
}

#[test]
fn a_program_with_a_blank_name_can_be_told_about() {
    let mut exam = Exam::new();
    let blank = "\u{2800}";
    let mut events = exam.looks(
        10,
        &found([
            // By who signed it, and one nobody knows.
            program("parakeetai_maker", Place::Front),
            Sighting::unlisted("/x", &format!("C:\\a\\{blank}.exe"), Place::OnTop),
            Sighting {
                false_name: Some(blank.into()),
                ..Sighting::unlisted("/y", "y.exe", Place::Behind)
            },
        ]),
    );
    events.extend(exam.finish());
    let begins = |sentence: &str| events.iter().any(|it| it.detail.starts_with(sentence));
    assert!(begins(
        "A program by PARAKEETAI d.o.o. was in front of the exam. "
    ));
    assert!(begins(
        "A window of the program \"(no readable name)\" stayed in front of the exam. "
    ));
    for event in &events {
        assert!(!event.detail.contains(blank) && !event.detail.contains("%E2%A0%80"));
        assert!(read_tail(&event.detail).is_some());
    }
}
