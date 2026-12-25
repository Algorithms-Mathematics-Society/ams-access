//! Keeps the exam firewall usable when the network changes during an exam.
//!
//! The helper lets through a list of addresses and nothing else. Two of them go
//! stale while the lockdown is up: the DNS servers, when the computer moves to
//! another network, and the exam server's own addresses. Both are checked while
//! the lockdown is live. One that did not come up is tried again until it does.
//! Another program can also reset the whole firewall, so the rules themselves are
//! looked at too, and put back. macOS does the same (`platform_rs::macos::allowlist`).

use crate::linux_network::{Coordinator, CANCELLED};
use crate::network_allowlist::{with_reviewed_voice_relay, REVIEWED_VOICE_RELAY_IP};
use crate::{resolv_conf_nameservers, LINUX_NETWORK};
use platform_rs::network_record::{Entry, Found, Record};
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// How long a new DNS server can stay blocked. Short, because the candidate is
/// offline for that time; the check reads two small files and nothing more.
const CHECK_EVERY: Duration = Duration::from_secs(10);
/// How often the exam server is looked up again on an unchanged network. Not
/// every computer keeps the answer, so this one may go out as a request.
const LOOK_UP_EVERY: Duration = Duration::from_secs(60);

/// Every so many turns the follower also looks whether the rules are still in the
/// firewall. The helper starts a program for that, two with IPv6.
const LOOK_EVERY: u32 = 3;

/// How long one try waits for another change of the rules to end.
const WAIT_FOR_OTHERS: Duration = Duration::from_secs(8);

/// The most addresses of the exam server that are kept. The helper refuses a
/// lockdown with more than 64 destinations in all, and with it a new DNS server;
/// this leaves room for the voice relay and the DNS servers.
const MOST_ADDRESSES: usize = 48;

/// What the live lockdown was built from.
#[derive(Clone, Debug, PartialEq)]
struct Live {
    /// The exam server and the voice relay: every port.
    ips: Vec<String>,
    /// DNS servers: DNS ports only.
    resolvers: Vec<String>,
}

impl Live {
    /// On other DNS servers, or `None` when they are the same. The old ones are
    /// dropped: they belong to a network this computer has left. An empty list
    /// is a file that is being written, not a computer without DNS.
    fn moved_to(&self, resolvers: Vec<String>) -> Option<Self> {
        (!resolvers.is_empty() && resolvers != self.resolvers).then(|| Self {
            resolvers,
            ..self.clone()
        })
    }

    /// With new addresses of the exam server, or `None` when all are known. Old
    /// ones are kept so that open connections to them are not cut, until there
    /// are too many: then the oldest that are no longer in use go.
    fn extended_by(&self, fresh: &[String]) -> Option<Self> {
        let ips = bounded(&self.ips, fresh);
        (ips != self.ips).then(|| Self {
            ips,
            ..self.clone()
        })
    }
}

/// What a lockdown needs from the computer.
trait Computer {
    /// Whether the helper can be asked at all. Cheap, and changes nothing.
    fn ready(&self) -> Result<(), String>;
    fn enable(&self, rules: &Live) -> Result<(), String>;
    fn lift(&self) -> Result<(), String>;
    /// Whether these rules are in force. Changes nothing.
    fn look(&self, rules: &Live) -> Found;
    fn look_up(&self, domains: &[String]) -> Vec<String>;
    fn dns_servers(&self) -> Vec<String>;
}

struct ThisComputer;

impl Computer for ThisComputer {
    fn ready(&self) -> Result<(), String> {
        platform_rs::linux::network_helper_status()
            .map_err(|error| format!("network_helper_update_required: {error}"))
    }
    fn enable(&self, rules: &Live) -> Result<(), String> {
        platform_rs::linux::enable_scoped_network_lockdown(&rules.ips, &rules.resolvers)
    }
    fn lift(&self) -> Result<(), String> {
        platform_rs::linux::disable_network_lockdown()
    }
    fn look(&self, rules: &Live) -> Found {
        platform_rs::linux::look_at_network_lockdown(&rules.ips, &rules.resolvers)
    }
    fn look_up(&self, domains: &[String]) -> Vec<String> {
        look_up(domains)
    }
    fn dns_servers(&self) -> Vec<String> {
        resolv_conf_nameservers()
    }
}

/// Writes one piece of news to the exam's record.
type Tell = Arc<dyn Fn(&Entry) + Send + Sync>;

