//! Which programs and windows staff are told about in this session. Each system looks
//! and hands over what it found; what is worth an entry is decided in
//! `platform_rs::program_watch`, the same for all of them.

use crate::event_store::SessionBinding;
use core_rs::exam::ProcessScanResult;
use platform_rs::program_watch::event::{complete, Now};
use platform_rs::program_watch::list::{by_key, System};
use platform_rs::program_watch::{Asked, Coverage, Event, Look, Place, Sighting, Watch};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Instant;

/// The watch of one exam, and what waits for its next look.
#[derive(Default)]
struct Current {
    session: Option<SessionBinding>,
    watch: Watch,
    waiting: Waiting,
}

/// What is known before the exam has a session. It belongs to the setup that ran last
/// and to nobody else: every setup starts it anew, and signing out drops it.
#[derive(Default)]
struct Waiting {
    /// Still open when the candidate went on.
    open: Vec<(Sighting, Asked, u32, Now)>,
    /// Programs the app has ended.
    closed: Vec<Sighting>,
    /// Somebody else is signed in on this computer as well.
    other_account: bool,
}

impl Current {
    /// The watch for this session, with what the setup before it noted. What another
    /// session has seen does not belong to it.
    fn of(&mut self, session: SessionBinding) -> &mut Watch {
        if self.session.as_ref() != Some(&session) {
            self.watch = Watch::default();
        }
        self.session = Some(session);
        for (program, asked, tries, at) in self.waiting.open.drain(..) {
            self.watch.goes_on_with(program, asked, tries, at);
        }
        &mut self.watch
    }

    fn tell_waiting(&mut self, now: Now) -> Vec<Event> {
        let watch = &mut self.watch;
        let closed = self.waiting.closed.drain(..);
        let mut events: Vec<Event> = closed
            .flat_map(|program| watch.closed_by_app(program, now))
            .collect();
        if std::mem::take(&mut self.waiting.other_account) {
            events.extend(watch.other_account_signed_in(now));
        }
        events
    }

    fn recorded(&self, session: Option<&SessionBinding>, found: &[String]) -> Vec<String> {
        match session {
            Some(_) if self.session.as_ref() == session => {
                self.watch.told_with_weight(System::HERE, found)
            }
            _ => Vec::new(),
        }
    }

    /// The program check of a setup is over. Whatever an earlier setup left goes, also
    /// if this one found nothing.
    fn setup_noted(&mut self, programs: Vec<StillOpen>, now: Now) {
        let open = programs.into_iter().filter_map(|one| {
            let program = Sighting::listed(by_key(&one.key)?, Place::from_word(&one.place));
            Some((program, one.asked, one.tries.min(99), now))
        });
        self.waiting = Waiting {
            open: open.collect(),
            ..Waiting::default()
        };
    }
}

fn current() -> MutexGuard<'static, Current> {
    static CURRENT: OnceLock<Mutex<Current>> = OnceLock::new();
    CURRENT
        .get_or_init(Mutex::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn now() -> Now {
    static START: OnceLock<Instant> = OnceLock::new();
    Now {
        unix_ms: crate::unix_ts_ms(),
        from_server: false,
        steady_ms: START.get_or_init(Instant::now).elapsed().as_millis() as u64,
    }
}

fn send(app: Option<&tauri::AppHandle>, events: Vec<Event>) {
    for event in events {
        let evidence = serde_json::Value::Object(event.evidence);
        crate::record_proctoring_event(app, event.kind, &event.detail, evidence);
    }
}

fn session_now() -> Option<SessionBinding> {
    crate::event_record_binding()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
}

/// The app itself has ended this program, once the exam's windows were locked. Staff
/// are told with the next look.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn closed_by_app(program: Sighting) {
    if !crate::watchers_silenced() {
        current().waiting.closed.push(program);
    }
}

/// The candidate has signed out: what their setup noted is not for the next one.
pub fn signed_out() {
    current().waiting = Waiting::default();
}

#[cfg(test)]
pub fn noted() -> usize {
    current().waiting.open.len()
}

/// Takes one look of a system. Before there is a session nothing could be sent, so
/// nothing is counted either: the programs are still there at the next look. Says
/// whether staff are told what the exam has just been left for.
#[must_use = "without a yes the leaving itself has to be told"]
pub fn look(app: Option<&tauri::AppHandle>, look: Look, other_account: bool) -> bool {
    let session = session_now().filter(|_| !crate::watchers_silenced());
    let mut current = current();
    // Said once by the system, perhaps before the session is there.
    current.waiting.other_account |= other_account;
    let Some(session) = session else {
        return false;
    };
    let mut events = current.of(session).look(look, now());
    events.extend(current.tell_waiting(now()));
    let left_for = current.watch.left_for();
    drop(current);
    // First of all: the page waits only a moment before it notes the leaving itself.
    if let (Some(app), Some(kind)) = (app, left_for) {
        use tauri::Emitter;
        let _ = app.emit("lockdown-event", serde_json::json!({ "kind": kind }));
    }
    send(app, events);
    left_for.is_some()
}

