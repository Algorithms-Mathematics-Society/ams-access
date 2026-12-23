//! The Windows firewall through its own interface (`INetFwPolicy2`), in this
//! process. `netsh` and PowerShell are clients of the same interface, but one
//! change started eleven of them, one after the other. That took seconds, and
//! on a slow computer longer than the callers wait.

use super::firewall_recovery::{Rule, Rules};
use super::firewall_state::{self, Network, Problem};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{mpsc, Arc, Mutex, PoisonError};
use std::time::Duration;
use windows::core::{Interface, BSTR, HSTRING};
use windows::Win32::Foundation::{S_OK, VARIANT_TRUE};
use windows::Win32::NetworkManagement::WindowsFirewall::{
    INetFwPolicy2, INetFwProduct, INetFwProducts, INetFwRule, INetFwRules, NetFwPolicy2,
    NetFwProducts, NetFwRule, NET_FW_ACTION_ALLOW, NET_FW_ACTION_BLOCK,
    NET_FW_MODIFY_STATE_GP_OVERRIDE, NET_FW_PROFILE2_ALL, NET_FW_PROFILE2_DOMAIN,
    NET_FW_PROFILE2_PRIVATE, NET_FW_PROFILE2_PUBLIC, NET_FW_RULE_CATEGORY_FIREWALL,
    NET_FW_RULE_DIR_OUT,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoUninitialize, IDispatch, CLSCTX_INPROC_SERVER,
    COINIT_MULTITHREADED,
};
use windows::Win32::System::Ole::{
    IEnumVARIANT, SafeArrayGetElement, SafeArrayGetLBound, SafeArrayGetUBound,
};
use windows::Win32::System::Variant::{VARIANT, VT_ARRAY, VT_I4, VT_VARIANT};

/// Ends COM on the thread that started it.
struct Com;

impl Com {
    fn start() -> Result<Self, String> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(|error| format!("Cannot start COM: {error}"))?;
        Ok(Self)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

/// Fields are dropped in this order: COM must be the last.
pub(super) struct WindowsFirewall {
    policy: INetFwPolicy2,
    _com: Com,
}

impl WindowsFirewall {
    pub fn open() -> Result<Self, String> {
        let com = Com::start()?;
        let policy = unsafe { CoCreateInstance(&NetFwPolicy2, None, CLSCTX_INPROC_SERVER) }
            .map_err(|error| format!("The Windows firewall does not answer: {error}"))?;
        Ok(Self { policy, _com: com })
    }

    fn rules(&self) -> windows::core::Result<INetFwRules> {
        unsafe { self.policy.Rules() }
    }

    /// Why rules have no effect on this computer right now, or `None`. An error
    /// when Windows does not say, as when the firewall service is stopped.
    pub fn problem(&self) -> Result<Option<Problem>, String> {
        let read = || -> windows::core::Result<_> {
            let connected = unsafe { self.policy.CurrentProfileTypes()? };
            let mut networks = Vec::new();
            for (kind, key, profile) in [
                ("domain", "Domain", NET_FW_PROFILE2_DOMAIN),
                ("private", "Private", NET_FW_PROFILE2_PRIVATE),
                ("public", "Public", NET_FW_PROFILE2_PUBLIC),
            ] {
                if connected & profile.0 != 0 {
                    networks.push(Network {
                        kind,
                        switched_on: unsafe { self.policy.get_FirewallEnabled(profile)? }.as_bool(),
                        policy_on: policy(key, "EnableFirewall"),
                        policy_keeps_local_rules: policy(key, "AllowLocalPolicyMerge"),
                    });
                }
            }
            let state = unsafe { self.policy.LocalPolicyModifyState()? };
            Ok((networks, state == NET_FW_MODIFY_STATE_GP_OVERRIDE))
        };
        let (networks, overridden) = read().map_err(|error| {
            format!("Windows Firewall does not answer, its service may be stopped: {error}")
        })?;
        Ok(firewall_state::problem(&networks, overridden))
    }

