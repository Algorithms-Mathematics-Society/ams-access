//! Ways to the exam server that the exam firewall cuts off. It lets through the
//! server's own addresses and the plain DNS servers of the network. A VPN, a
//! proxy or a DNS program on this computer talks to addresses of its own, which
//! are blocked, and the candidate would be offline without a word. The
//! connection check says so before the lockdown. It stops nobody.
//!
//! DNS over TLS of systemd-resolved is not among them: it asks the same servers,
//! and the firewall lets their port for it through.
use std::ffi::CStr;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, UdpSocket};
use std::path::Path;

/// Plain-English warnings, empty when the way to the exam server looks direct.
pub fn network_path_warnings() -> Vec<String> {
    let mut warnings = Vec::new();
    let gnome = |key: &str| super::read_setting("get", "org.gnome.system.proxy", key);
    if proxy_enabled(gnome, |name| std::env::var(name).ok()) {
        warnings.push("A web proxy is turned on for this computer. Exam protection blocks traffic through it, so AMS Access would lose its connection. Turn it off in the network settings, or ask your invigilator.".to_string());
    }
    let routes = std::fs::read_to_string("/proc/net/route").unwrap_or_default();
    if let Some(vpn) = outgoing_interface()
        .filter(|name| is_vpn(&Path::new("/sys/class/net").join(name), name, &routes))
    {
        warnings.push(format!("A VPN ({vpn}) is carrying the internet traffic of this computer. Exam protection blocks it, so AMS Access would lose its connection. Disconnect the VPN before you continue."));
    }
    let [asked, resolved, network_manager] =
        super::RESOLV_CONFS.map(|file| super::nameservers_in(&[file]));
    let servers = servers_behind(
        &asked,
        &resolved,
        &network_manager,
        network_manager_dnsmasq(),
    );
    if let Some(server) = blocked_dns(&servers, is_this_computer) {
        warnings.push(format!("This computer looks up internet addresses through a program of its own ({server}), such as a DNS filter or an encrypted DNS program. Exam protection usually blocks it, and AMS Access would lose its connection. Turn that program off before you continue, or ask your invigilator."));
    }
    warnings
}

/// The proxy of the GNOME settings, which the page uses, or the one in the
/// environment, which the rest of the app uses.
fn proxy_enabled(
    gnome: impl Fn(&str) -> Option<String>,
    environment: impl Fn(&str) -> Option<String>,
) -> bool {
    let set = |value: Option<String>| value.is_some_and(|text| !matches!(text.trim(), "" | "''"));
    match gnome("mode").as_deref().map(str::trim) {
        Some("'manual'") => return true,
        // Without an address this only looks for a proxy, and seldom finds one.
        Some("'auto'") if set(gnome("autoconfig-url")) => return true,
        _ => {}
    }
    ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]
        .iter()
        .any(|name| set(environment(name)))
}

/// The interface that traffic to the internet leaves through, whichever table
/// or rule sends it there. Asks the kernel; nothing is sent.
fn outgoing_interface() -> Option<String> {
    // Addresses for documentation: they belong to nobody and take the way that
    // everything unknown takes.
    let ways: [(IpAddr, IpAddr); 2] = [
        (
            Ipv4Addr::UNSPECIFIED.into(),
            Ipv4Addr::new(192, 0, 2, 1).into(),
        ),
        (
            Ipv6Addr::UNSPECIFIED.into(),
            Ipv6Addr::new(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1).into(),
        ),
    ];
    ways.into_iter().find_map(|(any, internet)| {
        let socket = UdpSocket::bind((any, 0)).ok()?;
        socket.connect((internet, 9)).ok()?;
        interface_with(socket.local_addr().ok()?.ip())
    })
}

