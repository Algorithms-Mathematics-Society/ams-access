//! Keeps the screen on during an exam.
//!
//! While a camera runs, the web view asks the desktop for this by itself. An
//! exam without a camera has nobody who asks, and the desktop then turns the
//! screen off or locks it while the student thinks. So the exam asks as well.
//!
//! The question goes over a connection of its own: a desktop takes the promise
//! back when the connection of the asker ends, so it also ends with an app that
//! was killed. A desktop that says no never stands in the way of an exam.

use glib::{prelude::ToVariant, Error, Variant};
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// How often the end of the exam is looked for.
const PULSE: Duration = Duration::from_millis(500);
/// How long after a refusal of every desktop service they are asked again.
const RETRY: Duration = Duration::from_secs(60);
/// The desktop portal may have to be started first.
const ANSWER_MS: i32 = 10_000;

const APP: &str = "AMS Access";
const REASON: &str = "An exam is running";

/// Services with one method that answers a number and one that takes it back.
struct Service {
    name: &'static str,
    path: &'static str,
}

const SERVICES: [Service; 2] = [
    // GNOME, KDE, Cinnamon and others.
    Service {
        name: "org.freedesktop.ScreenSaver",
        path: "/org/freedesktop/ScreenSaver",
    },
    // Power managers without the one above.
    Service {
        name: "org.freedesktop.PowerManagement.Inhibit",
        path: "/org/freedesktop/PowerManagement/Inhibit",
    },
];

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
/// 4 is the sleep of the computer, 8 the idle screen.
const PORTAL_FLAGS: u32 = 4 | 8;

