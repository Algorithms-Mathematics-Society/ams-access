//! Which programs, windows and leavings staff are told about in this session. Each system
//! looks and hands over what it found; what is worth an entry is decided in
//! `platform_rs::program_watch` and `platform_rs::leaving`, the same for all of them.

use crate::event_store::SessionBinding;
use core_rs::exam::ProcessScanResult;
use platform_rs::leaving::{changes, steady_ms, Looked, Record, Word};
use platform_rs::program_watch::event::{complete, Now};
use platform_rs::program_watch::list::{by_key, System};
use platform_rs::program_watch::{Asked, Coverage, Event, Look, Place, Sighting};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

/// The record of one exam, and what waits for its next look.
#[derive(Default)]
struct Current {
    session: Option<SessionBinding>,
    /// The last exam that knows from which app it is. Never forgotten in this run.
    announced: Option<SessionBinding>,
    record: Record,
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
    /// Whether this run of the app has not been announced to this exam yet.
    fn is_new_to(&mut self, exam: &SessionBinding) -> bool {
        let new = self.announced.as_ref() != Some(exam);
        self.announced = Some(exam.clone());
        new
    }

    /// The watch for this session, with what the setup before it noted. What another
    /// session has seen does not belong to it.
    fn of(&mut self, session: SessionBinding, now: Now) -> &mut Record {
        if self.session.as_ref() != Some(&session) {
            self.record.start_anew(now.steady_ms);
        }
        self.session = Some(session);
        for (program, asked, tries, at) in self.waiting.open.drain(..) {
            self.record.watch.goes_on_with(program, asked, tries, at);
        }
        &mut self.record
    }

    fn tell_waiting(&mut self, now: Now) -> Vec<Event> {
        let watch = &mut self.record.watch;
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
                self.record.watch.told_with_weight(System::HERE, found)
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
    Now {
        unix_ms: crate::unix_ts_ms(),
        from_server: false,
        steady_ms: steady_ms(Instant::now()),
    }
}

fn send(app: Option<&tauri::AppHandle>, events: Vec<Event>) {
    for event in events {
        let evidence = serde_json::Value::Object(event.evidence);
        crate::record_proctoring_event(app, event.kind, &event.detail, evidence);
    }
}

/// Tells the page about the leavings that are known here, so that it writes none of them.
/// `ago`: how long before now, because the page has another clock.
fn say(app: Option<&tauri::AppHandle>, words: Vec<Word>) {
    use tauri::Emitter;
    let now = steady_ms(Instant::now());
    let Some(app) = app else { return };
    for word in words {
        let word = match word {
            Word::Left { leaving, since, at } => serde_json::json!({
                "kind": "exam_left",
                "leaving": leaving,
                "since_ms_ago": now.saturating_sub(since),
                "ms_ago": now.saturating_sub(at),
            }),
            Word::Written { leaving } => {
                serde_json::json!({ "kind": "exam_left_written", "leaving": leaving })
            }
            // The page shows it to the candidate. On the other systems it never did.
            Word::Back { ms, locked } if cfg!(windows) => serde_json::json!({
                "kind": "focus_resumed",
                "detail": format!("away {}s", ms / 1_000),
                "duration_ms": ms,
                "ever_locked": locked,
            }),
            Word::Back { .. } => continue,
        };
        let _ = app.emit("lockdown-event", word);
    }
}

/// Once per run of the app and exam, before anything else is told: whatever an earlier run
/// has begun gets no end any more, and the server and the website count on hearing that.
fn announce(app: Option<&tauri::AppHandle>, session: &SessionBinding) {
    if !current().is_new_to(session) {
        return;
    }
    let mut evidence = serde_json::json!({
        "severity": "info",
        "version": app.map(|app| app.package_info().version.to_string()),
        "os": std::env::consts::OS,
    });
    #[cfg(target_os = "linux")]
    {
        let display = platform_rs::linux::detect_display_server();
        let display = display.split('/').next().unwrap_or_default();
        evidence["display"] = display.into();
        evidence["os_version"] = std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|text| linux_name(&text))
            .into();
    }
    #[cfg(not(target_os = "linux"))]
    {
        evidence["os_version"] = platform_rs::system::system_version().into();
    }
    let sentence = "The exam app was started for this exam.";
    crate::record_proctoring_event(app, "exam_app_started", sentence, evidence);
}

