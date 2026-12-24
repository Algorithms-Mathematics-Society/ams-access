use super::*;
use crate::program_watch::event::Now;
use crate::program_watch::{ask_to_close, Watch};

const OWN: u32 = 100;
const SCREEN: Area = Area {
    x: 0,
    y: 0,
    width: 1920,
    height: 1080,
};

fn program(pid: u32, file: &str) -> Program {
    Program {
        pid,
        parent: 1,
        file: file.into(),
        identity: format!("/usr/bin/{file}"),
        path: format!("/usr/bin/{file}"),
        names: vec![file.into()],
        ..Program::default()
    }
}

fn window(pid: u32, height_in_stack: usize) -> SeenWindow {
    SeenWindow {
        pid: Some(pid),
        height_in_stack,
        area: Area {
            x: 100,
            y: 100,
            width: 800,
            height: 600,
        },
        shown: true,
        ..SeenWindow::default()
    }
}

/// The exam over the whole screen, at height 5.
fn exam() -> SeenWindow {
    SeenWindow {
        area: SCREEN,
        has_keyboard: true,
        ..window(OWN, 5)
    }
}

fn look(programs: &[Program], windows: Vec<SeenWindow>) -> Look {
    let mut programs = programs.to_vec();
    programs.push(program(OWN, "ams-access"));
    let mut windows = windows;
    windows.push(exam());
    judge(OWN, &programs, Windows::All(windows))
}

/// Kind and severity of what staff are told after half a minute of the same look.
fn told(look: &Look) -> Vec<(&'static str, String, String)> {
    let mut watch = Watch::new();
    let mut events = Vec::new();
    for second in (0..30).step_by(5) {
        let now = Now {
            unix_ms: 1_798_000_000_000,
            from_server: false,
            steady_ms: second * 1_000,
        };
        events.extend(watch.look(look.clone(), now));
    }
    let word = |event: &crate::program_watch::Event, name: &str| {
        let value = event.evidence.get(name);
        value
            .and_then(|value| value.as_str())
            .unwrap_or_default()
            .to_string()
    };
    events
        .iter()
        .filter(|event| event.kind != "check_unavailable")
        .map(|event| (event.kind, word(event, "severity"), word(event, "program")))
        .collect()
}

fn one(kind: &'static str, severity: &str, name: &str) -> Vec<(&'static str, String, String)> {
    vec![(kind, severity.into(), name.into())]
}

#[test]
fn a_program_in_front_behind_and_minimised_is_told_as_what_it_is() {
    let programs = [program(200, "chrome"), program(201, "anydesk")];
    // Behind the exam: a note.
    let behind = look(&programs[..1], vec![window(200, 1)]);
    assert_eq!(told(&behind), one("program_open", "info", "Google Chrome"));
    assert_eq!(behind.found[0].place, Place::Behind);
    let minimised = SeenWindow {
        shown: false,
        minimised: true,
        ..window(200, 1)
    };
    let minimised = look(&programs[..1], vec![minimised]);
    assert_eq!(minimised.found[0].place, Place::Minimised);
    let elsewhere = SeenWindow {
        shown: false,
        other_desktop: true,
        ..window(200, 1)
    };
    let elsewhere = look(&programs[..1], vec![elsewhere]);
    assert_eq!(elsewhere.found[0].place, Place::OtherDesktop);
    // Over the exam.
    let over = look(&programs[..1], vec![window(200, 6)]);
    assert_eq!(
        told(&over),
        one("program_in_front", "warning", "Google Chrome")
    );
    let over = look(&programs[1..], vec![window(201, 6)]);
    assert_eq!(told(&over), one("program_in_front", "critical", "AnyDesk"));
    let window = over.found.last().expect("the window");
    assert_eq!(window.covers, Some(23));
    assert_eq!(window.over_exam, Answer::Yes);
}

#[test]
fn an_unknown_window_over_the_exam_is_a_note_with_what_is_special_about_it() {
    let programs = [program(200, "helper-thing")];
    let overlay = SeenWindow {
        click_through: true,
        purpose: Purpose::Tool,
        area: SCREEN,
        ..window(200, 6)
    };
    let over = look(&programs, vec![overlay]);
    assert_eq!(
        told(&over),
        one("unknown_window_over_exam", "info", "helper-thing")
    );
    assert_eq!(over.found[0].click_through, Answer::Yes);
    assert_eq!(over.found[0].covers, Some(100));
    // Behind the exam, or on another screen, nobody hears about it.
    let next_to_it = SeenWindow {
        area: Area { x: 1920, ..SCREEN },
        ..window(200, 6)
    };
    assert!(told(&look(&programs, vec![window(200, 1), next_to_it])).is_empty());
}

#[test]
fn hidden_help_in_a_small_tool_window_counts_and_the_same_of_a_browser_does_not() {
    let programs = [program(200, "cheating-daddy"), program(201, "chrome")];
    let tool = |pid| SeenWindow {
        purpose: Purpose::Tool,
        area: Area {
            width: 60,
            height: 30,
            ..SCREEN
        },
        ..window(pid, 1)
    };
    let found = look(&programs, vec![tool(200), tool(201)]);
    assert_eq!(
        told(&found),
        one("program_open", "warning", "Cheating Daddy")
    );
}