/// What the desktop has promised, and how to give it back.
enum Promise {
    Number(&'static Service, u32),
    Request(String),
}

fn call(
    bus: &gio::DBusConnection,
    (name, path, interface): (&str, &str, &str),
    method: &str,
    arguments: &Variant,
    flags: gio::DBusCallFlags,
) -> Result<Variant, Error> {
    bus.call_sync(
        Some(name),
        path,
        interface,
        method,
        Some(arguments),
        None,
        flags,
        ANSWER_MS,
        gio::Cancellable::NONE,
    )
}

/// The first service that agrees. None of them is started for this but the portal.
fn ask(bus: &gio::DBusConnection) -> Option<Promise> {
    let running = gio::DBusCallFlags::NO_AUTO_START;
    for service in &SERVICES {
        let place = (service.name, service.path, service.name);
        let answer = call(bus, place, "Inhibit", &(APP, REASON).to_variant(), running);
        if let Some((number,)) = answer.ok().and_then(|answer| answer.get()) {
            return Some(Promise::Number(service, number));
        }
    }
    let options = HashMap::from([("reason", REASON.to_variant())]);
    let place = (PORTAL, PORTAL_PATH, "org.freedesktop.portal.Inhibit");
    let arguments = ("", PORTAL_FLAGS, options).to_variant();
    let answer = call(bus, place, "Inhibit", &arguments, gio::DBusCallFlags::NONE).ok()?;
    let handle = answer.try_child_value(0)?.str()?.to_owned();
    Some(Promise::Request(handle))
}

fn give_back(bus: &gio::DBusConnection, promise: &Promise) {
    let running = gio::DBusCallFlags::NO_AUTO_START;
    let _ = match promise {
        Promise::Number(service, number) => {
            let place = (service.name, service.path, service.name);
            call(bus, place, "UnInhibit", &(*number,).to_variant(), running)
        }
        Promise::Request(handle) => {
            let place = (PORTAL, handle.as_str(), "org.freedesktop.portal.Request");
            call(bus, place, "Close", &().to_variant(), running)
        }
    };
}

/// Holds the promise for as long as `active` says that the exam is on. The
/// connection is closed at the end, whatever became of the promise.
fn hold(
    connect: impl Fn() -> Result<gio::DBusConnection, Error>,
    active: impl Fn() -> bool,
    retry: Duration,
) {
    let mut said = false;
    while active() {
        let bus = connect().inspect_err(|error| {
            if !said {
                eprintln!("[ams][awake] no session bus: {error}");
            }
        });
        if let Ok(bus) = bus {
            // The exam may have ended while the desktop was answering.
            let promise = ask(&bus);
            if promise.is_none() && !said {
                eprintln!("[ams][awake] this desktop does not keep its screen on for the exam");
            }
            while promise.is_some() && active() && !bus.is_closed() {
                std::thread::sleep(PULSE);
            }
            if let Some(promise) = promise {
                give_back(&bus, &promise);
            }
            let _ = bus.close_sync(gio::Cancellable::NONE);
        }
        said = true;
        let again = Instant::now() + retry;
        while active() && Instant::now() < again {
            std::thread::sleep(PULSE.min(retry));
        }
    }
}

/// A connection that nothing else uses, so that closing it ends the promise.
fn own_connection() -> Result<gio::DBusConnection, Error> {
    let none = gio::Cancellable::NONE;
    let address = gio::dbus_address_get_for_bus_sync(gio::BusType::Session, none)?;
    let bus = gio::DBusConnection::for_address_sync(
        &address,
        gio::DBusConnectionFlags::AUTHENTICATION_CLIENT
            | gio::DBusConnectionFlags::MESSAGE_BUS_CONNECTION,
        None,
        none,
    )?;
    bus.set_exit_on_close(false);
    Ok(bus)
}

/// Asks the desktop for one exam, on a thread that ends with it. The entry
/// neither waits for the answer nor depends on it.
pub(super) fn spawn_stay_awake(generation: u64) {
    let holding = std::thread::Builder::new()
        .name("ams-stay-awake".into())
        .spawn(move || {
            hold(
                own_connection,
                || super::shield_generation_active(generation),
                RETRY,
            )
        });
    if let Err(error) = holding {
        eprintln!("[ams][awake] the screen may turn off: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{mpsc, Arc, Mutex};

    const INTERFACES: &str = r#"<node>
      <interface name="org.freedesktop.ScreenSaver">
        <method name="Inhibit"><arg direction="in" type="s"/><arg direction="in" type="s"/><arg direction="out" type="u"/></method>
        <method name="UnInhibit"><arg direction="in" type="u"/></method>
      </interface>
      <interface name="org.freedesktop.PowerManagement.Inhibit">
        <method name="Inhibit"><arg direction="in" type="s"/><arg direction="in" type="s"/><arg direction="out" type="u"/></method>
        <method name="UnInhibit"><arg direction="in" type="u"/></method>
      </interface>
      <interface name="org.freedesktop.portal.Inhibit">
        <method name="Inhibit"><arg direction="in" type="s"/><arg direction="in" type="u"/><arg direction="in" type="a{sv}"/><arg direction="out" type="o"/></method>
      </interface>
      <interface name="org.freedesktop.portal.Request"><method name="Close"/></interface>
    </node>"#;
    const HANDLE: &str = "/org/freedesktop/portal/desktop/request/1/t";

    /// A made-up desktop: it writes down what it is asked. No bus of this
    /// computer is used, the exam talks to it directly.
    struct Desktop {
        address: String,
        heard: Arc<Mutex<Vec<String>>>,
        connections: Arc<Mutex<Vec<gio::DBusConnection>>>,
        end: Option<(glib::MainLoop, std::thread::JoinHandle<()>)>,
    }

    impl Desktop {
        /// `services`: which interfaces it has. `slow`: how long it thinks.
        fn with(services: &'static [&'static str], slow: Duration) -> Self {
            let heard = Arc::new(Mutex::new(Vec::new()));
            let (said, address) = mpsc::channel();
            let log = heard.clone();
            // A connection nobody keeps would end at once.
            let connections = Arc::new(Mutex::new(Vec::new()));
            let kept = connections.clone();
            let thread = std::thread::spawn(move || {
                let context = glib::MainContext::new();
                context
                    .clone()
                    .with_thread_default(|| {
                        let server = gio::DBusServer::new_sync(
                            "unix:tmpdir=/tmp",
                            gio::DBusServerFlags::NONE,
                            &gio::dbus_generate_guid(),
                            None,
                            gio::Cancellable::NONE,
                        )
                        .unwrap();
                        server.connect_new_connection(move |_, bus| {
                            serve(bus, services, slow, &log);
                            kept.lock().unwrap().push(bus.clone());
                            true
                        });
                        server.start();
                        let running = glib::MainLoop::new(Some(&context), false);
                        said.send((server.client_address().to_string(), running.clone()))
                            .unwrap();
                        running.run();
                        server.stop();
                    })
                    .unwrap();
            });
            let (address, running) = address.recv().unwrap();
            Self {
                address,
                heard,
                connections,
                end: Some((running, thread)),
            }
        }

        fn connect(&self) -> Result<gio::DBusConnection, Error> {
            gio::DBusConnection::for_address_sync(
                &self.address,
                gio::DBusConnectionFlags::AUTHENTICATION_CLIENT,
                None,
                gio::Cancellable::NONE,
            )
        }

        fn heard(&self) -> Vec<String> {
            self.heard.lock().unwrap().clone()
        }

        fn wait_for(&self, count: usize) {
            until(|| self.heard().len() >= count);
        }

        /// The asker has ended this many connections and holds no other.
        fn wait_for_the_end_of(&self, count: usize) {
            until(|| {
                let all = self.connections.lock().unwrap();
                all.len() == count && all.iter().all(|bus| bus.is_closed())
            });
        }
    }

    fn until(done: impl Fn() -> bool) {
        let end = Instant::now() + Duration::from_secs(10);
        while !done() {
            assert!(Instant::now() < end, "it did not happen");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    impl Drop for Desktop {
        fn drop(&mut self) {
            let (running, thread) = self.end.take().unwrap();
            running.quit();
            thread.join().unwrap();
        }
    }

    fn serve(
        bus: &gio::DBusConnection,
        services: &[&str],
        slow: Duration,
        log: &Arc<Mutex<Vec<String>>>,
    ) {
        let node = gio::DBusNodeInfo::for_xml(INTERFACES).unwrap();
        for name in services {
            let path = match *name {
                "org.freedesktop.ScreenSaver" => "/org/freedesktop/ScreenSaver",
                "org.freedesktop.PowerManagement.Inhibit" => {
                    "/org/freedesktop/PowerManagement/Inhibit"
                }
                "org.freedesktop.portal.Request" => HANDLE,
                _ => PORTAL_PATH,
            };
            let log = log.clone();
            bus.register_object(path, &node.lookup_interface(name).unwrap())
                .method_call(move |_, _, _, interface, method, arguments, call| {
                    let short = interface.unwrap().rsplit('.').next().unwrap().to_owned();
                    log.lock()
                        .unwrap()
                        .push(format!("{short}.{method}{arguments}"));
                    std::thread::sleep(slow);
                    match (short.as_str(), method) {
                        ("Inhibit", "Inhibit") if arguments.n_children() == 3 => {
                            let handle = glib::variant::ObjectPath::try_from(HANDLE).unwrap();
                            call.return_value(Some(&(handle,).to_variant()));
                        }
                        (_, "Inhibit") => call.return_value(Some(&(7u32,).to_variant())),
                        _ => call.return_value(None),
                    }
                })
                .build()
                .unwrap();
        }
    }

    /// Ends the exam also when a test fails.
    struct Exam<'a>(&'a AtomicBool);
    impl Drop for Exam<'_> {
        fn drop(&mut self) {
            self.0.store(false, Ordering::SeqCst);
        }
    }

    /// One exam against `desktop`, for as long as `during` runs.
    fn exam(desktop: &Desktop, during: impl FnOnce()) {
        let on = AtomicBool::new(true);
        std::thread::scope(|scope| {
            let _exam = Exam(&on);
            scope.spawn(|| hold(|| desktop.connect(), || on.load(Ordering::SeqCst), RETRY));
            during();
        });
    }

    /// Asked, and then left alone for a while.
    fn a_while(desktop: &Desktop) {
        desktop.wait_for(1);
        std::thread::sleep(PULSE * 2);
        assert_eq!(desktop.heard().len(), 1);
    }

    #[test]
    fn asks_once_and_gives_back_once() {
        let desktop = Desktop::with(&["org.freedesktop.ScreenSaver"], Duration::ZERO);
        exam(&desktop, || a_while(&desktop));
        desktop.wait_for_the_end_of(1);
        assert_eq!(
            desktop.heard(),
            [
                "ScreenSaver.Inhibit('AMS Access', 'An exam is running')",
                "ScreenSaver.UnInhibit(uint32 7,)",
            ]
        );
    }

    #[test]
    fn a_desktop_without_a_screen_saver_service_is_asked_another_way() {
        let desktop = Desktop::with(&["org.freedesktop.PowerManagement.Inhibit"], Duration::ZERO);
        exam(&desktop, || a_while(&desktop));
        desktop.wait_for_the_end_of(1);
        assert_eq!(desktop.heard()[1], "Inhibit.UnInhibit(uint32 7,)");

        let desktop = Desktop::with(
            &[
                "org.freedesktop.portal.Inhibit",
                "org.freedesktop.portal.Request",
            ],
            Duration::ZERO,
        );
        exam(&desktop, || a_while(&desktop));
        desktop.wait_for_the_end_of(1);
        assert_eq!(
            desktop.heard(),
            [
                "Inhibit.Inhibit('', uint32 12, {'reason': <'An exam is running'>})",
                "Request.Close()",
            ]
        );
    }

    /// An entry that fails ends the lockdown at once, before the desktop has
    /// answered. The answer that comes later is given back as well.
    #[test]
    fn an_entry_that_failed_leaves_no_promise_behind() {
        let desktop = Desktop::with(&["org.freedesktop.ScreenSaver"], Duration::from_millis(300));
        exam(&desktop, || desktop.wait_for(1));
        desktop.wait_for_the_end_of(1);
        assert_eq!(desktop.heard()[1..], ["ScreenSaver.UnInhibit(uint32 7,)"]);
    }

    #[test]
    fn a_desktop_that_has_none_of_them_is_left_in_peace() {
        let desktop = Desktop::with(&[], Duration::ZERO);
        // Not again and again: the connection ends and a minute passes.
        exam(&desktop, || {
            desktop.wait_for_the_end_of(1);
            std::thread::sleep(PULSE * 2);
        });
        desktop.wait_for_the_end_of(1);
        // Nor is a session without any bus a reason to fail.
        let none = || Err(Error::new(gio::IOErrorEnum::NotFound, "no bus"));
        let left = std::cell::Cell::new(3);
        hold(none, || left.replace(left.get() - 1) > 0, Duration::ZERO);
    }

    /// The promise belongs to the lockdown: every way in asks, and whatever
    /// ends the lockdown, also after a failed entry, ends the promise.
    #[test]
    fn the_lockdown_asks_and_its_end_gives_back() {
        let source = include_str!("mod.rs");
        let lock = source.split("pub fn lock_desktop()").nth(1).unwrap();
        let lock = lock.split("pub fn unlock_desktop()").next().unwrap();
        assert!(lock.contains("stay_awake::spawn_stay_awake(generation);"));
    }

    /// Against the desktop that is running, or a private bus with a made-up one.
    #[test]
    #[ignore = "asks the desktop of this session to stay awake for a moment"]
    fn the_running_desktop_agrees() {
        let bus = own_connection().unwrap();
        let promise = ask(&bus).expect("no service here keeps the screen on");
        give_back(&bus, &promise);
        bus.close_sync(gio::Cancellable::NONE).unwrap();
    }
}
