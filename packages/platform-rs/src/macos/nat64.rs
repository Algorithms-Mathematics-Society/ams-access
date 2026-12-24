//! The voice relay on a network without IPv4. Such networks (many phone
//! hotspots) reach IPv4 addresses through an IPv6 address that contains the
//! IPv4 one (NAT64, RFC 6052). Voice then talks to that address, so the exam
//! firewall has to know it.

use std::net::{Ipv4Addr, Ipv6Addr};

/// Where the four bytes of the IPv4 address are, for each length of prefix
/// (RFC 6052, 2.2). Byte 8 is always left out.
const PLACES: [[usize; 4]; 6] = [
    [4, 5, 6, 7],
    [5, 6, 7, 9],
    [6, 7, 9, 10],
    [7, 9, 10, 11],
    [9, 10, 11, 12],
    [12, 13, 14, 15],
];

/// Whether `v6` stands for `v4` on some NAT64 network.
fn stands_for(v6: Ipv6Addr, v4: Ipv4Addr) -> bool {
    let bytes = v6.octets();
    bytes[8] == 0 && (PLACES.iter()).any(|places| places.map(|place| bytes[place]) == v4.octets())
}

/// `relays`, and the IPv6 addresses this network has for them now. Only ones
/// that contain the relay's own address, whatever the network answers.
#[cfg(target_os = "macos")]
pub(super) fn with_nat64(relays: &[String]) -> Vec<String> {
    let mut all = relays.to_vec();
    for relay in relays {
        let Ok(v4) = relay.parse::<Ipv4Addr>() else {
            continue;
        };
        for v6 in synthesized(relay) {
            let entry = v6.to_string();
            if stands_for(v6, v4) && !all.contains(&entry) {
                all.push(entry);
            }
        }
    }
    all
}

/// What macOS uses on this network in place of an IPv4 address. Asked of
/// getaddrinfo(3) itself, as Apple advises: the standard library does not call
/// it for an address in numbers. Nothing on a network with IPv4.
#[cfg(target_os = "macos")]
fn synthesized(address: &str) -> Vec<Ipv6Addr> {
    let Ok(address) = std::ffi::CString::new(address) else {
        return Vec::new();
    };
    let mut hints: libc::addrinfo = unsafe { std::mem::zeroed() };
    hints.ai_family = libc::AF_UNSPEC;
    hints.ai_socktype = libc::SOCK_DGRAM;
    let mut list: *mut libc::addrinfo = std::ptr::null_mut();
    // SAFETY: the texts and the hints outlive the call, and `list` receives a
    // list that is only read below and then given back.
    let status =
        unsafe { libc::getaddrinfo(address.as_ptr(), c"3478".as_ptr(), &hints, &mut list) };
    let mut found = Vec::new();
    if status == 0 {
        let mut entry = list;
        while let Some(info) = unsafe { entry.as_ref() } {
            if info.ai_family == libc::AF_INET6 && !info.ai_addr.is_null() {
                // SAFETY: an AF_INET6 entry points to a sockaddr_in6.
                let socket = unsafe { info.ai_addr.cast::<libc::sockaddr_in6>().read_unaligned() };
                found.push(Ipv6Addr::from(socket.sin6_addr.s6_addr));
            }
            entry = info.ai_next;
        }
        unsafe { libc::freeaddrinfo(list) };
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    const RELAY: Ipv4Addr = Ipv4Addr::new(192, 0, 2, 33);

    #[test]
    fn every_place_of_the_standard_is_known() {
        // The table of RFC 6052, 2.4.
        for address in [
            "2001:db8:c000:221::",
            "2001:db8:1c0:2:21::",
            "2001:db8:122:c000:2:2100::",
            "2001:db8:122:3c0:0:221::",
            "2001:db8:122:344:c0:2:2100::",
            "2001:db8:122:344::192.0.2.33",
            "64:ff9b::192.0.2.33",
        ] {
            assert!(stands_for(address.parse().unwrap(), RELAY), "{address}");
        }
    }

    #[test]
    fn an_answer_for_another_address_opens_nothing() {
        for address in [
            "64:ff9b::192.0.2.34",
            "2001:4860:4860::8888",
            "::ffff:203.0.113.9",
            "fe80::1",
        ] {
            assert!(!stands_for(address.parse().unwrap(), RELAY), "{address}");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn a_network_with_ipv4_adds_nothing_it_should_not() {
        let relay = RELAY.to_string();
        let all = with_nat64(std::slice::from_ref(&relay));
        assert_eq!(all[0], relay);
        for extra in &all[1..] {
            assert!(stands_for(extra.parse().unwrap(), RELAY), "{extra}");
        }
    }
}