#[test]
fn in_the_background_ai_tools_remote_control_and_recorders_are_told_and_others_are_not() {
    let programs = [
        program(200, "anydesk"),
        program(201, "discord"),
        program(202, "ollama"),
        program(203, "chrome"),
    ];
    let found = look(&programs, vec![]);
    let told = told(&found);
    let names: Vec<_> = told.iter().map(|(_, _, name)| name.as_str()).collect();
    assert_eq!(names, ["AnyDesk", "Ollama"]);
    assert!(told.iter().all(|(_, severity, _)| severity == "info"));
    // Nobody is asked to close what has no window.
    assert!(ask_to_close(found.found).is_empty());
}

#[test]
fn the_desktop_and_the_exam_itself_are_left_out() {
    let mut page = program(204, "webkitwebprocess");
    page.parent = OWN;
    let mut other_person = program(205, "chrome");
    other_person.of_another = true;
    let programs = [
        program(200, "gnome-shell"),
        program(201, "ibus-ui-gtk3"),
        program(202, "xdg-desktop-portal-gnome"),
        page,
        other_person,
    ];
    let windows = programs.iter().map(|it| SeenWindow {
        has_keyboard: true,
        ..window(it.pid, 7)
    });
    assert!(told(&look(&programs, windows.collect())).is_empty());
}

#[test]
fn a_copy_that_only_has_the_name_of_the_desktop_is_an_unknown_window() {
    let mut copy = program(200, "gnome-shell");
    copy.path = "/home/a/gnome-shell".into();
    assert_eq!(
        told(&look(&[copy], vec![window(200, 6)])),
        one("unknown_window_over_exam", "info", "gnome-shell")
    );
}

#[test]
fn help_for_a_disability_is_nothing_and_never_named() {
    let started = |path: &str| Program {
        path: path.into(),
        ..program(200, path.rsplit('/').next().unwrap_or(path))
    };
    let script = |runs_it: &str, script: &str| Program {
        script: Some(script.into()),
        names: vec!["python3.12".into(), "onboard".into()],
        ..started(runs_it)
    };
    let over = |program: Program, area: Area| {
        let window = SeenWindow {
            area,
            ..window(200, 6)
        };
        told(&look(&[program], vec![window]))
    };
    let small = window(200, 6).area;
    let note = one("unknown_window_over_exam", "info", "");
    let python = "/usr/bin/python3.12";
    for tool in [
        started("/usr/bin/kmag"),
        script(python, "/usr/bin/onboard"),
        script(python, "/usr/bin/orca"),
    ] {
        assert!(over(tool.clone(), small).is_empty(), "{tool:?}");
        // Most of the exam is covered: a note that does not say by what.
        assert_eq!(over(tool, SCREEN), note);
    }
    // Perhaps one of them.
    for tool in [
        started("/opt/kmag"),
        started("/usr/bin/vmg"),
        script(python, "onboard"),
        // The system does not say which file it is.
        Program {
            path: String::new(),
            file: String::new(),
            ..started("/usr/bin/kmag")
        },
    ] {
        assert_eq!(over(tool, small), note);
    }
    // Something else that has the name.
    for other in [
        started("/home/a/kmag"),
        script(python, "/tmp/onboard"),
        script("/home/a/python3.12", "/usr/bin/onboard"),
    ] {
        let name = other.file.clone();
        assert_eq!(
            over(other, small),
            one("unknown_window_over_exam", "info", &name)
        );
    }
    // Only a window that calls itself so.
    let of_nobody = SeenWindow {
        pid: None,
        class: vec!["onboard".into(), "Onboard".into()],
        ..window(0, 6)
    };
    assert_eq!(told(&look(&[], vec![of_nobody])), note);
}

/// Nobody is invisible because of a name, wherever the program lies.
#[test]
fn a_window_that_covers_the_exam_is_seen_whatever_it_is_called() {
    let names = ["orca", "conky", "dunst", "fcitx-thing", "scim-thing"];
    let over = |path: String, area: Area, purpose: Purpose| {
        let name = path.rsplit('/').next().unwrap_or_default();
        let program = Program {
            path: path.clone(),
            ..program(200, name)
        };
        let window = SeenWindow {
            area,
            purpose,
            ..window(200, 6)
        };
        told(&look(&[program], vec![window]))
    };
    let small = window(200, 6).area;
    for name in names {
        for purpose in [Purpose::Ordinary, Purpose::Panel, Purpose::Desktop] {
            let own = over(format!("/home/a/{name}"), SCREEN, purpose);
            assert_eq!(own, one("unknown_window_over_exam", "info", name));
            // From a package: a part of the desktop, but nobody could see the exam.
            let packaged = over(format!("/usr/bin/{name}"), SCREEN, purpose);
            assert_eq!(packaged, one("unknown_window_over_exam", "info", ""));
            // In their normal size.
            assert!(over(format!("/usr/bin/{name}"), small, purpose).is_empty());
        }
    }
    // The desktop itself lies under the exam, also while it has the keyboard.
    let desktop = SeenWindow {
        area: SCREEN,
        purpose: Purpose::Desktop,
        has_keyboard: true,
        ..window(200, 1)
    };
    let programs = [program(200, "some-desktop")];
    assert!(look(&programs, vec![desktop]).found.is_empty());
}