/// An event with the tail staff read, whoever wrote it. `ts`: when it happened.
pub fn with_tail(
    kind: &str,
    detail: &str,
    payload: serde_json::Value,
    ts: u64,
) -> (String, serde_json::Value) {
    let mut evidence = match payload {
        serde_json::Value::Object(evidence) => evidence,
        serde_json::Value::Null => serde_json::Map::new(),
        // The upload gives it the same name.
        other => serde_json::Map::from_iter([("payload".to_owned(), other)]),
    };
    let now = Now {
        unix_ms: ts,
        ..now()
    };
    let detail = complete(kind, detail, &mut evidence, now);
    (detail, evidence.into())
}

/// The answer of `scan_processes`.
#[derive(serde::Serialize)]
pub struct Scan {
    #[serde(flatten)]
    scan: ProcessScanResult,
    /// Those of `found` about which staff were told from here at least as clearly as the
    /// page does it. It leaves out its own row for them.
    recorded: Vec<String>,
}

impl Scan {
    pub fn new(scan: ProcessScanResult) -> Self {
        let recorded = current().recorded(session_now().as_ref(), &scan.found);
        Self { scan, recorded }
    }
}

/// The exam is over: closes what is still open. Call it while watchers may still record.
pub fn finish(app: Option<&tauri::AppHandle>) {
    let events = {
        let mut current = current();
        if current.session.is_none() || current.session != session_now() {
            return;
        }
        let mut events = current.tell_waiting(now());
        events.extend(current.watch.finish(now()));
        events
    };
    send(app, events);
}

/// A program the candidate was asked to close before the exam and that is still open.
#[derive(serde::Deserialize)]
pub struct StillOpen {
    key: String,
    /// As in `OpenProgram`.
    place: String,
    asked: Asked,
    tries: u32,
}

/// The program check of the setup is over; these are still open, or none. One note each
/// for staff, sent once the exam has begun.
#[tauri::command]
pub fn note_programs_still_open(programs: Vec<StillOpen>) {
    current().setup_noted(programs, now());
}

/// How long each check really looked in this exam, for the page's `check_coverage`.
#[tauri::command]
pub fn get_check_coverage() -> Vec<Coverage> {
    let current = current();
    match current.session {
        Some(_) => current.watch.coverage(now()),
        None => Vec::new(),
    }
}

