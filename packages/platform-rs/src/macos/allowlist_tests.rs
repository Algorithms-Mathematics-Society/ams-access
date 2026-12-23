//! `allowlist.rs` with a helper that only writes down what it is asked. The start
//! of a lockdown, the page that gives up on it and the follower run at the same
//! time, so their order is tried here on every host.
#![allow(dead_code)]

mod allowlist;
mod network_record;
/// The real one asks macOS.
mod nat64 {
    pub fn with_nat64(relays: &[String]) -> Vec<String> {
        relays.to_vec()
    }
}

use super::macos_dns_servers_tests as dns_servers;
use allowlist::{enable_and_follow, keep_trying, refresh};
use network_record::Found;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[derive(Default)]
struct Helper {
    in_force: bool,
    refuses: bool,
    /// Loading takes until this is taken back.
    slow: bool,
    loading: bool,
    lifts: u32,
    /// What looks answer, the first one first. Without any, all is well.
    looks: Vec<Found>,
    record: Vec<String>,
}

static HELPER: Mutex<Option<Helper>> = Mutex::new(None);

struct Access(MutexGuard<'static, Option<Helper>>);

impl std::ops::Deref for Access {
    type Target = Helper;
    fn deref(&self) -> &Helper {
        self.0.as_ref().unwrap()
    }
}
impl std::ops::DerefMut for Access {
    fn deref_mut(&mut self) -> &mut Helper {
        self.0.as_mut().unwrap()
    }
}

fn helper() -> Access {
    let mut helper = HELPER.lock().unwrap();
    helper.get_or_insert_with(Helper::default);
    Access(helper)
}

fn enable_network_lockdown(_: &[String], _: &[String], _: &[String]) -> Result<(), String> {
    helper().loading = true;
    wait_until(|| !helper().slow);
    let mut helper = helper();
    helper.loading = false;
    if helper.refuses {
        return Err("no answer".into());
    }
    helper.in_force = true;
    Ok(())
}

fn lift_network_lockdown() -> Result<(), String> {
    let mut helper = helper();
    helper.lifts += 1;
    helper.in_force = false;
    Ok(())
}

fn look_at_network_lockdown() -> Found {
    let mut helper = helper();
    if helper.looks.is_empty() {
        Found::Fine
    } else {
        helper.looks.remove(0)
    }
}

fn network_helper_outdated() -> bool {
    false
}

fn emit_lockdown_event(kind: &str, _: &str) {
    helper().record.push(kind.into());
}

fn emit_lockdown_notice(kind: &str, _: &str) {
    helper().record.push(kind.into());
}

fn wait_until(done: impl Fn() -> bool) {
    let began = Instant::now();
    while !done() {
        assert!(began.elapsed() < Duration::from_secs(8), "never happened");
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn start() -> Result<(), String> {
    let addresses = |domains: &[String]| Ok(domains.to_vec());
    enable_and_follow(&["192.0.2.10".to_string()], &[], addresses)
}

fn begin(helper_is: Helper) {
    allowlist::forget();
    // A turn of the follower for the exam before may still be under way.
    std::thread::sleep(Duration::from_millis(100));
    *HELPER.lock().unwrap() = Some(helper_is);
}

/// More turns than the follower needs to say everything it has to say.
fn some_turns() {
    for _ in 0..4 {
        refresh(true);
    }
}

// One test: the lockdown of a process is one, and so is its follower.
#[test]
fn rules_are_in_force_and_followed_or_lifted_and_tried_again() {
    const HOLDS: &str = "network_lockdown_restored";

    // The page gives up while the start is at the helper, and once more when the
    // start has ended. The rules stay, and the record says once that they hold.
    begin(Helper {
        slow: true,
        ..Helper::default()
    });
    let starting = std::thread::spawn(start);
    wait_until(|| helper().loading);
    let giving_up = std::thread::spawn(keep_trying);
    std::thread::sleep(Duration::from_millis(50));
    helper().slow = false;
    assert_eq!(starting.join().unwrap(), Ok(()));
    giving_up.join().unwrap().unwrap();
    keep_trying().unwrap();
    some_turns();
    assert!(helper().in_force);
    assert_eq!(helper().lifts, 0);
    assert_eq!(helper().record, [HOLDS]);

    // The page gives up before the start gets to the helper.
    begin(Helper::default());
    let slow_lookup = |domains: &[String]| {
        wait_until(|| helper().lifts > 0);
        Ok(domains.to_vec())
    };
    let starting = std::thread::spawn(move || {
        enable_and_follow(&["192.0.2.10".to_string()], &[], slow_lookup)
    });
    wait_until(allowlist::live);
    keep_trying().unwrap();
    assert_eq!(starting.join().unwrap(), Ok(()));
    keep_trying().unwrap();
    some_turns();
    assert!(helper().in_force);
    assert_eq!(helper().record, [HOLDS]);

    // A start that fails leaves nothing behind and is tried again.
    begin(Helper {
        refuses: true,
        ..Helper::default()
    });
    assert!(start().is_err());
    keep_trying().unwrap();
    some_turns();
    assert!(!helper().in_force);
    assert!(helper().record.is_empty());
    helper().refuses = false;
    some_turns();
    assert!(helper().in_force);
    assert_eq!(helper().record, [HOLDS]);

    // Rules without an effect are loaded again and recorded, never lifted, and the
    // start does not fail for them.
    begin(Helper {
        looks: vec![Found::Gone("pf is switched off".into())],
        ..Helper::default()
    });
    assert_eq!(start(), Ok(()));
    wait_until(|| helper().record.len() == 2);
    some_turns();
    assert!(helper().in_force);
    assert_eq!(helper().lifts, 0);
    assert_eq!(helper().record, ["network_lockdown_degraded", HOLDS]);

    // Given back for good.
    allowlist::forget();
    lift_network_lockdown().unwrap();
    some_turns();
    assert!(!helper().in_force);
}
