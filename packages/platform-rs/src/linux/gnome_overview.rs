//! Closes the GNOME overview during an exam.
//!
//! The keys that open it are switched off in the settings. For the swipe with
//! three or four fingers GNOME has no setting: the shell always follows it, and
//! from the overview every other window is one click away. So the overview is
//! closed whenever it opens. The touchpad itself is never touched.
//!
//! GNOME Shell offers `OverviewActive` on the session bus for reading and for
//! writing. While the fingers are still down it does not close, so it is asked
//! again until it has. On other desktops nobody owns the name and the watch ends.

use gio::DBusError;
use glib::{prelude::ToVariant, Error, MainContext, Variant};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{cell::Cell, collections::HashMap, rc::Rc, time::Duration};

const NAME: &str = "org.gnome.Shell";
const PATH: &str = "/org/gnome/Shell";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
const ACTIVE: &str = "OverviewActive";
/// How often an open overview is asked to close.
const RETRY: Duration = Duration::from_millis(100);
/// How often the end of the exam is looked for.
const PULSE: Duration = Duration::from_millis(500);
/// A shell that is busy with its animation answers late.
const ANSWER_MS: i32 = 1_000;

/// Whether the desktop is GNOME Shell. Known once an exam has begun.
static ANSWERS: AtomicBool = AtomicBool::new(false);

pub fn gnome_shell_answers() -> bool {
    ANSWERS.load(Ordering::Relaxed)
}

fn ask(bus: &gio::DBusConnection, method: &str, arguments: &Variant) -> Result<Variant, Error> {
    bus.call_sync(
        Some(NAME),
        PATH,
        PROPERTIES,
        method,
        Some(arguments),
        None,
        // The shell is running or it is not. It must never be started for this.
        gio::DBusCallFlags::NO_AUTO_START,
        ANSWER_MS,
        gio::Cancellable::NONE,
    )
}

fn is_open(bus: &gio::DBusConnection) -> Result<bool, Error> {
    let answer = ask(bus, "Get", &(NAME, ACTIVE).to_variant())?;
    let value = answer.child_value(0).as_variant();
    let value = value.and_then(|value| value.get());
    value.ok_or_else(|| Error::new(DBusError::InvalidArgs, "not a yes or no"))
}

fn close(bus: &gio::DBusConnection) {
    let _ = ask(bus, "Set", &(NAME, ACTIVE, false.to_variant()).to_variant());
}

/// Whether a `PropertiesChanged` signal says that the overview has opened.
fn says_open(signal: &Variant) -> bool {
    signal
        .get::<(String, HashMap<String, Variant>, Vec<String>)>()
        .and_then(|(_, changed, _)| changed.get(ACTIVE)?.get())
        .unwrap_or(false)
}

/// What an answer to "is it open" means.
#[derive(Debug, PartialEq)]
enum Answer {
    Open,
    Closed,
    /// Nobody on this bus has such an overview.
    NotGnome,
    /// A shell that is busy answers late, or not at all this time.
    Unknown,
}

fn meaning(answer: &Result<bool, Error>) -> Answer {
    match answer {
        Ok(true) => Answer::Open,
        Ok(false) => Answer::Closed,
        Err(error) => match error.kind() {
            Some(
                DBusError::ServiceUnknown
                | DBusError::NameHasNoOwner
                | DBusError::UnknownObject
                | DBusError::UnknownInterface
                | DBusError::UnknownMethod
                | DBusError::UnknownProperty
                | DBusError::InvalidArgs,
            ) => Answer::NotGnome,
            _ => Answer::Unknown,
        },
    }
}