fn interface_with(address: IpAddr) -> Option<String> {
    let mut first: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: fills in one pointer, to a list that is freed below.
    if unsafe { libc::getifaddrs(&mut first) } != 0 {
        return None;
    }
    let mut next = first;
    let mut found = None;
    // SAFETY: the list ends with a null pointer. An address is of the type that
    // its family says, and a name ends in a zero byte.
    while let Some(entry) = unsafe { next.as_ref() } {
        next = entry.ifa_next;
        let family = unsafe { entry.ifa_addr.as_ref() }.map(|any| i32::from(any.sa_family));
        let own: Option<IpAddr> = match family {
            Some(libc::AF_INET) => {
                let v4 = unsafe { &*entry.ifa_addr.cast::<libc::sockaddr_in>() };
                Some(Ipv4Addr::from(u32::from_be(v4.sin_addr.s_addr)).into())
            }
            Some(libc::AF_INET6) => {
                let v6 = unsafe { &*entry.ifa_addr.cast::<libc::sockaddr_in6>() };
                Some(Ipv6Addr::from(v6.sin6_addr.s6_addr).into())
            }
            _ => None,
        };
        if own == Some(address) {
            let name = unsafe { CStr::from_ptr(entry.ifa_name) };
            found = Some(name.to_string_lossy().into_owned());
            break;
        }
    }
    // SAFETY: the list from above, once.
    unsafe { libc::freeifaddrs(first) };
    found
}

/// Whether an interface leads into a VPN, by what it is and not by its name:
/// each VPN program chooses its own. `about` is its folder in `/sys/class/net`.
fn is_vpn(about: &Path, name: &str, routes: &str) -> bool {
    let read = |file: &str| std::fs::read_to_string(about.join(file)).unwrap_or_default();
    const PPP: &str = "512";
    about.join("tun_flags").exists()
        || read("uevent").lines().any(|line| line == "DEVTYPE=wireguard")
        // A mobile or DSL modem is dialled the same way as an old VPN. Only the
        // VPN runs over another connection.
        || (read("type").trim() == PPP && has_gateway_besides(name, routes))
}

/// `/proc/net/route`: interface, destination, gateway, in hexadecimal digits.
fn has_gateway_besides(name: &str, routes: &str) -> bool {
    routes.lines().skip(1).any(|line| {
        let mut fields = line.split_whitespace();
        fields.next().is_some_and(|interface| interface != name)
            && fields.nth(1).is_some_and(|gateway| gateway != "00000000")
    })
}

/// The DNS servers that are asked in the end. The two programs that only pass
/// questions on, and tell which servers they ask, are looked through.
fn servers_behind(
    asked: &[String],
    resolved: &[String],
    network_manager: &[String],
    dnsmasq: bool,
) -> Vec<String> {
    asked
        .iter()
        .flat_map(|server| match server.as_str() {
            "127.0.0.53" | "127.0.0.54" => resolved.to_vec(),
            "127.0.0.1" | "127.0.1.1" | "::1" if dnsmasq => network_manager.to_vec(),
            _ => vec![server.clone()],
        })
        .collect()
}

/// A DNS server on this computer, when there is no other to fall back on.
fn blocked_dns(servers: &[String], here: impl Fn(IpAddr) -> bool) -> Option<&String> {
    let here = |server: &String| server.parse().is_ok_and(&here);
    servers.iter().all(here).then(|| servers.first()).flatten()
}

/// Only an address of this computer can be bound to.
fn is_this_computer(address: IpAddr) -> bool {
    address.is_loopback() || UdpSocket::bind((address, 0)).is_ok()
}