/// A lockdown somebody asked for and has not given back.
struct Exam {
    /// Of the engagement in the coordinator; a release makes it invalid.
    ticket: u64,
    domains: Vec<String>,
    asked: Instant,
    tell: Tell,
    /// The rules in force, and what was said about them.
    record: Record<Live>,
    /// A change without a good answer of the helper. It can be in force anyway.
    unsure: Option<Live>,
}

struct Lockdown<C> {
    network: &'static Coordinator,
    computer: C,
    /// Locked only inside an operation of `network` or on its own, never the
    /// other way round.
    exam: Mutex<Option<Exam>>,
}

static LOCKDOWN: Lockdown<ThisComputer> = Lockdown {
    network: &LINUX_NETWORK,
    computer: ThisComputer,
    exam: Mutex::new(None),
};
static FOLLOWER: AtomicBool = AtomicBool::new(false);

/// Apply the lockdown for `domains` and keep it current until it is released. An
/// error means that no rules of ours are in force.
pub fn start(
    domains: Vec<String>,
    tell: impl Fn(&Entry) + Send + Sync + 'static,
) -> Result<(), String> {
    if !FOLLOWER.swap(true, Ordering::SeqCst) {
        let spawned = std::thread::Builder::new()
            .name("ams-allowlist".into())
            .spawn(|| {
                let mut looked_up = Instant::now();
                for turn in (0..LOOK_EVERY).cycle() {
                    std::thread::sleep(CHECK_EVERY);
                    LOCKDOWN.turn(&mut looked_up, turn == 0);
                }
            });
        if spawned.is_err() {
            FOLLOWER.store(false, Ordering::SeqCst);
        }
    }
    LOCKDOWN.start(domains, Arc::new(tell))
}

/// The page no longer waits for the lockdown, and the exam goes on. Rules that are
/// in force stay. Of a start that failed nothing is left, and it is tried again.
pub fn keep_trying() -> Result<(), String> {
    LOCKDOWN.keep_trying()
}

impl<C: Computer> Lockdown<C> {
    fn exam(&self) -> MutexGuard<'_, Option<Exam>> {
        self.exam.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Something about the exam behind `ticket`, unless it is over.
    fn with<T>(&self, ticket: u64, look: impl FnOnce(&mut Exam) -> T) -> Option<T> {
        let mut exam = self.exam();
        exam.as_mut()
            .filter(|exam| exam.ticket == ticket && self.network.is_current(ticket))
            .map(look)
    }

    fn rules(&self, ticket: u64) -> Option<Live> {
        self.with(ticket, |exam| exam.record.live.clone()).flatten()
    }

    fn start(&self, domains: Vec<String>, tell: Tell) -> Result<(), String> {
        let ticket = self.network.epoch();
        {
            let mut exam = self.exam();
            // Asked again for the same exam: its rules may be up already.
            let (record, unsure) = exam
                .take()
                .filter(|exam| exam.ticket == ticket && exam.domains == domains)
                .map(|exam| (exam.record, exam.unsure))
                .unwrap_or_default();
            *exam = Some(Exam {
                ticket,
                domains,
                asked: Instant::now(),
                tell,
                record,
                unsure,
            });
        }
        let result = self.raise(ticket);
        match &result {
            // The helper has just confirmed them.
            Ok(()) => self.tell(ticket, Found::Fine),
            Err(_) => {
                self.with(ticket, |exam| exam.record.given_back());
            }
        }
        result
    }

    /// Put the rules in place, once. Nothing of a failed try stays behind.
    fn raise(&self, ticket: u64) -> Result<(), String> {
        self.computer.ready()?;
        let (domains, known) = self
            .with(ticket, |exam| {
                (exam.domains.clone(), exam.record.live.clone())
            })
            .ok_or(CANCELLED)?;
        // Without any lock: a slow lookup must not hold up a release. Rules that
        // are up already may be what keeps it from working. DNS-only destinations
        // must never turn an unresolved API allowlist into a successful lockdown
        // that prevents reaching the contest.
        let old = known.as_ref().map_or(&[][..], |live| &live.ips);
        let ips = with_reviewed_voice_relay(bounded(old, &self.computer.look_up(&domains)))?;
        let next = Live {
            ips,
            resolvers: self.computer.dns_servers(),
        };
        let enable = || self.enable(ticket, &next);
        if known.is_some() {
            // The helper keeps the rules that are up when a change to them fails.
            return self
                .network
                .adjust(ticket, enable)
                .unwrap_or_else(|| Err(CANCELLED.into()));
        }
        // An earlier try or a release may have left something to clean up.
        if self.network.recovery_pending() {
            self.lift_what_is_not_in_force(ticket)?;
        }
        let deadline = Instant::now() + WAIT_FOR_OTHERS;
        let result = self.network.apply(ticket, deadline, || {
            // The start and the follower can both be here.
            if self.rules(ticket).is_some() {
                return Ok(());
            }
            enable()
        });
        if result.is_err() {
            // The answer can be lost after the rules are in, and nobody would
            // follow them to another network.
            let _ = self.lift_what_is_not_in_force(ticket);
        }
        result
    }