/// "Ubuntu 24.04.3 LTS" from what `/etc/os-release` says.
#[cfg(target_os = "linux")]
fn linux_name(text: &str) -> Option<String> {
    let value = text
        .lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))?;
    let name = value.trim().trim_matches('"').trim();
    (!name.is_empty()).then(|| name.to_owned())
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

/// Who gets what is found now. None before there is a session and after the exam.
fn recording() -> Option<SessionBinding> {
    session_now().filter(|_| !crate::watchers_silenced())
}

/// Takes one look of a system. `about`: see `Looked`. Before there is a session nothing
/// could be sent, so nothing is counted either: the programs are still there at the next
/// look. Says how soon the record needs another one.
pub fn look(
    app: Option<&tauri::AppHandle>,
    look: Look,
    other_account: bool,
    began: Instant,
    about: Option<u64>,
) -> Option<Duration> {
    if let Some(session) = recording() {
        announce(app, &session);
    }
    let mut current = current();
    let session = recording();
    // Said once by the system, perhaps before the session is there.
    current.waiting.other_account |= other_account;
    let looked = Looked {
        look,
        began: steady_ms(began),
        about,
    };
    let (mut events, wants) = current.of(session?, now()).look(changes(), looked, now());
    events.extend(current.tell_waiting(now()));
    tell(app, &mut current, events);
    wants
}

/// Still under the lock, so that no other thread sends the end before the start. Neither
/// waits for anybody.
fn tell(app: Option<&tauri::AppHandle>, current: &mut Current, events: Vec<Event>) {
    say(app, current.record.words());
    send(app, events);
}

/// Takes what the systems have said about leaving the exam, and writes what is due.
fn catch_up(app: Option<&tauri::AppHandle>) {
    let mut current = current();
    match recording() {
        Some(session) => {
            let events = current.of(session, now()).catch_up(changes(), now());
            tell(app, &mut current, events);
        }
        None => {
            let _nobody_gets_it = current.record.catch_up(changes(), now());
            current.record.start_anew(now().steady_ms);
            current.record.words();
        }
    }
}

