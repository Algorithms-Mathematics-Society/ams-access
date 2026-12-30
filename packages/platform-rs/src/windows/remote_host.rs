//! Whether Windows takes Remote Desktop connections. Windows itself is asked:
//! a helper program can be slow on an old disk, and some computers forbid it.

const REMOTE_DESKTOP_PORT: u16 = 3389;
/// ERROR_NOT_SUPPORTED: the computer does not have this version of the protocol.
const NOT_SUPPORTED: u32 = 50;

/// `running`: the service of Remote Desktop runs. It also runs on computers that
/// take no connections, so the port decides, also when nothing is said about the
/// service. `listening` is only asked when it matters.
fn takes_connections(
    running: Option<bool>,
    listening: impl FnOnce() -> Option<bool>,
) -> Result<bool, &'static str> {
    if running == Some(false) {
        return Ok(false);
    }
    listening().ok_or("Windows did not list the open ports")
}

/// Windows keeps one list for each version of the internet protocol. Where version 6
/// is switched off its list may be refused: the list of version 4 is an answer then.
/// Without that one nothing is known, except on a computer that has only version 6.
fn known_ports(four: Result<Vec<u16>, u32>, six: Result<Vec<u16>, u32>) -> Option<Vec<u16>> {
    match (four, six) {
        (Ok(four), six) => Some([four, six.unwrap_or_default()].concat()),
        (Err(NOT_SUPPORTED), six) => six.ok(),
        (Err(_), _) => None,
    }
}

/// The port of a row in the tables of Windows: its first two bytes, highest first.
fn port(field: u32) -> u16 {
    let [high, low, ..] = field.to_le_bytes();
    u16::from_be_bytes([high, low])
}

#[cfg(target_os = "windows")]
pub fn detect_rdp_server() -> bool {
    let listening = || Some(native::listening_ports()?.contains(&REMOTE_DESKTOP_PORT));
    takes_connections(native::service_runs("TermService"), listening).unwrap_or_else(|error| {
        // Not known is not the same as no: the device check reports it.
        crate::process_runner::record_failure(error);
        false
    })
}