/// Ask a listed program to quit, only after a click of the candidate. It is the ordinary
/// request, never by force: the program can ask about unsaved work or refuse. False
/// where that is not possible.
#[tauri::command]
pub async fn ask_program_to_close(key: String) -> bool {
    #[cfg(target_os = "macos")]
    return tauri::async_runtime::spawn_blocking(move || {
        platform_rs::macos::ask_program_to_quit(&key)
    })
    .await
    .unwrap_or(false);
    #[cfg(target_os = "windows")]
    return tauri::async_runtime::spawn_blocking(move || {
        platform_rs::windows::ask_program_to_close(&key)
    })
    .await
    .unwrap_or(false);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = key;
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str) -> SessionBinding {
        SessionBinding::new("https://exam.invalid", id).expect("a session")
    }

    fn open(key: &str) -> Look {
        let listed = by_key(key).expect("listed");
        Look {
            found: vec![Sighting::listed(listed, Place::Behind)],
            failed: vec![],
        }
    }

    fn at(secs: u64) -> Now {
        Now {
            unix_ms: secs * 1_000,
            from_server: false,
            steady_ms: secs * 1_000,
        }
    }

    fn chrome() -> Vec<StillOpen> {
        vec![StillOpen {
            key: "chrome".into(),
            place: "behind".into(),
            asked: Asked::AskedToClose,
            tries: 2,
        }]
    }

    #[test]
    fn a_note_from_the_setup_goes_to_the_exam_that_follows_and_to_no_other() {
        let mut current = Current::default();
        current.setup_noted(chrome(), at(1));
        let events = current.of(session("one")).look(open("chrome"), at(3));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].evidence["action"], "asked_to_close");
        assert!(current
            .of(session("one"))
            .look(open("chrome"), at(5))
            .is_empty());
        // The next exam starts from nothing.
        let events = current.of(session("two")).look(Look::default(), at(7));
        assert!(events.is_empty());
        assert!(current.of(session("two")).finish(at(9)).is_empty());
    }

    #[test]
    fn what_an_abandoned_setup_noted_reaches_nobody() {
        let abandoned = || {
            let mut current = Current::default();
            current.setup_noted(chrome(), at(1));
            let obs = by_key("obs").expect("listed");
            let obs = Sighting::listed(obs, Place::Unknown);
            current.waiting.closed.push(obs);
            current.waiting.other_account = true;
            current
        };
        let told = |mut current: Current| {
            let mut events = current.of(session("two")).look(Look::default(), at(60));
            events.extend(current.tell_waiting(at(60)));
            events.extend(current.of(session("two")).finish(at(62)));
            events.len()
        };
        // Without anything between them all three would be told.
        assert_eq!(told(abandoned()), 4);
        // The next setup finds nothing open, for the same person or another one.
        let mut current = abandoned();
        current.setup_noted(Vec::new(), at(50));
        assert_eq!(told(current), 0);
        // After an exam in the same run of the app it is no different.
        let mut current = abandoned();
        current.session = Some(session("one"));
        current.setup_noted(Vec::new(), at(50));
        assert_eq!(told(current), 0);
    }

    #[test]
    fn a_setup_for_the_same_exam_keeps_what_was_counted() {
        let mut current = Current::default();
        for secs in [0, 5, 10] {
            current.of(session("one")).look(Look::default(), at(secs));
        }
        current.of(session("one")).finish(at(10));
        current.setup_noted(chrome(), at(12));
        let events = current.of(session("one")).look(open("chrome"), at(15));
        assert_eq!(events.len(), 1);
        current.of(session("one")).look(open("chrome"), at(20));
        // The setup in between counts neither as looked nor as missed.
        let counted = &current.watch.coverage(at(20))[0];
        assert_eq!((counted.ran, counted.of), (15, 15));
    }

    #[test]
    fn a_program_the_app_closed_is_one_entry() {
        let mut current = Current::default();
        current.of(session("one"));
        let obs = Sighting::listed(by_key("obs").expect("listed"), Place::Unknown);
        current.waiting.closed.push(obs);
        let events = current.tell_waiting(at(1));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].kind, "program_open");
        assert_eq!(events[0].evidence["action"], "closed_by_app");
        assert_eq!(events[0].evidence["severity"], "info");
        assert!(current.tell_waiting(at(2)).is_empty());
    }

    #[test]
    fn the_page_leaves_out_what_staff_know_from_here_in_this_exam() {
        let found = ["Discord".to_string(), "TeamViewer".to_string()];
        let mut current = Current::default();
        let front = |key| Sighting::listed(by_key(key).expect("listed"), Place::Front);
        for secs in [1, 3, 5] {
            let look = Look {
                found: vec![
                    front("teamviewer"),
                    Sighting::listed(by_key("discord").expect("listed"), Place::Behind),
                ],
                failed: vec![],
            };
            current.of(session("one")).look(look, at(secs));
        }
        let recorded = current.recorded(Some(&session("one")), &found);
        assert_eq!(recorded, ["TeamViewer"]);
        assert!(current.recorded(Some(&session("two")), &found).is_empty());
        assert!(current.recorded(None, &found).is_empty());
        // One field beside those the page knows.
        let scan = ProcessScanResult {
            found: found.into(),
            clean: false,
            advisory: vec![],
            open: None,
        };
        let answer = serde_json::to_value(Scan { scan, recorded }).expect("JSON");
        assert_eq!(answer["recorded"], serde_json::json!(["TeamViewer"]));
        assert_eq!(answer["found"].as_array().map(Vec::len), Some(2));
        assert_eq!(answer["clean"], false);
    }

    #[test]
    fn an_older_event_gets_a_tail_and_one_of_the_page_keeps_its_own() {
        let old = serde_json::json!({ "source": "kiosk" });
        let (detail, payload) = with_tail("focus_loss", "chrome", old, 1_798_000_000_000);
        assert!(detail.starts_with("chrome [ams1 id="));
        assert_eq!(payload["at"], "2026-12-23T04:26:40Z");
        assert_eq!(payload["source"], "kiosk");
        let again = with_tail("focus_loss", &detail, payload.clone(), 1);
        assert_eq!(again, (detail, payload));
    }

    #[test]
    fn a_token_that_is_renewed_keeps_the_episode() {
        let mut current = Current::default();
        for secs in [1, 3] {
            current.of(session("one")).look(open("chrome"), at(secs));
        }
        let events = current.of(session("one")).finish(at(5));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].evidence["state"], "end");
    }
}