/// Writes down the leavings for as long as the app runs, on a thread of its own: the one
/// that brings the exam back does not wait for it.
pub fn record_leavings(app: tauri::AppHandle) {
    const NOTHING_DUE: Duration = Duration::from_secs(60);
    /// Whatever is due, this thread rests in between. Something new wakes it at once.
    const SHORTEST: Duration = Duration::from_millis(20);
    let write = move || loop {
        let next = current().record.next();
        let pause = next.map_or(NOTHING_DUE, |next| {
            Duration::from_millis(next.saturating_sub(now().steady_ms))
        });
        changes().wait(pause.clamp(SHORTEST, NOTHING_DUE));
        let work = std::panic::AssertUnwindSafe(|| catch_up(Some(&app)));
        let _ = std::panic::catch_unwind(work);
    };
    let name = "ams-leavings".to_owned();
    if let Err(error) = std::thread::Builder::new().name(name).spawn(write) {
        // Each look at the windows still writes them.
        eprintln!("AMS Access: the leavings are written late: {error}");
    }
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
    {
        let mut current = current();
        if current.session.is_none() || current.session != session_now() {
            return;
        }
        let mut events = current.tell_waiting(now());
        events.extend(current.record.finish(changes(), now()));
        tell(app, &mut current, events);
    }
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
        Some(_) => current.record.watch.coverage(now()),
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
    use platform_rs::leaving::{Change, Feed, Why};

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

    fn look(current: &mut Current, exam: &str, look: Look, now: Now) -> Vec<Event> {
        let looked = Looked {
            look,
            began: now.steady_ms,
            about: None,
        };
        let record = current.of(session(exam), now);
        record.look(&Feed::new(), looked, now).0
    }

    fn finish(current: &mut Current, exam: &str, now: Now) -> Vec<Event> {
        current.of(session(exam), now).finish(&Feed::new(), now)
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
        let events = look(&mut current, "one", open("chrome"), at(3));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].evidence["action"], "asked_to_close");
        assert!(look(&mut current, "one", open("chrome"), at(5)).is_empty());
        // The next exam starts from nothing.
        let events = look(&mut current, "two", Look::default(), at(7));
        assert!(events.is_empty());
        assert!(finish(&mut current, "two", at(9)).is_empty());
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
            let mut events = look(&mut current, "two", Look::default(), at(60));
            events.extend(current.tell_waiting(at(60)));
            events.extend(finish(&mut current, "two", at(62)));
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
            look(&mut current, "one", Look::default(), at(secs));
        }
        finish(&mut current, "one", at(10));
        current.setup_noted(chrome(), at(12));
        let events = look(&mut current, "one", open("chrome"), at(15));
        assert_eq!(events.len(), 1);
        look(&mut current, "one", open("chrome"), at(20));
        // The setup in between counts neither as looked nor as missed.
        let counted = &current.record.watch.coverage(at(20))[0];
        assert_eq!((counted.ran, counted.of), (15, 15));
    }

    #[test]
    fn a_program_the_app_closed_is_one_entry() {
        let mut current = Current::default();
        current.of(session("one"), at(0));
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
            let seen = Look {
                found: vec![
                    front("teamviewer"),
                    Sighting::listed(by_key("discord").expect("listed"), Place::Behind),
                ],
                failed: vec![],
            };
            look(&mut current, "one", seen, at(secs));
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
            look(&mut current, "one", open("chrome"), at(secs));
        }
        let events = finish(&mut current, "one", at(5));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].evidence["state"], "end");
    }

    #[test]
    fn an_exam_hears_once_from_which_app_it_is() {
        let mut current = Current::default();
        assert!(current.is_new_to(&session("one")));
        assert!(!current.is_new_to(&session("one")));
        current.waiting = Waiting::default();
        assert!(!current.is_new_to(&session("one")), "also after signing in");
        assert!(current.is_new_to(&session("two")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_name_of_a_linux_is_read() {
        let text = "NAME=\"Ubuntu\"\nPRETTY_NAME=\"Ubuntu 24.04.3 LTS\"\nID=ubuntu\n";
        assert_eq!(linux_name(text).as_deref(), Some("Ubuntu 24.04.3 LTS"));
        assert_eq!(linux_name("PRETTY_NAME=\"\"\n"), None);
        assert_eq!(linux_name("ID=arch\n"), None);
    }

    #[test]
    fn a_leaving_before_there_is_an_exam_is_nobodys_and_an_open_one_is_told() {
        let changes = Feed::new();
        let left = |at| Change::Left {
            since: at,
            at,
            why: Why::Program,
            name: None,
        };
        let mut current = Current::default();
        changes.push(left(1_000));
        changes.push(Change::Back { at: 2_000 });
        changes.push(left(3_000));
        // Nobody records yet.
        current.record.catch_up(&changes, at(4));
        current.record.start_anew(4_000);
        current.record.words();
        let record = current.of(session("one"), at(5));
        let mut events = record.catch_up(&changes, at(60));
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0].kind, "focus_loss");
        assert_eq!(events[0].evidence["state"], "start");
        changes.push(Change::Back { at: 61_000 });
        events = record.catch_up(&changes, at(62));
        assert_eq!(events.len(), 1, "{events:?}");
        assert_eq!(events[0].kind, "focus_resumed");
    }
}