#[cfg(target_os = "windows")]
mod native {
    use super::{known_ports, port};
    use windows::core::{Owned, HSTRING, PCWSTR};
    use windows::Win32::Foundation::{
        ERROR_INSUFFICIENT_BUFFER, ERROR_SERVICE_DOES_NOT_EXIST, NO_ERROR,
    };
    use windows::Win32::NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID, MIB_TCPROW_OWNER_PID,
        MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    };
    use windows::Win32::Networking::WinSock::{AF_INET, AF_INET6};
    use windows::Win32::System::Services::{
        OpenSCManagerW, OpenServiceW, QueryServiceStatus, SC_MANAGER_CONNECT, SERVICE_QUERY_STATUS,
        SERVICE_RUNNING, SERVICE_STATUS,
    };

    /// Nothing when Windows does not say.
    pub fn service_runs(name: &str) -> Option<bool> {
        // SAFETY: the names outlive the calls, and both handles close themselves.
        unsafe {
            let manager = Owned::new(
                OpenSCManagerW(PCWSTR::null(), PCWSTR::null(), SC_MANAGER_CONNECT).ok()?,
            );
            let service = match OpenServiceW(*manager, &HSTRING::from(name), SERVICE_QUERY_STATUS) {
                Ok(service) => Owned::new(service),
                Err(error) if error.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => {
                    return Some(false)
                }
                Err(_) => return None,
            };
            let mut status = SERVICE_STATUS::default();
            QueryServiceStatus(*service, &mut status).ok()?;
            Some(status.dwCurrentState == SERVICE_RUNNING)
        }
    }

    /// The TCP ports on which any program of this computer waits for connections.
    pub fn listening_ports() -> Option<Vec<u16>> {
        let four = rows::<MIB_TCPROW_OWNER_PID>(
            AF_INET.0,
            std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table),
            |row| port(row.dwLocalPort),
        );
        let six = rows::<MIB_TCP6ROW_OWNER_PID>(
            AF_INET6.0,
            std::mem::offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
            |row| port(row.dwLocalPort),
        );
        known_ports(four, six)
    }

    /// The ports, or the number of the error with which Windows answers.
    fn rows<Row: Copy>(
        family: u16,
        first: usize,
        port: impl Fn(Row) -> u16,
    ) -> Result<Vec<u16>, u32> {
        // The list can grow between the question for its size and the list itself.
        let mut size = 16 * 1024;
        for _ in 0..8 {
            let mut table = vec![0u32; (size as usize).div_ceil(4)];
            size = (table.len() * 4) as u32;
            // SAFETY: the buffer holds `size` bytes and is aligned for the rows,
            // whose fields are at most four bytes wide.
            let answer = unsafe {
                GetExtendedTcpTable(
                    Some(table.as_mut_ptr().cast()),
                    &mut size,
                    false,
                    family.into(),
                    TCP_TABLE_OWNER_PID_LISTENER,
                    0,
                )
            };
            if answer == ERROR_INSUFFICIENT_BUFFER.0 {
                size = size.saturating_add(4 * 1024);
                continue;
            }
            if answer != NO_ERROR.0 {
                return Err(answer);
            }
            let room = (table.len() * 4 - first) / std::mem::size_of::<Row>();
            let count = (table[0] as usize).min(room);
            // SAFETY: Windows wrote `count` rows behind the number, inside the buffer.
            let row = |index| unsafe {
                let start = table.as_ptr().cast::<u8>().add(first).cast::<Row>();
                start.add(index).read_unaligned()
            };
            return Ok((0..count).map(|index| port(row(index))).collect());
        }
        Err(ERROR_INSUFFICIENT_BUFFER.0)
    }

    #[cfg(test)]
    mod tests {
        use super::{listening_ports, service_runs};
        use std::net::TcpListener;

        #[test]
        fn windows_names_the_ports_that_wait_and_forgets_the_closed_ones() {
            let four = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = four.local_addr().unwrap().port();
            assert!(listening_ports().unwrap().contains(&port));
            if let Ok(six) = TcpListener::bind("[::1]:0") {
                let port = six.local_addr().unwrap().port();
                assert!(listening_ports().unwrap().contains(&port));
            }
            drop(four);
            assert!(!listening_ports().unwrap().contains(&port));
        }

        #[test]
        fn a_long_list_of_ports_is_read_whole() {
            let many: Vec<_> = (0..900)
                .filter_map(|_| TcpListener::bind("127.0.0.1:0").ok())
                .collect();
            let ports = listening_ports().unwrap();
            for listener in &many {
                assert!(ports.contains(&listener.local_addr().unwrap().port()));
            }
        }

        #[test]
        fn windows_says_whether_a_service_runs() {
            assert_eq!(service_runs("RpcSs"), Some(true));
            assert_eq!(service_runs("AmsAccessNoSuchService"), Some(false));
        }

        #[test]
        fn the_answer_is_there_at_once_and_starts_no_program() {
            let budget = crate::process_runner::Budget::new(std::time::Duration::from_secs(5));
            let started = std::time::Instant::now();
            super::super::detect_rdp_server();
            assert!(started.elapsed() < std::time::Duration::from_secs(2));
            assert_eq!(budget.failure(), None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{known_ports, port, takes_connections, NOT_SUPPORTED, REMOTE_DESKTOP_PORT};

    #[test]
    fn both_the_service_and_the_port_are_needed() {
        assert_eq!(takes_connections(Some(true), || Some(true)), Ok(true));
        assert_eq!(takes_connections(Some(true), || Some(false)), Ok(false));
        assert_eq!(takes_connections(Some(false), || unreachable!()), Ok(false));
    }

    #[test]
    fn what_windows_does_not_say_is_never_taken_for_a_no() {
        assert_eq!(takes_connections(None, || Some(true)), Ok(true));
        assert_eq!(takes_connections(None, || Some(false)), Ok(false));
        assert!(takes_connections(None, || None).is_err());
        assert!(takes_connections(Some(true), || None).is_err());
    }

    /// Colleges switch version 6 of the internet protocol off.
    #[test]
    fn a_missing_list_of_version_6_does_not_take_the_answer_away() {
        const REFUSED: u32 = 87;
        let four = || Ok(vec![135, REMOTE_DESKTOP_PORT]);
        assert_eq!(
            known_ports(four(), Ok(vec![445])),
            Some(vec![135, 3389, 445])
        );
        for error in [REFUSED, NOT_SUPPORTED] {
            assert_eq!(known_ports(four(), Err(error)), Some(vec![135, 3389]));
        }
        // Version 4 is where Remote Desktop waits: without its list nothing is known.
        assert_eq!(known_ports(Err(REFUSED), Ok(vec![445])), None);
        assert_eq!(known_ports(Err(REFUSED), Err(REFUSED)), None);
        assert_eq!(known_ports(Err(NOT_SUPPORTED), Err(NOT_SUPPORTED)), None);
        assert_eq!(
            known_ports(Err(NOT_SUPPORTED), Ok(vec![445])),
            Some(vec![445])
        );
    }

    #[test]
    fn only_the_whole_port_number_counts() {
        // 3389 is 0x0D3D, 33890 is 0x8462; the other two bytes can hold anything.
        assert_eq!(port(0x0000_3D0D), REMOTE_DESKTOP_PORT);
        assert_eq!(port(0xFFFF_3D0D), REMOTE_DESKTOP_PORT);
        assert_eq!(port(0x0000_6284), 33890);
    }

    /// Slow disks and locked down computers made the whole device check fail here.
    #[test]
    fn the_checks_of_windows_start_no_helper_program() {
        let source = include_str!("mod.rs");
        for program in [
            "\"sc\"",
            "\"netstat\"",
            "\"tasklist\"",
            "\"reg\"",
            "\"powershell\"",
        ] {
            assert!(
                !source.contains(&format!("command({program})")),
                "{program}"
            );
        }
    }
}