    fn list(&self) -> windows::core::Result<Vec<String>> {
        let mut names = Vec::new();
        let rules: IEnumVARIANT = unsafe { self.rules()?._NewEnum()? }.cast()?;
        loop {
            let mut next = [VARIANT::default()];
            let mut fetched = 0;
            let result = unsafe { rules.Next(&mut next, &mut fetched) };
            // An error in the middle must not look like the end of the list.
            result.ok()?;
            if result != S_OK || fetched == 0 {
                return Ok(names);
            }
            let rule: INetFwRule = IDispatch::try_from(&next[0])?.cast()?;
            names.push(unsafe { rule.Name()? }.to_string());
        }
    }
}

/// The name of a firewall that has registered itself in the place of Windows
/// Firewall. Windows then keeps our rules and does not act on them. An error
/// counts as none: the rules are tried out as well.
pub(super) fn replacement() -> Option<String> {
    let find = || -> windows::core::Result<Option<String>> {
        let products: INetFwProducts =
            unsafe { CoCreateInstance(&NetFwProducts, None, CLSCTX_INPROC_SERVER)? };
        for index in 0..unsafe { products.Count()? } {
            let product = unsafe { products.Item(index)? };
            if replaces_the_rules(&product)? {
                let name = unsafe { product.DisplayName()? }.to_string();
                // Other programs write this name. It goes into the record.
                let name: String = name.chars().filter(|c| !c.is_control()).take(80).collect();
                let name = name.trim();
                let unnamed = "Another firewall";
                return Ok(Some(
                    if name.is_empty() { unnamed } else { name }.to_owned(),
                ));
            }
        }
        Ok(None)
    };
    let _com = Com::start().ok()?;
    find().unwrap_or_default()
}

/// Some products only take over other parts, such as IPsec.
fn replaces_the_rules(product: &INetFwProduct) -> windows::core::Result<bool> {
    let categories = unsafe { product.RuleCategories()? };
    Ok(numbers(&categories)?.contains(&NET_FW_RULE_CATEGORY_FIREWALL.0))
}

/// The numbers in an array of VARIANTs, which is how Windows hands out lists.
fn numbers(list: &VARIANT) -> windows::core::Result<Vec<i32>> {
    let mut found = Vec::new();
    unsafe {
        let list = &list.Anonymous.Anonymous;
        if list.vt.0 != VT_ARRAY.0 | VT_VARIANT.0 {
            return Ok(found);
        }
        let array = list.Anonymous.parray;
        for index in SafeArrayGetLBound(array, 1)?..=SafeArrayGetUBound(array, 1)? {
            let mut item = VARIANT::default();
            SafeArrayGetElement(array, &index, (&raw mut item).cast())?;
            let item = &item.Anonymous.Anonymous;
            if item.vt == VT_I4 {
                found.push(item.Anonymous.lVal);
            }
        }
    }
    Ok(found)
}

/// What a policy of the organisation says about the firewall. The interface
/// gives only the setting of the computer: "the effective result may differ due
/// to group policy settings".
fn policy(network: &str, value: &str) -> Option<bool> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD};
    let key = format!(r"SOFTWARE\Policies\Microsoft\WindowsFirewall\{network}Profile");
    let mut data = 0u32;
    let mut size = std::mem::size_of::<u32>() as u32;
    let result = unsafe {
        RegGetValueW(
            HKEY_LOCAL_MACHINE,
            &HSTRING::from(key),
            &HSTRING::from(value),
            RRF_RT_REG_DWORD,
            None,
            Some((&raw mut data).cast()),
            Some(&mut size),
        )
    };
    (result == ERROR_SUCCESS).then_some(data != 0)
}

/// A rule as an object of its own. It has no effect until it is added.
fn detached(rule: &Rule<'_>) -> windows::core::Result<INetFwRule> {
    unsafe {
        let new: INetFwRule = CoCreateInstance(&NetFwRule, None, CLSCTX_INPROC_SERVER)?;
        new.SetName(&BSTR::from(rule.name))?;
        new.SetApplicationName(&BSTR::from(rule.program))?;
        new.SetDirection(NET_FW_RULE_DIR_OUT)?;
        new.SetAction(if rule.block {
            NET_FW_ACTION_BLOCK
        } else {
            NET_FW_ACTION_ALLOW
        })?;
        // Also on the networks this computer joins later.
        new.SetProfiles(NET_FW_PROFILE2_ALL.0)?;
        new.SetRemoteAddresses(&BSTR::from(rule.addresses))?;
        new.SetEnabled(VARIANT_TRUE)?;
        Ok(new)
    }
}

impl Rules for WindowsFirewall {
    fn names(&mut self) -> Result<Vec<String>, String> {
        self.list()
            .map_err(|error| format!("Cannot list the firewall rules: {error}"))
    }

    fn add(&mut self, rule: &Rule<'_>) -> Result<(), String> {
        // Without addresses or a program a rule holds for all of them.
        if rule.addresses.is_empty() || rule.program.is_empty() {
            return Err("a rule needs a program and addresses".into());
        }
        detached(rule)
            .and_then(|new| unsafe { self.rules()?.Add(&new) })
            .map_err(|error| error.to_string())
    }

