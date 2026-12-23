//! Whether a connection the exam rules forbid still goes through.
//!
//! What Windows reports does not cover everything: another firewall can have
//! taken over, and a managed computer can ignore our rules without saying so.
//! So the app tries. It uses the router this computer already sends everything
//! through, so nobody else is contacted, and while the rules act nothing leaves
//! the computer at all: Windows refuses the connection itself.

use std::io::{Error, ErrorKind};
use std::net::{IpAddr, SocketAddr, TcpStream};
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

/// Tries `router`, unless the exam rules allow it.
pub(super) fn try_out(
    router: Option<IpAddr>,
    allowed: &[String],
    mut connect: impl FnMut(SocketAddr) -> Result<(), Error>,
) -> Reach {
    let Some(router) = router else {
        return Reach::Unknown;
    };
    if allowed.iter().any(|ip| ip.parse() == Ok(router)) {
        return Reach::Unknown;
    }
    PORTS
        .iter()
        .map(|&port| meaning(connect(SocketAddr::new(router, port))))
        .find(|reach| *reach != Reach::Unknown)
        .unwrap_or(Reach::Unknown)
}

pub(super) fn connect(address: SocketAddr) -> Result<(), Error> {
    TcpStream::connect_timeout(&address, LIMIT).map(drop)
}

/// The router for everything outside the own network, if there is one.
#[cfg(target_os = "windows")]
pub(super) fn router() -> Option<IpAddr> {
    use std::net::Ipv4Addr;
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
    // None at all when the way leads straight into a tunnel.
    (hop != 0).then(|| IpAddr::V4(Ipv4Addr::from(u32::from_be(hop))))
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

    #[test]
    fn a_router_the_exam_may_use_is_left_out() {
        let nobody = |_| panic!("allowed, so it proves nothing");
        let router = ROUTER.parse().ok();
        assert_eq!(try_out(router, &[ROUTER.into()], nobody), Reach::Unknown);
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