/// Closes the overview for as long as `active` says that the exam is on.
fn watch(bus: &gio::DBusConnection, active: impl Fn() -> bool) {
    // Signals of the bus arrive on this thread, in a loop of its own.
    let context = MainContext::new();
    let _ = context.with_thread_default(|| {
        // Until the shell says that it is closed: it may be open already.
        let look = Rc::new(Cell::new(true));
        let heard = look.clone();
        let _subscription = bus.subscribe_to_signal(
            Some(NAME),
            Some(PROPERTIES),
            Some("PropertiesChanged"),
            Some(PATH),
            Some(NAME),
            gio::DBusSignalFlags::NONE,
            move |signal| {
                if says_open(signal.parameters) {
                    heard.set(true);
                }
            },
        );
        let mut is_gnome = false;
        while active() {
            let answer = look.get().then(|| meaning(&is_open(bus)));
            match answer {
                Some(Answer::Open) => close(bus),
                Some(Answer::Closed) => look.set(false),
                // Later in the exam it is a shell that starts again.
                Some(Answer::NotGnome) if !is_gnome => return,
                _ => {}
            }
            is_gnome |= matches!(answer, Some(Answer::Open | Answer::Closed));
            ANSWERS.store(is_gnome, Ordering::Relaxed);
            let soon = answer == Some(Answer::Open);
            wait(&context, if soon { RETRY } else { PULSE });
        }
    });
}

/// Until something happens on the bus, but no longer than `time`.
fn wait(context: &MainContext, time: Duration) {
    let alarm = glib::timeout_source_new(time, None, glib::Priority::DEFAULT, || {
        glib::ControlFlow::Break
    });
    alarm.attach(Some(context));
    context.iteration(true);
    alarm.destroy();
}

/// Starts the watch of one exam, on a thread that ends with it.
pub(super) fn spawn_overview_guard(generation: u64) {
    let watching = std::thread::Builder::new()
        .name("ams-overview-guard".into())
        .spawn(
            move || match gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) {
                Ok(bus) => watch(&bus, || super::shield_generation_active(generation)),
                Err(error) => eprintln!("[ams][overview] no session bus: {error}"),
            },
        );
    if let Err(error) = watching {
        eprintln!("[ams][overview] the guard did not start: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn changed(name: &str, value: Variant) -> Variant {
        let properties = glib::VariantDict::new(None);
        properties.insert_value(name, &value);
        (NAME, properties, Vec::<String>::new()).to_variant()
    }

    #[test]
    fn only_an_overview_that_opens_is_a_reason_to_act() {
        assert!(says_open(&changed(ACTIVE, true.to_variant())));
        assert!(!says_open(&changed(ACTIVE, false.to_variant())));
        assert!(!says_open(&changed(ACTIVE, "true".to_variant())));
        assert!(!says_open(&changed("Mode", true.to_variant())));
        assert!(!says_open(&().to_variant()));
        assert!(!says_open(&("a", 1).to_variant()));
    }

    #[test]
    fn a_late_answer_does_not_end_the_watch() {
        let failed = |kind: DBusError| meaning(&Err(Error::new(kind, "")));
        for late in [DBusError::Timeout, DBusError::NoReply, DBusError::TimedOut] {
            assert_eq!(failed(late), Answer::Unknown);
        }
        let io = Error::new(gio::IOErrorEnum::TimedOut, "");
        assert_eq!(meaning(&Err(io)), Answer::Unknown);
        for other in [DBusError::ServiceUnknown, DBusError::UnknownProperty] {
            assert_eq!(failed(other), Answer::NotGnome);
        }
        assert_eq!(meaning(&Ok(true)), Answer::Open);
        assert_eq!(meaning(&Ok(false)), Answer::Closed);
    }

    /// Against a GNOME Shell without a screen, see `scripts/system-tests/gnome-overview`.
    #[test]
    #[ignore = "needs a GNOME Shell of its own on the session bus"]
    fn closes_the_overview_of_the_running_shell() {
        let bus = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).unwrap();
        assert!(is_open(&bus).is_ok(), "no GNOME Shell here");
        let end = std::time::Instant::now() + Duration::from_secs(20);
        watch(&bus, || std::time::Instant::now() < end);
        assert_eq!(meaning(&is_open(&bus)), Answer::Closed);
    }
}