    fn remove(&mut self, name: &str) -> Result<(), String> {
        self.rules()
            .and_then(|rules| unsafe { rules.Remove(&BSTR::from(name)) })
            .map_err(|error| error.to_string())
    }
}

const RUNNING: u8 = 0;
const COMMITTED: u8 = 1;
const ABANDONED: u8 = 2;

/// One piece of work and the caller that waits for it. Either the work commits
/// or the caller gives up, never both.
#[derive(Clone)]
pub(super) struct Work(Arc<AtomicU8>);

impl Work {
    fn settle(&self, outcome: u8) -> bool {
        self.0
            .compare_exchange(RUNNING, outcome, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// After this the caller waits for the result.
    pub fn commit(&self) -> Result<(), String> {
        if self.settle(COMMITTED) {
            Ok(())
        } else {
            Err("The Windows firewall took too long".into())
        }
    }
}

/// Runs `work` on a thread of its own and waits at most `limit` for it, and
/// once more after it has committed. A call into the firewall service cannot be
/// interrupted, so work that nobody waits for any more ends by itself: it does
/// not start if it has not yet, and it cannot commit. `turn` keeps the next
/// piece of work waiting until then.
pub(super) fn bounded<T: Send + 'static>(
    turn: &'static Mutex<()>,
    limit: Duration,
    work: impl FnOnce(&Work) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let state = Work(Arc::new(AtomicU8::new(RUNNING)));
    let ours = state.clone();
    let (done, result) = mpsc::channel();
    std::thread::Builder::new()
        .name("ams-firewall".into())
        .spawn(move || {
            let _turn = turn.lock().unwrap_or_else(PoisonError::into_inner);
            if ours.0.load(Ordering::SeqCst) != ABANDONED {
                let _ = done.send(work(&ours));
            }
        })
        .map_err(|error| format!("Cannot start the firewall worker: {error}"))?;
    let answer = result.recv_timeout(limit).or_else(|error| match error {
        mpsc::RecvTimeoutError::Timeout if !state.settle(ABANDONED) => result.recv_timeout(limit),
        _ => Err(error),
    });
    match answer {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err("The Windows firewall took too long".into()),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("The firewall worker failed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicBool;
    use std::time::Instant;
    use windows::Win32::Foundation::VARIANT_BOOL;
    use windows::Win32::NetworkManagement::WindowsFirewall::NET_FW_PROFILE_TYPE2;
    use windows::Win32::System::Variant::VARENUM;

    #[test]
    fn work_nobody_waits_for_cannot_commit_or_start() {
        static TURN: Mutex<()> = Mutex::new(());
        static COMMITTED_LATE: AtomicBool = AtomicBool::new(false);
        static STARTED_LATE: AtomicBool = AtomicBool::new(false);
        let (release, wait) = mpsc::channel::<()>();
        let stalled = bounded(&TURN, Duration::from_millis(50), move |work| {
            wait.recv().unwrap();
            COMMITTED_LATE.store(work.commit().is_ok(), Ordering::SeqCst);
            Ok(())
        });
        assert!(stalled.unwrap_err().contains("too long"));
        let queued = bounded(&TURN, Duration::from_millis(50), |_| {
            STARTED_LATE.store(true, Ordering::SeqCst);
            Ok(())
        });
        assert!(queued.unwrap_err().contains("too long"));
        // On a busy computer the first work may not even have started.
        let _ = release.send(());
        // The next work waits for the stalled one to end, and then runs.
        assert_eq!(bounded(&TURN, Duration::from_secs(10), |_| Ok(7)), Ok(7));
        assert!(!COMMITTED_LATE.load(Ordering::SeqCst));
        assert!(!STARTED_LATE.load(Ordering::SeqCst));
    }

    #[test]
    fn committed_work_is_waited_for_and_a_panic_is_an_error() {
        static TURN: Mutex<()> = Mutex::new(());
        let slow = bounded(&TURN, Duration::from_millis(400), |work| {
            work.commit()?;
            std::thread::sleep(Duration::from_millis(500));
            Ok("in force")
        });
        assert_eq!(slow, Ok("in force"));
        let failed: Result<(), String> =
            bounded(&TURN, Duration::from_secs(10), |_| panic!("invented"));
        assert!(failed.unwrap_err().contains("failed"));
        assert_eq!(bounded(&TURN, Duration::from_secs(10), |_| Ok(1)), Ok(1));
    }

    /// Reads the real rules and adds none. Wine has this interface only in part.
    #[test]
    fn windows_takes_our_addresses_and_lists_its_rules() {
        let plan = super::super::firewall_policy::plan(&[
            "203.0.113.10".into(),
            "203.0.113.12".into(),
            "2001:db8::10".into(),
            "2001:db8::12".into(),
        ])
        .unwrap();
        let mut firewall = WindowsFirewall::open().unwrap();
        for addresses in [&plan.blocked_ipv4, &plan.blocked_ipv6, &plan.allowed] {
            let rule = detached(&Rule {
                name: "AMS test",
                program: r"C:\ams-test\none.exe",
                block: true,
                addresses: &addresses.join(","),
            })
            .unwrap();
            assert!(!unsafe { rule.RemoteAddresses() }.unwrap().is_empty());
        }
        assert!(!firewall.names().unwrap().is_empty());
    }

    #[test]
    fn a_list_from_windows_is_read_and_anything_else_is_empty() {
        use windows::Win32::System::Ole::{SafeArrayCreateVector, SafeArrayPutElement};
        assert_eq!(numbers(&VARIANT::default()), Ok(vec![]));
        assert_eq!(numbers(&VARIANT::from(2)), Ok(vec![]));
        let mut list = VARIANT::default();
        unsafe {
            let array = SafeArrayCreateVector(VT_VARIANT, 0, 3);
            for (index, number) in [0, 2, 3].into_iter().enumerate() {
                let item = VARIANT::from(number);
                SafeArrayPutElement(array, &(index as i32), (&raw const item).cast()).unwrap();
            }
            // The list owns the array from here and frees it.
            (*list.Anonymous.Anonymous).vt = VARENUM(VT_ARRAY.0 | VT_VARIANT.0);
            (*list.Anonymous.Anonymous).Anonymous.parray = array;
        }
        assert_eq!(numbers(&list), Ok(vec![0, 2, 3]));
    }

    /// The rules of an exam on a real firewall, for this test program itself,
    /// which tries both an allowed and a forbidden address all the time.
    /// Only where it is asked for: it needs administrator rights and a network.
    #[test]
    fn a_real_firewall_replaces_and_removes_our_rules() {
        use super::super::firewall_policy::{plan, replace};
        use super::super::firewall_probe::{self, Reach};
        use super::super::firewall_recovery::{cleanup, is_ours, Set};
        use std::io::ErrorKind;
        use std::net::{SocketAddr, TcpStream};
        use std::sync::atomic::AtomicU32;
        const ALLOWED: &str = "1.1.1.1";
        const FORBIDDEN: &str = "8.8.8.8";
        // An address no computer has. Windows refuses its own, ::1.
        const SECOND: &str = "2001:db8::1";
        if std::env::var_os("AMS_TEST_REAL_FIREWALL").is_none() {
            return;
        }

        /// Whether the firewall let it out, or `None` when the network failed.
        fn let_out(ip: &str) -> Option<bool> {
            let address = SocketAddr::new(ip.parse().unwrap(), 443);
            match TcpStream::connect_timeout(&address, Duration::from_secs(2)) {
                Ok(_) => Some(true),
                Err(error) if error.kind() == ErrorKind::PermissionDenied => Some(false),
                Err(_) => None,
            }
        }
        fn wait_until(ip: &str, expected: bool) {
            let deadline = Instant::now() + Duration::from_secs(10);
            while let_out(ip) != Some(expected) {
                assert!(Instant::now() < deadline, "{ip} let out: not {expected}");
                std::thread::sleep(Duration::from_millis(20));
            }
        }

        let mut firewall = WindowsFirewall::open().unwrap();
        let ours = |firewall: &mut WindowsFirewall| {
            let mut names = firewall.names().unwrap();
            names.retain(|name| is_ours(name));
            names
        };
        assert!(ours(&mut firewall).is_empty(), "this computer is in use");
        assert_eq!(firewall.problem(), Ok(None));
        for ip in [ALLOWED, FORBIDDEN] {
            wait_until(ip, true);
        }
        // The check the exam makes, with the router of this computer.
        let try_router = || {
            firewall_probe::try_out(
                firewall_probe::router(),
                &[ALLOWED.into()],
                firewall_probe::connect,
            )
        };
        assert!(firewall_probe::router().is_some());
        let without_rules = try_router();
        println!("without rules the router is {without_rules:?}");
        assert_ne!(without_rules, Reach::Blocked);
        // As versions up to 6.0.1 left them: one name, two rules.
        for _ in 0..2 {
            firewall
                .add(&Rule {
                    name: "AMS_PROCTOR_BLOCK_ALL",
                    program: r"C:\ams-test\none.exe",
                    block: true,
                    addresses: "192.0.2.1",
                })
                .unwrap();
        }
        assert_eq!(ours(&mut firewall).len(), 2);

        let this = std::env::current_exe().unwrap();
        let programs = [
            (this.to_str().unwrap(), ""),
            (r"C:\ams-test\none.exe", "_WEBVIEW2"),
        ];
        let addresses = |last: &str| plan(&[ALLOWED.into(), last.into()]).unwrap();
        let started = Instant::now();
        replace(&addresses(SECOND), &programs, &mut firewall, || Ok(())).unwrap();
        println!("the first rules took {:?}", started.elapsed());
        assert_eq!(ours(&mut firewall).len(), 6);
        wait_until(FORBIDDEN, false);
        wait_until(ALLOWED, true);
        assert_eq!(try_router(), Reach::Blocked);
        let allowed = [ALLOWED.to_owned()];
        assert_eq!(
            super::super::network_lockdown_state(&allowed),
            firewall_state::FirewallAnswer::Fine
        );

        let going = AtomicBool::new(true);
        let (tries, wrong) = (AtomicU32::new(0), AtomicU32::new(0));
        let refused = std::thread::scope(|scope| {
            for (ip, expected) in [(ALLOWED, true), (FORBIDDEN, false)] {
                let (going, tries, wrong) = (&going, &tries, &wrong);
                scope.spawn(move || {
                    while going.load(Ordering::SeqCst) {
                        tries.fetch_add(1, Ordering::SeqCst);
                        if let_out(ip) == Some(!expected) {
                            wrong.fetch_add(1, Ordering::SeqCst);
                        }
                    }
                });
            }
            let mut results = Vec::new();
            for turn in 0..10 {
                let last = format!("203.0.113.{turn}");
                let started = Instant::now();
                results.push(replace(&addresses(&last), &programs, &mut firewall, || {
                    Ok(())
                }));
                println!("change {turn} took {:?}", started.elapsed());
            }
            results.push(replace(
                &addresses(SECOND),
                &programs,
                &mut firewall,
                || Err("too late".into()),
            ));
            going.store(false, Ordering::SeqCst);
            results
        });
        let names = ours(&mut firewall);
        let started = Instant::now();
        let cleaned = cleanup(&mut firewall);
        println!("the cleanup took {:?}", started.elapsed());
        // Only now, so a failure leaves no rules behind.
        cleaned.unwrap();
        assert!(ours(&mut firewall).is_empty());
        assert!(refused[..10].iter().all(Result::is_ok), "{refused:?}");
        assert!(refused[10].as_ref().unwrap_err().unchanged);
        assert_eq!(names.len(), 6, "{names:?}");
        assert!(names.iter().all(|name| Set::A.contains(name)), "{names:?}");
        println!("{tries:?} connections tried");
        assert!(tries.load(Ordering::SeqCst) > 20);
        assert_eq!(
            wrong.load(Ordering::SeqCst),
            0,
            "let out or blocked wrongly"
        );
        wait_until(FORBIDDEN, true);
        a_switched_off_firewall_is_noticed(&firewall);
    }

    /// Part of the test above, because no other rule holds meanwhile.
    fn a_switched_off_firewall_is_noticed(firewall: &WindowsFirewall) {
        struct Switched<'a>(&'a INetFwPolicy2, Vec<NET_FW_PROFILE_TYPE2>);
        impl Switched<'_> {
            fn to(&self, on: bool) -> windows::core::Result<()> {
                self.1.iter().try_for_each(|&profile| unsafe {
                    self.0.put_FirewallEnabled(profile, VARIANT_BOOL::from(on))
                })
            }
        }
        impl Drop for Switched<'_> {
            fn drop(&mut self) {
                let _ = self.to(true);
            }
        }

        let policy = &firewall.policy;
        let connected = unsafe { policy.CurrentProfileTypes() }.unwrap();
        let mut profiles = vec![
            NET_FW_PROFILE2_DOMAIN,
            NET_FW_PROFILE2_PRIVATE,
            NET_FW_PROFILE2_PUBLIC,
        ];
        profiles.retain(|profile| connected & profile.0 != 0);
        assert!(!profiles.is_empty());
        let switched = Switched(policy, profiles);
        switched.to(false).unwrap();
        let problem = firewall.problem();
        switched.to(true).unwrap();
        println!("switched off: {problem:?}");
        assert!(matches!(
            problem,
            Ok(Some(Problem::Off {
                by_policy: false,
                ..
            }))
        ));
        assert_eq!(firewall.problem(), Ok(None));
    }
}