    /// Load `next`, and note whether it is in force.
    fn enable(&self, ticket: u64, next: &Live) -> Result<(), String> {
        let result = self.computer.enable(next);
        self.with(ticket, |exam| {
            if result.is_ok() {
                exam.record.live = Some(next.clone());
                exam.unsure = None;
            } else {
                exam.unsure = Some(next.clone());
            }
        });
        result
    }

    fn lift_what_is_not_in_force(&self, ticket: u64) -> Result<(), String> {
        self.network.recover(ticket, || {
            // Rules that came into force meanwhile stay.
            if self.rules(ticket).is_some() {
                return Ok(());
            }
            self.computer.lift()
        })
    }

    fn keep_trying(&self) -> Result<(), String> {
        let ticket = self.network.epoch();
        self.with(ticket, |exam| exam.record.given_back());
        // Waits for a start that is at the helper, so it sees how that ended. The
        // follower looks at rules that are in force, and says that they hold.
        self.lift_what_is_not_in_force(ticket)
    }

    /// Add what is new to the exam's record.
    fn tell(&self, ticket: u64, found: Found) {
        let news = self.with(ticket, |exam| {
            let news = exam.record.found(found)?;
            Some((news.entry(exam.asked.elapsed()), exam.tell.clone()))
        });
        if let Some((entry, tell)) = news.flatten() {
            tell(&entry);
        }
    }

    /// Every few seconds: put the rules in place if they are not, let them follow
    /// the network, and on some turns see whether they are still there.
    fn turn(&self, looked_up: &mut Instant, look: bool) {
        let ticket = self.network.epoch();
        let Some((live, again, unsettled)) = self.with(ticket, |exam| {
            let record = &exam.record;
            (
                record.live.is_some(),
                record.wants_another_try(),
                record.unsettled(),
            )
        }) else {
            return;
        };
        if live {
            self.follow(ticket, looked_up);
        } else if !again || self.raise(ticket).is_err() {
            return;
        }
        if look || unsettled {
            self.look(ticket);
        }
    }

    /// See whether the rules are still in the firewall, and put them back when
    /// they are not, or when another program put a rule before them.
    fn look(&self, ticket: u64) {
        // In one piece, so that a release is neither taken for a loss nor undone.
        let seen = self.network.adjust(ticket, || {
            let Some(live) = self.rules(ticket) else {
                return Vec::new();
            };
            let found = self.computer.look(&live);
            if !matches!(found, Found::Gone(_) | Found::Odd(_)) {
                return vec![found];
            }
            // Our own change, whose answer was lost, is no loss.
            if let Some(ours) = self.with(ticket, |exam| exam.unsure.clone()).flatten() {
                match self.computer.look(&ours) {
                    Found::Gone(_) | Found::Bypassed(_) => {}
                    Found::Unknown => return Vec::new(),
                    in_force @ (Found::Fine | Found::Odd(_)) => {
                        self.with(ticket, |exam| {
                            exam.record.live = Some(ours);
                            exam.unsure = None;
                        });
                        return vec![in_force];
                    }
                }
            }
            if let Err(error) = self.enable(ticket, &live) {
                eprintln!("AMS network: could not put the rules back: {error}");
            }
            let after = match &found {
                Found::Gone(_) => self.computer.look(&live),
                _ => Found::Unknown,
            };
            vec![found, after]
        });
        for found in seen.unwrap_or_default() {
            self.tell(ticket, found);
        }
    }