#[test]
fn an_unknown_window_the_exam_was_left_for_weighs_as_much_as_leaving_it() {
    let over = |name: &str, area: Area| {
        let window = SeenWindow {
            area,
            has_keyboard: true,
            ..window(200, 6)
        };
        let mut left = exam();
        left.has_keyboard = false;
        let programs = [program(OWN, "ams-access"), program(200, name)];
        let windows = vec![left, window];
        [Windows::All(windows.clone()), Windows::Partly(windows)]
            .map(|windows| told(&judge(OWN, &programs, windows)))
    };
    let kind = "unknown_window_over_exam";
    let small = window(200, 6).area;
    let x11 = one(kind, "warning", "helper-thing");
    // On Wayland nobody notices the leaving here, and the page tells it.
    let wayland = one(kind, "info", "helper-thing");
    assert_eq!(over("helper-thing", small), [x11, wayland]);
    assert_eq!(
        over("conky", SCREEN),
        [one(kind, "warning", ""), one(kind, "info", "")]
    );
    assert_eq!(
        over("kmag", SCREEN),
        [(); 2].map(|()| one(kind, "info", ""))
    );
    for name in ["conky", "kmag"] {
        assert_eq!(over(name, small), [vec![], vec![]]);
    }
}

#[test]
fn a_notification_or_a_menu_is_nothing_unless_it_covers_the_exam() {
    let programs = [program(200, "helper-thing")];
    for purpose in [Purpose::Panel, Purpose::Passing] {
        let mut small = window(200, 9);
        small.purpose = purpose;
        small.area.width = 300;
        small.area.height = 100;
        assert!(look(&programs, vec![small.clone()]).found.is_empty());
        small.area = SCREEN;
        assert_eq!(look(&programs, vec![small]).found.len(), 1);
    }
}

#[test]
fn a_window_without_a_known_program_goes_by_its_class() {
    let of_nobody = SeenWindow {
        pid: None,
        class: vec!["obs".into(), "obs".into()],
        ..window(0, 6)
    };
    let found = look(&[], vec![of_nobody.clone()]);
    assert_eq!(
        told(&found),
        one("program_in_front", "critical", "OBS Studio")
    );
    let nameless = SeenWindow {
        class: vec![],
        ..of_nobody
    };
    let found = look(&[], vec![nameless]);
    assert_eq!(
        told(&found),
        one("unknown_window_over_exam", "info", "unknown")
    );
}

#[test]
fn an_ordinary_word_needs_a_window_that_bears_it() {
    let of = |file: &str, class: &str| {
        listed(Some(&program(1, file)), &[class.into()], false).map(|it| it.key)
    };
    assert_eq!(of("code", "Code"), Some("vscode"));
    assert_eq!(of("code", "Morse Trainer"), None);
    assert_eq!(listed(Some(&program(1, "claude")), &[], false), None);
    // Never a part of a name.
    assert_eq!(of("jobs", "obsidian"), None);
    assert_eq!(of("cluelyx", "peekaboo"), None);
}

#[test]
fn wayland_says_that_it_cannot_look_and_never_that_nothing_is_open() {
    let programs = [
        program(OWN, "ams-access"),
        program(200, "anydesk"),
        program(201, "chrome"),
    ];
    let found = judge(OWN, &programs, Windows::Partly(vec![]));
    for check in [Check::Programs, Check::WindowsAbove, Check::CaptureMark] {
        assert!(found.failed.contains(&(check, Reason::NotSupported)));
    }
    assert_eq!(found.found.len(), 1);
    assert_eq!(found.found[0].place, Place::Unknown);
    assert_eq!(told(&found), one("program_open", "info", "AnyDesk"));
    // A window that XWayland shows over the exam is told all the same.
    let found = judge(
        OWN,
        &programs,
        Windows::Partly(vec![exam(), window(200, 9)]),
    );
    assert_eq!(told(&found), one("program_in_front", "critical", "AnyDesk"));
}

#[test]
fn a_look_that_failed_is_not_a_look_that_saw_nothing() {
    let failed = judge(OWN, &[], Windows::Failed(Reason::StoppedAnswering));
    assert!(failed
        .failed
        .contains(&(Check::Programs, Reason::StoppedAnswering)));
    // Without the window of the exam nobody can say what lies over it.
    let programs = [program(200, "helper-thing")];
    let blind = judge(OWN, &programs, Windows::All(vec![window(200, 1)]));
    assert!(blind
        .failed
        .contains(&(Check::WindowsAbove, Reason::Unknown)));
    assert!(!blind
        .failed
        .iter()
        .any(|(check, _)| *check == Check::Programs));
}
