//! Whether a connection the exam rules forbid still goes through.
//!
//! What Windows reports does not cover everything: another firewall can have
//! taken over, and a managed computer can ignore our rules without saying so.
//! So the app tries. It uses the router this computer already sends everything
//! through, so nobody else is contacted, and while the rules act nothing leaves
//! the computer at all: Windows refuses the connection itself.

use std::io::{Error, ErrorKind};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Reach {
    /// Windows refused it. The rules act.
    Blocked,
    /// It left the computer.
    LetOut,
    /// Nothing answered: a slow network, none at all, or a silent router.
    Unknown,
}

/// Web and name service ports, where a router answers yes or no.
const PORTS: [u16; 3] = [443, 80, 53];
const LIMIT: Duration = Duration::from_secs(1);

/// Only an answer counts, so a slow or missing network says nothing.
fn meaning<T>(result: Result<T, Error>) -> Reach {
    match result.map_err(|error| error.kind()) {
        // Also a refusal is an answer from outside.
        Ok(_) | Err(ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset) => Reach::LetOut,
        // Windows says this (10013) when one of its rules blocks a connection.
        Err(ErrorKind::PermissionDenied) => Reach::Blocked,
        Err(_) => Reach::Unknown,
    }
}

/// Tries `router`. The exam rules name addresses and never ports: they allow
/// every port of an address in `allowed` and block every port of any other one.
/// So an allowed address is left out whole, as when the exam server is reached
/// through the router. Name lookups need no exception, as a service of Windows
/// makes them and not this program: port 53 of a router that is also the name
/// server is blocked for us like any other. Without anything left to try
/// nothing is known.
pub(super) fn try_out(
    router: Option<IpAddr>,
    allowed: &[String],
    mut connect: impl FnMut(SocketAddr) -> Result<(), Error>,
) -> Reach {
    let Some(router) = router.map(|ip| ip.to_canonical()) else {
        return Reach::Unknown;
    };
    let allows = |ip: &String| {
        ip.parse::<IpAddr>()
            .is_ok_and(|ip| ip.to_canonical() == router)
    };
    if allowed.iter().any(allows) {
        return Reach::Unknown;
    }
    PORTS
        .iter()
        .map(|&port| meaning(connect(SocketAddr::new(router, port))))
        .find(|reach| *reach != Reach::Unknown)
        .unwrap_or(Reach::Unknown)
}

/// The next hop on the way out, if it is another computer. Windows never blocks
/// what stays on this one, so an address of its own proves nothing: a program
/// for virtual computers or a VPN can be the way out.
fn another_computer(hop: Ipv4Addr, own: &[IpAddr]) -> Option<IpAddr> {
    // None at all when the way leads straight into a tunnel.
    let nobody = hop.is_unspecified() || hop.is_loopback() || own.contains(&hop.into());
    (!nobody).then_some(IpAddr::V4(hop))
}

#[cfg(target_os = "windows")]
pub(super) fn check(allowed: &[String]) -> Reach {
    try_out(router(), allowed, connect)
}

pub(super) fn connect(address: SocketAddr) -> Result<(), Error> {
    TcpStream::connect_timeout(&address, LIMIT).map(drop)
}

/// The router for everything outside the own network, if there is one. IPv4
/// only: a network without it has no router we can try.
#[cfg(target_os = "windows")]
pub(super) fn router() -> Option<IpAddr> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::NetworkManagement::IpHelper::{GetBestRoute2, MIB_IPFORWARD_ROW2};
    use windows::Win32::Networking::WinSock::{AF_INET, SOCKADDR_INET};

    // An address reserved for documentation. Windows only looks up the way.
    let mut outside = SOCKADDR_INET::default();
    outside.Ipv4.sin_family = AF_INET;
    outside.Ipv4.sin_addr.S_un.S_addr = u32::from(Ipv4Addr::new(192, 0, 2, 1)).to_be();
    let mut route = MIB_IPFORWARD_ROW2::default();
    let mut source = SOCKADDR_INET::default();
    let result = unsafe { GetBestRoute2(None, 0, None, &outside, 0, &mut route, &mut source) };
    if result != ERROR_SUCCESS {
        return None;
    }
    let hop = unsafe { route.NextHop.Ipv4.sin_addr.S_un.S_addr };
    another_computer(Ipv4Addr::from(u32::from_be(hop)), &own_addresses()?)
}