    fn follow(&self, ticket: u64, looked_up: &mut Instant) {
        // The new DNS server goes into the rules first and on its own: until then
        // a lookup through it would wait out its whole timeout.
        let moved = self.change(ticket, |live| live.moved_to(self.computer.dns_servers()));
        if moved || looked_up.elapsed() >= LOOK_UP_EVERY {
            let Some(domains) = self.with(ticket, |exam| exam.domains.clone()) else {
                return;
            };
            // Without any lock: a slow lookup must not hold up a release.
            let fresh = self.computer.look_up(&domains);
            *looked_up = Instant::now();
            self.change(ticket, |live| live.extended_by(&fresh));
        }
    }

    /// Replace the live rules when `next` has something new, and say whether it had.
    /// A change that fails leaves the old rules up and is tried again next time.
    fn change(&self, ticket: u64, next: impl FnOnce(&Live) -> Option<Live>) -> bool {
        let done = self.network.adjust(ticket, || {
            let Some(next) = self.rules(ticket).as_ref().and_then(next) else {
                return false;
            };
            if let Err(error) = self.enable(ticket, &next) {
                eprintln!("AMS network: could not follow a change of network: {error}");
                return false;
            }
            true
        });
        done.unwrap_or(false)
    }
}

fn look_up(domains: &[String]) -> Vec<String> {
    let mut ips = Vec::new();
    for domain in domains {
        if let Ok(ip) = domain.parse::<IpAddr>() {
            ips = merged(&ips, &[ip.to_string()]);
        } else if let Ok(found) = (domain.as_str(), 443).to_socket_addrs() {
            let found: Vec<String> = found.map(|address| address.ip().to_string()).collect();
            ips = merged(&ips, &found);
        }
    }
    ips
}

fn merged(current: &[String], fresh: &[String]) -> Vec<String> {
    let mut all = current.to_vec();
    for ip in fresh {
        if !all.contains(ip) {
            all.push(ip.clone());
        }
    }
    all
}