/// Whether NetworkManager runs a dnsmasq. It says so in its arguments.
fn network_manager_dnsmasq() -> bool {
    let Ok(processes) = std::fs::read_dir("/proc") else {
        return false;
    };
    processes.flatten().any(|process| {
        std::fs::read(process.path().join("cmdline")).is_ok_and(|arguments| {
            let arguments = String::from_utf8_lossy(&arguments);
            arguments
                .split('\0')
                .next()
                .is_some_and(|program| program.ends_with("dnsmasq"))
                && arguments.contains("NetworkManager")
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list(servers: &[&str]) -> Vec<String> {
        servers.iter().map(|server| server.to_string()).collect()
    }

    #[test]
    fn a_vpn_is_known_by_what_it_is() {
        const DIALLED: &str = "Iface\tDestination\tGateway\tFlags\n\
                               ppp0\t00000000\t00000000\t0001\n";
        const OVER_WIFI: &str = "Iface\tDestination\tGateway\tFlags\n\
                                 ppp0\t00000000\t00000000\t0001\n\
                                 wlp1s0\t00000000\t0100A8C0\t0003\n";
        let vpn = |files: &[(&str, &str)], routes| {
            let folder =
                std::env::temp_dir().join(format!("ams-net-{}", super::super::mint_token()));
            std::fs::create_dir(&folder).unwrap();
            for (name, content) in files {
                std::fs::write(folder.join(name), content).unwrap();
            }
            let vpn = is_vpn(&folder, "ppp0", routes);
            std::fs::remove_dir_all(folder).unwrap();
            vpn
        };
        // OpenVPN, WARP or Tailscale, then WireGuard under any name.
        assert!(vpn(&[("type", "65534\n"), ("tun_flags", "0x1002\n")], ""));
        assert!(vpn(
            &[
                ("type", "65534\n"),
                ("uevent", "DEVTYPE=wireguard\nINTERFACE=nordlynx\n")
            ],
            ""
        ));
        assert!(vpn(&[("type", "512\n")], OVER_WIFI));
        // The connection itself: a dialled modem, a built-in one, Wi-Fi.
        assert!(!vpn(&[("type", "512\n")], DIALLED));
        assert!(!vpn(
            &[("type", "65534\n"), ("uevent", "DEVTYPE=wwan\n")],
            OVER_WIFI
        ));
        assert!(!vpn(
            &[("type", "1\n"), ("uevent", "DEVTYPE=wlan\n")],
            OVER_WIFI
        ));
    }

    #[test]
    fn a_dns_program_is_reported_when_nothing_else_answers() {
        let here =
            |address: IpAddr| address.is_loopback() || address == IpAddr::from([192, 168, 1, 20]);
        let blocked = |asked: &[&str], resolved: &[&str], manager: &[&str], dnsmasq| {
            let servers = servers_behind(&list(asked), &list(resolved), &list(manager), dnsmasq);
            blocked_dns(&servers, here).cloned()
        };
        let router = &["192.168.1.1"][..];
        // The usual ones: a router, systemd-resolved, dnsmasq of NetworkManager.
        assert_eq!(blocked(router, &[], &[], false), None);
        assert_eq!(blocked(&["127.0.0.53"], router, router, false), None);
        assert_eq!(blocked(&["127.0.0.1"], &[], router, true), None);
        // dnscrypt-proxy, also behind systemd-resolved, and a filter on this
        // computer's own address. NetworkManager names the router all the same.
        assert_eq!(
            blocked(&["127.0.0.1"], router, router, false).unwrap(),
            "127.0.0.1"
        );
        assert_eq!(
            blocked(&["127.0.0.53"], &["127.0.2.1"], &[], false).unwrap(),
            "127.0.2.1"
        );
        assert_eq!(
            blocked(&["192.168.1.20"], &[], &[], false).unwrap(),
            "192.168.1.20"
        );
        // With a second server names are found, only slower.
        assert_eq!(
            blocked(&["127.0.0.1", "192.168.1.1"], &[], &[], false),
            None
        );
        // No network yet: something else says so.
        assert_eq!(blocked(&[], &[], &[], false), None);
        assert_eq!(blocked(&["127.0.0.53"], &[], &[], false), None);
    }

    #[test]
    fn a_proxy_that_is_used_is_reported() {
        let proxy = |mode: &str, url: &str, variable: Option<&str>| {
            proxy_enabled(
                |key| Some(if key == "mode" { mode } else { url }.to_string()),
                |name| {
                    variable
                        .filter(|_| name == "https_proxy")
                        .map(str::to_string)
                },
            )
        };
        assert!(proxy("'manual'", "''", None));
        assert!(proxy("'auto'", "'http://wpad/x.pac'", None));
        assert!(proxy("'none'", "''", Some("http://10.0.0.1:3128")));
        assert!(!proxy("'auto'", "''", None));
        assert!(!proxy("'none'", "'http://left.over/x.pac'", Some("")));
        assert!(!proxy_enabled(|_| None, |_| None));
    }

    #[test]
    fn this_computer_can_be_asked() {
        assert_eq!(
            interface_with(Ipv4Addr::LOCALHOST.into()).as_deref(),
            Some("lo")
        );
        assert!(is_this_computer(Ipv4Addr::LOCALHOST.into()));
        assert!(!is_this_computer(Ipv4Addr::new(192, 0, 2, 1).into()));
        // Whatever the answers are here, asking must not fail.
        let _ = network_path_warnings();
    }
}