/// The IPv4 addresses of this computer, or `None` when Windows does not say.
#[cfg(target_os = "windows")]
fn own_addresses() -> Option<Vec<IpAddr>> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::NetworkManagement::IpHelper::{
        FreeMibTable, GetUnicastIpAddressTable, MIB_UNICASTIPADDRESS_TABLE,
    };
    use windows::Win32::Networking::WinSock::AF_INET;

    let mut table: *mut MIB_UNICASTIPADDRESS_TABLE = std::ptr::null_mut();
    if unsafe { GetUnicastIpAddressTable(AF_INET, &mut table) } != ERROR_SUCCESS {
        return None;
    }
    unsafe {
        let count = (*table).NumEntries as usize;
        let rows = std::slice::from_raw_parts((&raw const (*table).Table).cast(), count);
        let address =
            |row: &windows::Win32::NetworkManagement::IpHelper::MIB_UNICASTIPADDRESS_ROW| {
                let ip = row.Address.Ipv4.sin_addr.S_un.S_addr;
                IpAddr::V4(Ipv4Addr::from(u32::from_be(ip)))
            };
        let own = rows.iter().map(address).collect();
        FreeMibTable(table.cast());
        Some(own)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROUTER: &str = "192.168.1.1";

    fn answers(kinds: [Option<ErrorKind>; 3]) -> (Reach, usize) {
        let mut tried = 0;
        let reach = try_out(ROUTER.parse().ok(), &["203.0.113.10".into()], |address| {
            assert_eq!(address.ip().to_string(), ROUTER);
            tried += 1;
            kinds[tried - 1].map_or(Ok(()), |kind| Err(kind.into()))
        });
        (reach, tried)
    }

    #[test]
    fn a_refusal_by_windows_is_proof_and_nothing_else_is_tried() {
        let kinds = [Some(ErrorKind::PermissionDenied); 3];
        assert_eq!(answers(kinds), (Reach::Blocked, 1));
    }

    #[test]
    fn any_answer_from_the_router_means_it_got_out() {
        let slow = Some(ErrorKind::TimedOut);
        assert_eq!(answers([None, None, None]), (Reach::LetOut, 1));
        let refused = Some(ErrorKind::ConnectionRefused);
        assert_eq!(answers([slow, refused, None]), (Reach::LetOut, 2));
        assert_eq!(answers([slow, slow, None]), (Reach::LetOut, 3));
    }

    #[test]
    fn a_slow_or_missing_network_says_nothing() {
        for kind in [
            ErrorKind::TimedOut,
            ErrorKind::HostUnreachable,
            ErrorKind::NetworkUnreachable,
            ErrorKind::NetworkDown,
            ErrorKind::AddrNotAvailable,
            ErrorKind::Other,
        ] {
            assert_eq!(answers([Some(kind); 3]), (Reach::Unknown, 3), "{kind:?}");
        }
        let nobody = |_| panic!("no router, so nothing to try");
        assert_eq!(try_out(None, &[], nobody), Reach::Unknown);
    }

    /// As in a lab whose router passes the exam server on. The rules allow all
    /// of its ports, so none may be tried.
    #[test]
    fn a_router_the_exam_may_use_is_left_out_with_every_port() {
        for (router, allowed) in [
            (ROUTER, ROUTER),
            (ROUTER, "::ffff:192.168.1.1"),
            ("fd00::1", "fd00:0:0::1"),
        ] {
            let nobody = |to| panic!("{to} is allowed, so it proves nothing");
            let allowed = ["203.0.113.10".to_owned(), allowed.to_owned()];
            let got = try_out(router.parse().ok(), &allowed, nobody);
            assert_eq!(got, Reach::Unknown, "{router}");
        }
    }

    /// Another network, with another name server and router: what counts is what
    /// the rules allow at that moment.
    #[test]
    fn addresses_allowed_later_are_left_out_from_then_on() {
        let answers = |_| Ok(());
        let mut allowed = vec!["203.0.113.10".to_owned()];
        let router = ROUTER.parse().ok();
        assert_eq!(try_out(router, &allowed, answers), Reach::LetOut);
        allowed.push(ROUTER.to_owned());
        assert_eq!(try_out(router, &allowed, answers), Reach::Unknown);
        let other = "10.0.0.1".parse().ok();
        assert_eq!(try_out(other, &allowed, answers), Reach::LetOut);
    }

    #[test]
    fn this_computer_is_never_tried() {
        let own = ["192.168.1.1".parse().unwrap()];
        for hop in ["0.0.0.0", "127.0.0.1", "127.8.0.1", "192.168.1.1"] {
            assert_eq!(another_computer(hop.parse().unwrap(), &own), None, "{hop}");
        }
        let router = "192.168.1.254";
        assert_eq!(
            another_computer(router.parse().unwrap(), &own),
            router.parse().ok()
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_lists_the_addresses_of_this_computer() {
        let own = own_addresses().unwrap();
        assert!(own.contains(&"127.0.0.1".parse().unwrap()), "{own:?}");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_router_is_an_address_of_another_computer() {
        if let Some(router) = router() {
            assert!(
                !router.is_unspecified() && !router.is_loopback(),
                "{router}"
            );
            assert_ne!(router.to_string(), "192.0.2.1");
        }
    }
}