/// `known` and `fresh` together, at most `MOST_ADDRESSES` of them. The oldest go
/// first, but neither a fresh one nor the voice relay, which has no name to
/// look up here.
fn bounded(known: &[String], fresh: &[String]) -> Vec<String> {
    let fresh = &fresh[..fresh.len().min(MOST_ADDRESSES)];
    let mut all = merged(known, fresh);
    let mut surplus = all.len().saturating_sub(MOST_ADDRESSES);
    all.retain(|ip| {
        let stays = surplus == 0 || ip == REVIEWED_VOICE_RELAY_IP || fresh.contains(ip);
        surplus -= usize::from(!stays);
        stays
    });
    all
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn list(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    fn at_home() -> Live {
        Live {
            ips: list(&["192.0.2.10", "43.204.79.244"]),
            resolvers: list(&["192.168.1.1"]),
        }
    }

    #[test]
    fn another_network_replaces_the_dns_servers_and_nothing_else() {
        let moved = at_home().moved_to(list(&["172.20.10.1"])).unwrap();
        assert_eq!(moved.resolvers, ["172.20.10.1"]);
        assert_eq!(moved.ips, at_home().ips);
        assert!(!moved.ips.contains(&"192.168.1.1".to_string()));
    }

    #[test]
    fn the_same_network_or_an_unreadable_file_changes_nothing() {
        assert_eq!(at_home().moved_to(list(&["192.168.1.1"])), None);
        assert_eq!(at_home().moved_to(Vec::new()), None);
    }

    #[test]
    fn a_new_address_of_the_exam_server_is_added_and_the_relay_stays() {
        let more = at_home()
            .extended_by(&list(&["192.0.2.11", "192.0.2.10"]))
            .unwrap();
        assert_eq!(more.ips, ["192.0.2.10", "43.204.79.244", "192.0.2.11"]);
        assert_eq!(more.resolvers, at_home().resolvers);
        assert_eq!(at_home().extended_by(&list(&["192.0.2.10"])), None);
        assert_eq!(at_home().extended_by(&[]), None, "a failed lookup");
    }

    #[test]
    fn a_server_that_keeps_changing_its_address_never_fills_the_list() {
        let mut live = at_home();
        for round in 0..200 {
            let fresh: Vec<_> = (0..4).map(|n| format!("198.51.{round}.{n}")).collect();
            live = live.extended_by(&fresh).unwrap();
            assert!(live.ips.len() <= MOST_ADDRESSES);
            assert!(fresh.iter().all(|ip| live.ips.contains(ip)));
            assert!(live.ips.iter().any(|ip| ip == REVIEWED_VOICE_RELAY_IP));
        }
        assert!(!live.ips.contains(&"192.0.2.10".to_string()), "the oldest");
        assert!(live.ips.contains(&"198.51.190.0".to_string()));
        let last = live.ips.last().cloned().unwrap();
        assert_eq!(live.extended_by(&[last]), None);
    }

    #[test]
    fn an_answer_with_very_many_addresses_is_cut_short_once() {
        let answer: Vec<_> = (0..=255).map(|n| format!("198.51.100.{n}")).collect();
        assert_eq!(bounded(&[], &answer), answer[..MOST_ADDRESSES]);
        let live = at_home().extended_by(&answer).unwrap();
        assert_eq!(live.ips.len(), MOST_ADDRESSES + 1, "and the voice relay");
        assert_eq!(live.extended_by(&answer), None);
    }

    #[test]
    fn literal_addresses_need_no_lookup_and_are_listed_once() {
        let domains = list(&["192.0.2.10", "2001:db8:0::10", "192.0.2.10"]);
        assert_eq!(look_up(&domains), ["192.0.2.10", "2001:db8::10"]);
    }

    /// A helper that only writes down what it is asked.
    #[derive(Default)]
    struct Pretend {
        in_force: AtomicBool,
        refuses: AtomicBool,
        slow: AtomicBool,
        loading: AtomicBool,
        /// It does what it is asked, and nobody hears of it.
        mute: AtomicBool,
        lifts: AtomicUsize,
        loads: AtomicUsize,
        rules: Mutex<Option<Live>>,
        /// Where the network that the computer is in has its DNS server.
        dns: Mutex<Option<String>>,
        /// Another program changed the firewall, and this is what a look finds.
        /// Loading the rules again puts an end to it.
        disturbed: Mutex<Option<Found>>,
    }

    impl Computer for Arc<Pretend> {
        fn ready(&self) -> Result<(), String> {
            Ok(())
        }
        fn enable(&self, rules: &Live) -> Result<(), String> {
            self.loading.store(true, Ordering::SeqCst);
            wait_until(|| !self.slow.load(Ordering::SeqCst));
            if self.refuses.load(Ordering::SeqCst) {
                return Err("no answer".into());
            }
            self.in_force.store(true, Ordering::SeqCst);
            self.loads.fetch_add(1, Ordering::SeqCst);
            *self.disturbed.lock().unwrap() = None;
            *self.rules.lock().unwrap() = Some(rules.clone());
            if self.mute.load(Ordering::SeqCst) {
                return Err("no answer".into());
            }
            Ok(())
        }
        fn look(&self, rules: &Live) -> Found {
            if self.mute.load(Ordering::SeqCst) {
                return Found::Unknown;
            }
            if let Some(found) = self.disturbed.lock().unwrap().clone() {
                return found;
            }
            if self.rules.lock().unwrap().as_ref() != Some(rules) {
                return Found::Gone("other addresses".into());
            }
            Found::Fine
        }
        fn lift(&self) -> Result<(), String> {
            self.lifts.fetch_add(1, Ordering::SeqCst);
            self.in_force.store(false, Ordering::SeqCst);
            Ok(())
        }
        fn look_up(&self, _: &[String]) -> Vec<String> {
            list(&["192.0.2.10"])
        }
        fn dns_servers(&self) -> Vec<String> {
            let dns = self.dns.lock().unwrap();
            vec![dns.clone().unwrap_or_else(|| "192.168.1.1".into())]
        }
    }

    fn wait_until(done: impl Fn() -> bool) {
        let began = Instant::now();
        while !done() {
            assert!(began.elapsed() < Duration::from_secs(8), "never happened");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    struct Scene {
        helper: Arc<Pretend>,
        lockdown: Arc<Lockdown<Arc<Pretend>>>,
        told: Arc<Mutex<Vec<&'static str>>>,
    }

    impl Scene {
        fn new() -> Self {
            let helper = Arc::new(Pretend::default());
            Self {
                lockdown: Arc::new(Lockdown {
                    network: Box::leak(Box::new(Coordinator::new())),
                    computer: helper.clone(),
                    exam: Mutex::new(None),
                }),
                helper,
                told: Arc::default(),
            }
        }
        fn start(&self) -> Result<(), String> {
            let told = self.told.clone();
            let tell = Arc::new(move |entry: &Entry| told.lock().unwrap().push(entry.kind));
            self.lockdown.start(list(&["api.example"]), tell)
        }
        fn some_turns(&self) {
            for _ in 0..4 {
                self.lockdown.turn(&mut Instant::now(), true);
            }
        }
        fn disturb(&self, found: Found) {
            *self.helper.disturbed.lock().unwrap() = Some(found);
        }
        fn loads(&self) -> usize {
            self.helper.loads.load(Ordering::SeqCst)
        }
        fn in_force(&self) -> bool {
            self.helper.in_force.load(Ordering::SeqCst)
        }
        fn told(&self) -> Vec<&'static str> {
            self.told.lock().unwrap().clone()
        }
        fn release(&self) {
            self.lockdown.network.invalidate();
            let lift = || self.helper.lift();
            self.lockdown.network.restore(lift).unwrap();
        }
    }

    const HOLDS: &str = "network_lockdown_restored";
    const OPEN: &str = "network_lockdown_degraded";
    const ODD: &str = "network_lockdown_unconfirmed";

    fn gone() -> Found {
        Found::Gone("flushed".into())
    }

    #[test]
    fn rules_another_program_removed_are_put_back_and_told_once() {
        let scene = Scene::new();
        scene.start().unwrap();
        for lost in 1..=2 {
            scene.disturb(gone());
            // Not every turn looks.
            scene.lockdown.turn(&mut Instant::now(), false);
            assert_eq!(scene.loads(), lost);
            scene.some_turns();
            assert_eq!(scene.loads(), lost + 1);
            assert_eq!(scene.told(), [OPEN, HOLDS].repeat(lost));
        }
        assert_eq!(scene.helper.lifts.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn rules_that_let_more_through_than_the_exam_asked_for_are_replaced_and_told() {
        let scene = Scene::new();
        scene.start().unwrap();
        let asked = scene.helper.rules.lock().unwrap().clone().unwrap();
        let wider = Live {
            ips: merged(&asked.ips, &list(&["203.0.113.66"])),
            ..asked.clone()
        };
        *scene.helper.rules.lock().unwrap() = Some(wider);
        scene.some_turns();
        assert_eq!(*scene.helper.rules.lock().unwrap(), Some(asked));
        assert_eq!(scene.told(), [OPEN, HOLDS]);
    }

    /// The candidate moved to another network, and the helper was slow to say so.
    #[test]
    fn a_change_of_our_own_whose_answer_was_lost_is_no_loss() {
        let scene = Scene::new();
        scene.start().unwrap();
        *scene.helper.dns.lock().unwrap() = Some("172.20.10.1".into());
        scene.helper.mute.store(true, Ordering::SeqCst);
        scene.lockdown.turn(&mut Instant::now(), true);
        assert_eq!(scene.loads(), 2);
        // Back in the first network, so that nothing changes the rules again.
        *scene.helper.dns.lock().unwrap() = None;
        scene.helper.mute.store(false, Ordering::SeqCst);
        scene.lockdown.look(scene.lockdown.network.epoch());
        assert!(scene.told().is_empty());
        scene.some_turns();
        assert!(scene.told().is_empty());
        let resolvers = scene
            .helper
            .rules
            .lock()
            .unwrap()
            .clone()
            .unwrap()
            .resolvers;
        assert_eq!(
            resolvers,
            ["192.168.1.1"],
            "and it follows the network again"
        );
    }

    #[test]
    fn rules_that_cannot_be_put_back_yet_are_tried_at_every_turn() {
        let scene = Scene::new();
        scene.start().unwrap();
        scene.disturb(gone());
        scene.helper.refuses.store(true, Ordering::SeqCst);
        scene.some_turns();
        assert_eq!(scene.told(), [OPEN]);
        scene.helper.refuses.store(false, Ordering::SeqCst);
        scene.lockdown.turn(&mut Instant::now(), false);
        assert_eq!(scene.told(), [OPEN, HOLDS]);
        assert_eq!(scene.helper.lifts.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_look_without_an_answer_changes_nothing_and_says_nothing() {
        let scene = Scene::new();
        scene.start().unwrap();
        scene.disturb(Found::Unknown);
        scene.some_turns();
        assert!(scene.in_force());
        assert_eq!(scene.loads(), 1);
        assert!(scene.told().is_empty());
    }

    /// A program that puts its rule first again and again is no loss.
    #[test]
    fn a_rule_before_ours_is_noted_once_and_ours_go_first_again() {
        let scene = Scene::new();
        scene.start().unwrap();
        for times in 1..=3 {
            scene.disturb(Found::Odd("a rule before them".into()));
            scene.some_turns();
            assert_eq!(scene.loads(), times + 1);
        }
        assert_eq!(scene.told(), [ODD]);
    }

    /// With the real helper and firewall, for a container: the exam server's
    /// addresses in the variable, this program under the name of the app. It runs
    /// until it is stopped and prints the record.
    #[test]
    #[ignore = "changes the firewall of the computer"]
    fn follows_the_rules_of_the_real_helper() {
        let Ok(server) = std::env::var("AMS_TEST_REAL_HELPER") else {
            return;
        };
        let domains = server.split(',').map(str::to_string).collect();
        super::start(domains, |entry| {
            println!("RECORD {} {}", entry.kind, entry.detail);
        })
        .unwrap();
        loop {
            std::thread::sleep(Duration::from_secs(1));
        }
    }

    #[test]
    fn rules_given_back_are_neither_missed_nor_put_back() {
        let scene = Scene::new();
        scene.start().unwrap();
        scene.release();
        scene.disturb(gone());
        scene.some_turns();
        assert!(!scene.in_force());
        assert!(scene.told().is_empty());
    }

    #[test]
    fn a_start_that_works_says_nothing_and_ends_with_the_exam() {
        let scene = Scene::new();
        scene.start().unwrap();
        scene.some_turns();
        assert!(scene.in_force());
        assert!(scene.told().is_empty());
        scene.release();
        scene.some_turns();
        assert!(!scene.in_force(), "nobody asks for it any more");
        scene.start().unwrap();
        assert!(scene.in_force(), "the next exam");
    }

    #[test]
    fn a_start_that_failed_is_lifted_tried_again_and_told_once() {
        let scene = Scene::new();
        scene.helper.refuses.store(true, Ordering::SeqCst);
        assert!(scene.start().is_err());
        assert_eq!(scene.helper.lifts.load(Ordering::SeqCst), 1);
        scene.lockdown.keep_trying().unwrap();
        scene.some_turns();
        assert!(!scene.in_force());
        assert!(scene.told().is_empty());
        assert!(!scene.lockdown.network.recovery_pending());

        scene.helper.refuses.store(false, Ordering::SeqCst);
        scene.some_turns();
        assert!(scene.in_force());
        assert_eq!(scene.told(), [HOLDS]);
    }

    #[test]
    fn an_exam_that_is_over_is_not_tried_again() {
        let scene = Scene::new();
        scene.helper.refuses.store(true, Ordering::SeqCst);
        assert!(scene.start().is_err());
        scene.lockdown.keep_trying().unwrap();
        scene.release();
        scene.helper.refuses.store(false, Ordering::SeqCst);
        scene.some_turns();
        assert!(!scene.in_force());
        assert!(scene.told().is_empty());
    }

    /// The page gives up on a slow computer while the start is at the helper.
    #[test]
    fn rules_that_come_into_force_late_stay_and_are_told_once() {
        let scene = Scene::new();
        scene.helper.slow.store(true, Ordering::SeqCst);
        std::thread::scope(|threads| {
            let starting = threads.spawn(|| scene.start());
            wait_until(|| scene.helper.loading.load(Ordering::SeqCst));
            let giving_up = threads.spawn(|| scene.lockdown.keep_trying());
            std::thread::sleep(Duration::from_millis(50));
            scene.helper.slow.store(false, Ordering::SeqCst);
            starting.join().unwrap().unwrap();
            giving_up.join().unwrap().unwrap();
        });
        scene.lockdown.keep_trying().unwrap();
        scene.some_turns();
        assert!(scene.in_force());
        assert_eq!(scene.helper.lifts.load(Ordering::SeqCst), 0);
        assert_eq!(scene.told(), [HOLDS]);
    }

    /// Asked again for the same exam while its rules are up.
    #[test]
    fn a_second_start_that_fails_never_opens_the_network() {
        let scene = Scene::new();
        scene.start().unwrap();
        scene.helper.refuses.store(true, Ordering::SeqCst);
        assert!(scene.start().is_err());
        scene.lockdown.keep_trying().unwrap();
        scene.some_turns();
        assert!(scene.in_force());
        assert_eq!(scene.helper.lifts.load(Ordering::SeqCst), 0);
        assert_eq!(scene.told(), [HOLDS]);
    }
}
