"""What the candidate's computer can reach, and the firewall that decides it."""

import json
import re
import socket
import subprocess
import urllib.request
from pathlib import Path

from e2e import lab

HELPER_SOCKET = Path("/run/ams-proctor.sock")
MARKER = Path("/run/ams-proctor.lock")
RESOLV_CONF = Path("/etc/resolv.conf")
UNIT = "ams-proctor-helper.service"
TIMEOUT = 1.5


def add_own_rules():
    """A firewall the candidate already had. The app must work beside it and
    leave it exactly as it was."""
    for tool, elsewhere in (("iptables", "198.51.100.0/24"), ("ip6tables", "2001:db8:bad::/48")):
        for rule in (
            ["-N", "OWN_RULES"],
            ["-A", "OUTPUT", "-j", "OWN_RULES"],
            ["-A", "OWN_RULES", "-d", elsewhere, "-j", "REJECT"],
            ["-A", "INPUT", "-p", "tcp", "--dport", "2222", "-j", "DROP"],
        ):
            subprocess.run([tool, *rule], check=True)


def rules():
    """Both tables as iptables-save prints them, without what changes by itself:
    the comment lines with the time, and the packet counters."""

    def saved(tool):
        done = subprocess.run([tool], capture_output=True, text=True, check=True)
        kept = [line for line in done.stdout.splitlines() if not line.startswith("#")]
        return re.sub(r"\[\d+:\d+\]", "[-]", "\n".join(kept))

    return {"ipv4": saved("iptables-save"), "ipv6": saved("ip6tables-save")}


def reload_firewall(saved):
    """What a restart of the computer's own firewall does: every rule is replaced
    by the saved ones."""
    for family, tool in (("ipv4", "iptables-restore"), ("ipv6", "ip6tables-restore")):
        table = re.search(r"^\*filter\n.*?^COMMIT$", saved[family], re.M | re.S).group()
        subprocess.run([tool], input=table.replace(" [-]", " [0:0]") + "\n", text=True, check=True)


def chain_rules(tool):
    done = subprocess.run([tool, "-S", "AMS_PROCTOR"], capture_output=True, text=True)
    return [line.removeprefix("-A AMS_PROCTOR ") for line in done.stdout.splitlines()[1:]]


def connect(address, port=lab.TCP_ECHO_PORT):
    return socket.create_connection((address, port), timeout=TIMEOUT)


def answers(connection):
    """Whether a connection still carries data both ways."""
    connection.settimeout(TIMEOUT)
    try:
        connection.sendall(b"ping\n")
        return connection.recv(5) == b"ping\n"
    except OSError:
        return False


def reaches(address, port=lab.TCP_ECHO_PORT):
    try:
        with connect(address, port) as connection:
            return port != lab.TCP_ECHO_PORT or answers(connection)
    except OSError:
        return False


def resolves(resolver, name=lab.API_HOST):
    """One plain DNS question over UDP to a given resolver."""
    labels = b"".join(bytes([len(part)]) + part.encode() for part in name.split("."))
    query = b"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00" + labels + b"\x00\x00\x01\x00\x01"
    family = socket.AF_INET6 if ":" in resolver else socket.AF_INET
    with socket.socket(family, socket.SOCK_DGRAM) as asker:
        asker.settimeout(TIMEOUT)
        try:
            asker.sendto(query, (resolver, 53))
            return asker.recv(512)[:2] == b"\x12\x34"
        except OSError:
            return False


def reachability():
    """The whole picture at once, so a failure shows everything that differs."""
    return {
        "exam server IPv4": reaches(lab.API_V4, 443),
        "exam server IPv6": reaches(lab.API_V6, 443),
        "voice relay": reaches(lab.RELAY_V4),
        "DNS IPv4": resolves(lab.DNS_V4),
        "DNS IPv6": resolves(lab.DNS_V6),
        "other port of the DNS server": reaches(lab.DNS_V4),
        "unlisted DNS server": resolves(lab.NEW_DNS_V4),
        "other host IPv4": reaches(lab.OTHER_V4),
        "other host IPv6": reaches(lab.OTHER_V6),
    }


LOCKED = {
    "exam server IPv4": True,
    "exam server IPv6": True,
    "voice relay": True,
    "DNS IPv4": True,
    "DNS IPv6": True,
    "other port of the DNS server": False,
    "unlisted DNS server": False,
    "other host IPv4": False,
    "other host IPv6": False,
}
OPEN = dict.fromkeys(LOCKED, True)


IPV6_NEIGHBOURS = (lab.API_V6, lab.DNS_V6, lab.OTHER_V6)


def remember_neighbours():
    """Keep the lab's IPv6 neighbours in the kernel for good, so that only
    scenario_ipv6_outlasts_the_neighbour_cache depends on finding them again."""
    for address in IPV6_NEIGHBOURS:
        reaches(address)
        known = ip("neigh", "show", address).split()
        link = known[known.index("lladdr") + 1]
        ip("neigh", "replace", address, "lladdr", link, "dev", "eth0", "nud", "permanent")


def forget_neighbours():
    for address in IPV6_NEIGHBOURS:
        ip("neigh", "del", address, "dev", "eth0")


def ip(*arguments):
    return subprocess.run(
        ["ip", "-6", *arguments], capture_output=True, text=True, check=True
    ).stdout


def use_resolvers(*addresses):
    RESOLV_CONF.write_text("".join(f"nameserver {address}\n" for address in addresses))


def exam_server(**order):
    """Ask the stand-in server what it saw, or set it up. Same host as the API,
    so it stays reachable while the exam firewall is up."""
    url = f"http://{lab.API_V4}:{lab.CONTROL_PORT}/"
    data = json.dumps(order).encode() if order else None
    with urllib.request.urlopen(url, data, timeout=10) as answer:
        return json.load(answer)


def use_default_resolvers():
    use_resolvers(lab.DNS_V4, lab.DNS_V6)


def flush_exam_rules():
    """Between scenarios only: a scenario checks the app's own cleanup itself."""
    for tool in ("iptables", "ip6tables"):
        while subprocess.run([tool, "-D", "OUTPUT", "-j", "AMS_PROCTOR"], capture_output=True).returncode == 0:
            pass
        for action in ("-F", "-X"):
            subprocess.run([tool, action, "AMS_PROCTOR"], capture_output=True, check=False)


def unix_connection():
    connection = socket.socket(socket.AF_UNIX)
    connection.settimeout(TIMEOUT)
    connection.connect(str(HELPER_SOCKET))
    return connection
