"""The exam firewall, through the real app, helper, polkit and iptables."""

import json
import os
import shutil
import signal
import subprocess
import time
from pathlib import Path

from e2e import computer, desktop, lab, network
from e2e.neighbour import neighbour
from e2e.network import LOCKED, OPEN, reachability
from e2e.waiting import until

ALLOW = {"allowedDomains": [lab.API_HOST]}

CLIENT_CONFIG = Path("/etc/ams-access/network-helper-client.conf")

DNS_FOLLOWED = 20  # The app looks for new DNS servers every 10 s.


def expected_chain(tool):
    """The design in helper.rs: loopback, exam server and relay on every port,
    resolvers on DNS ports only, what IPv6 needs on its own link, nothing else."""
    local_link = []
    if tool == "iptables":
        full, resolver = [f"{lab.API_V4}/32", f"{lab.RELAY_V4}/32"], f"{lab.DNS_V4}/32"
    else:
        full, resolver = [f"{lab.API_V6}/128"], f"{lab.DNS_V6}/128"
        # Multicast membership, routers and neighbours, and DHCPv6.
        kinds = (131, 132, 133, 135, 136, 143)
        local_link = [f"-p ipv6-icmp -m icmp6 --icmpv6-type {kind} -j ACCEPT" for kind in kinds]
        local_link.append("-d ff02::1:2/128 -p udp -m udp --sport 546 --dport 547 -j ACCEPT")
    return [
        "-o lo -j ACCEPT",
        *(f"-d {address} -j ACCEPT" for address in full),
        f"-d {resolver} -p udp -m udp --dport 53 -j ACCEPT",
        f"-d {resolver} -p tcp -m tcp --dport 53 -j ACCEPT",
        f"-d {resolver} -p tcp -m tcp --dport 853 -j ACCEPT",
        *local_link,
        "-j DROP",
    ]


def with_helper(bench):
    page = bench.open_app()
    page.sees("Enter the email you registered with")
    page.must("install_network_helper")
    return page


def lock(page):
    page.must("enable_network_lockdown", True, **ALLOW)


def scenario_lock_and_release(bench):
    before = network.rules()
    with bench.step("before: everything is reachable"):
        assert reachability() == OPEN, reachability()
    with bench.step("the helper installs through pkexec"):
        page = with_helper(bench)
    bench.check("the helper answers the app", page.invoke("network_helper_running"), {"ok": True})
    bench.check("installing changes no rule", network.rules(), before)

    old_api, old_other = network.connect(lab.API_V4), network.connect(lab.OTHER_V4)
    old_other_v6 = network.connect(lab.OTHER_V6)
    with bench.step("the lockdown engages"):
        lock(page)
    bench.check("during: only the exam is reachable", reachability(), LOCKED)
    for tool in ("iptables", "ip6tables"):
        bench.check(f"the {tool} chain is as designed", network.chain_rules(tool), expected_chain(tool))
        bench.check(
            f"it is the first {tool} OUTPUT rule",
            subprocess.run([tool, "-S", "OUTPUT", "1"], capture_output=True, text=True).stdout.strip(),
            "-A OUTPUT -j AMS_PROCTOR",
        )
    bench.check("an open connection to the exam server survives", network.answers(old_api), True)
    bench.check("an open connection elsewhere is cut", network.answers(old_other), False)
    bench.check("an open IPv6 connection elsewhere is cut", network.answers(old_other_v6), False)

    with bench.step("engaging twice is harmless"):
        lock(page)
    bench.check("still only one chain", network.chain_rules("iptables"), expected_chain("iptables"))

    with bench.step("the lockdown releases"):
        page.must("disable_network_lockdown", True)
    bench.check("after: the rules are exactly as before", network.rules(), before)
    bench.check("after: everything is reachable", reachability(), OPEN)
    bench.check("no marker is left", network.MARKER.exists(), False)


def scenario_ipv6_outlasts_the_neighbour_cache(bench):
    """An exam takes hours; the kernel forgets a neighbour's address in minutes
    and asks again with ICMPv6, which has to pass the exam firewall too."""

    def after_forgetting():
        network.forget_neighbours()
        return {name: works for name, works in reachability().items() if "IPv6" in name}

    with bench.step("before: a forgotten neighbour is found again"):
        assert after_forgetting() == {name: True for name in OPEN if "IPv6" in name}
    network.remember_neighbours()
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
    bench.check(
        "during: a forgotten neighbour is found again",
        after_forgetting(),
        {name: works for name, works in LOCKED.items() if "IPv6" in name},
    )


def scenario_helper_killed_during_the_exam(bench):
    before = network.rules()
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
        during = network.rules()
    with bench.step("the helper is killed and comes back"):
        first = computer.helper_pid()
        os.kill(first, signal.SIGKILL)
        meanwhile = reachability()
        until(lambda: computer.helper_pid() not in (None, first), "a new helper")
        until(lambda: page.invoke("network_helper_running") == {"ok": True}, "its answer")
    bench.check("only the exam was reachable meanwhile", meanwhile, LOCKED)
    bench.check("the rules are the same", network.rules(), during)
    bench.check("only the exam is reachable", reachability(), LOCKED)
    with bench.step("the same app can still release"):
        page.must("disable_network_lockdown", True)
    bench.check("after: the rules are exactly as before", network.rules(), before)


def scenario_app_killed_during_the_exam(bench):
    before = network.rules()
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
    with bench.step("a crash does not open the internet"):
        desktop.kill_app()
        assert reachability() == LOCKED, reachability()
    with bench.step("the next start puts the network back"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        until(lambda: network.rules() == before, "the original rules")
    bench.check("everything is reachable", reachability(), OPEN)
    bench.check("nothing is left to recover", page.invoke("network_helper_running"), {"ok": True})


def scenario_desktop_session_lost_during_the_exam(bench):
    """Logging out removes the folder with the token that ends the lockdown."""
    before = network.rules()
    token = Path(desktop.ENVIRONMENT["XDG_RUNTIME_DIR"]) / "ams-access/session-token"
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
        assert token.exists(), f"no {token}"
    with bench.step("the desktop session ends with everything in it"):
        subprocess.run(["pkill", "-KILL", "-u", desktop.USER], check=False)
        desktop.wait_until_closed()
        bench.desktop.stop()
        shutil.rmtree(desktop.ENVIRONMENT["XDG_RUNTIME_DIR"])
        assert reachability() == LOCKED, reachability()
    with bench.step("the next session puts the network back, with no password"):
        bench.desktop.start()
        with computer.polkit_says_no():
            page = bench.open_app()
            page.sees("Enter the email you registered with")
            until(lambda: network.rules() == before, "the original rules")
    bench.check("everything is reachable", reachability(), OPEN)
    with bench.step("the next exam can lock and release"):
        lock(page)
        page.must("disable_network_lockdown", True)
    bench.check("the rules are exactly as before", network.rules(), before)


def ask_as_another_program(request):
    """One question to the helper from a second program of the same person. The helper
    is told that this program is the app, so that only the owner rule can refuse it."""
    program = os.path.realpath("/usr/bin/python3")
    question = (
        "import socket, sys\n"
        "s = socket.socket(socket.AF_UNIX); s.settimeout(15)\n"
        "s.connect(sys.argv[1]); s.sendall(sys.stdin.buffer.read())\n"
        "print(s.makefile().readline())\n"
    )
    app = CLIENT_CONFIG.read_bytes()
    try:
        CLIENT_CONFIG.write_text(program)
        done = subprocess.run(
            desktop.as_candidate(program, "-c", question, str(network.HELPER_SOCKET)),
            input=json.dumps(request) + "\n",
            capture_output=True,
            text=True,
            check=True,
        )
    finally:
        CLIENT_CONFIG.write_bytes(app)
    return json.loads(done.stdout)


def scenario_second_program_of_the_same_person(bench):
    """It can read the token. The lockdown of an app that runs is still not its own."""
    before = network.rules()
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
        during = network.rules()
        token = Path(desktop.ENVIRONMENT["XDG_RUNTIME_DIR"]) / "ams-access/session-token"
        known = {"token": token.read_text().strip()}
    for request in (
        {"cmd": "disable", **known},
        {"cmd": "enable", "ips": [lab.OTHER_V4], "resolvers": [], **known},
    ):
        with bench.step(f"another program asks the helper to {request['cmd']}"):
            answer = ask_as_another_program(request)
            assert "held_by_another_app" in answer.get("error", ""), answer
        bench.check("the rules are the same", network.rules(), during)
    with bench.step("the app itself can release"):
        page.must("disable_network_lockdown", True)
    bench.check("the rules are exactly as before", network.rules(), before)


def scenario_second_person_on_the_computer(bench):
    """The firewall is one for the whole computer, and belongs to the first app."""
    before = network.rules()
    with bench.step("the first person's exam firewall is up"):
        page = with_helper(bench)
        lock(page)
        during = network.rules()
    with neighbour(bench.folder) as other:
        with bench.step("a second person opens the app and wants a lockdown too"):
            answer = other.invoke("enable_network_lockdown", **ALLOW)
            assert "Another AMS Access app on this computer" in answer.get("error", ""), answer
        with bench.step("and wants to end it"):
            bench.observe("answer to the second person", other.invoke("disable_network_lockdown"))
        bench.check("the rules are the first person's", network.rules(), during)
        bench.check("only the exam is reachable", reachability(), LOCKED)
        with bench.step("the first app dies, and the network comes back with the second one open"):
            desktop.kill_app()
            until(lambda: network.rules() == before, "the original rules", 40)
        with bench.step("now the second person can lock and release"):
            answer = other.invoke("enable_network_lockdown", **ALLOW)
            assert answer == {"ok": True}, answer
            assert reachability() == LOCKED, reachability()
            answer = other.invoke("disable_network_lockdown")
            assert answer == {"ok": True}, answer
    bench.check("the rules are exactly as before", network.rules(), before)


HELPER = Path("/usr/local/lib/ams-access/ams-access-networkhelper")
PACKAGED_HELPER = Path("/usr/lib/AMS Access/helpers/ams-access-networkhelper")


def use_another_helper():
    """The helper of an earlier version, as far as the package can tell: it compares
    the files. This one does the same work and has one byte more."""
    other = HELPER.with_suffix(".lab")
    other.write_bytes(HELPER.read_bytes() + b"\0")
    shutil.copystat(HELPER, other)
    first = computer.helper_pid()
    other.replace(HELPER)
    subprocess.run(["systemctl", "try-restart", network.UNIT], check=True)
    until(lambda: computer.helper_pid() not in (None, first), "the other helper to run")
    until(network.HELPER_SOCKET.exists, "its socket")


def scenario_upgrade_brings_the_new_helper(bench):
    """The helper is installed once, by the app. The package updates it."""
    before = network.rules()
    with bench.step("another version has installed its helper"):
        with_helper(bench)
        desktop.close_app()
        use_another_helper()
    check_upgrade(bench)
    with bench.step("the lockdown engages, with no password"), computer.polkit_says_no():
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        lock(page)
    bench.check("during: only the exam is reachable", reachability(), LOCKED)
    with bench.step("the lockdown releases"):
        page.must("disable_network_lockdown", True)
    bench.check("after: the rules are exactly as before", network.rules(), before)


def scenario_upgrade_during_the_exam(bench):
    """The app crashed, and the system installs the update before it is opened again."""
    before = network.rules()
    with bench.step("the app locks with the helper of another version and is killed"):
        page = with_helper(bench)
        use_another_helper()
        lock(page)
        desktop.kill_app()
    check_upgrade(bench)
    bench.check("the exam firewall is still up", reachability(), LOCKED)
    with bench.step("the next start puts the network back, with no password"), computer.polkit_says_no():
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        until(lambda: network.rules() == before, "the original rules")
    bench.check("everything is reachable", reachability(), OPEN)


def check_upgrade(bench):
    old_helper, old_pid = HELPER.read_bytes(), computer.helper_pid()
    with bench.step("the package is upgraded"):
        desktop.install_package(bench.package)
        until(lambda: computer.helper_pid() not in (None, old_pid), "the new helper to run")
        until(network.HELPER_SOCKET.exists, "its socket")
    bench.check("the helper is another one now", HELPER.read_bytes() != old_helper, True)
    bench.check("it is the one of the package", HELPER.read_bytes() == PACKAGED_HELPER.read_bytes(), True)


def scenario_no_app_left_during_the_exam(bench):
    """The app and its watchdog end, and nobody opens the app again."""
    before = network.rules()
    with bench.step("the exam firewall is up"):
        lock(with_helper(bench))
    with bench.step("everything of the app is killed"):
        subprocess.run(["pkill", "-KILL", "-u", desktop.USER, "ams-"], check=False)
        desktop.wait_until_closed()
        time.sleep(10)
        assert reachability() == LOCKED, reachability()
    with bench.step("the helper puts the network back by itself"):
        until(lambda: network.rules() == before, "the original rules", 60)
    bench.check("everything is reachable", reachability(), OPEN)


def scenario_ways_the_firewall_would_cut_off(bench):
    """The connection check names them before the lockdown. It stops nobody."""
    with bench.step("a plain network has no warning"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        page.must("get_network_path_warnings", [])
        page.must("network_login_page", False, apiUrl=f"https://{lab.API_HOST}")
    with bench.step("a proxy is named"):
        desktop.gsettings("set", "org.gnome.system.proxy", "mode", "'manual'")
        said = page.invoke("get_network_path_warnings")["ok"]
        assert len(said) == 1 and "proxy" in said[0], said
        desktop.gsettings("reset", "org.gnome.system.proxy", "mode")
    with bench.step("a DNS program on this computer is named"):
        network.use_resolvers("127.0.0.2")
        said = page.invoke("get_network_path_warnings")["ok"]
        assert len(said) == 1 and "127.0.0.2" in said[0], said
        network.use_default_resolvers()
    with bench.step("the login page of a Wi-Fi is told from the exam server"):
        page.must("network_login_page", True, apiUrl=f"https://{lab.LOGIN_PAGE_HOST}")
    bench.check("afterwards nothing is said", page.invoke("get_network_path_warnings"), {"ok": []})


def scenario_quit_during_the_exam(bench):
    before = network.rules()
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
    with bench.step("closing the window restores the network before the app ends"):
        desktop.close_app()
    bench.check("the rules are exactly as before", network.rules(), before)


def scenario_terminated_during_the_exam(bench):
    """Logging out or shutting down: no window is closed first."""
    before = network.rules()
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
    with bench.step("the app is asked to end"):
        desktop.terminate_app()
    bench.check("the rules are exactly as before", network.rules(), before)


def scenario_dns_change_during_the_exam(bench):
    """The candidate moves to another Wi-Fi: names must work again by themselves."""
    before = network.rules()
    bench.check("before: the other DNS server has more than DNS", network.reaches(lab.NEW_DNS_V4), True)
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
    with bench.step("another network's DNS server works by itself"):
        network.use_resolvers(lab.NEW_DNS_V4)
        until(lambda: network.resolves(lab.NEW_DNS_V4), "an answer from the new DNS server", DNS_FOLLOWED)
        # The helper changes the IPv4 rules first and the IPv6 rules right after.
        until(lambda: str(lab.DNS_V6) not in network.rules()["ipv6"], "the change of the IPv6 rules", 1)
    moved = {"DNS IPv4": False, "DNS IPv6": False, "unlisted DNS server": True}
    bench.check("the old DNS servers are closed, nothing else opens", reachability(), LOCKED | moved)
    bench.check("the new server is open for DNS only", network.reaches(lab.NEW_DNS_V4), False)
    stability = page.invoke("check_network_stability", host="", apiUrl=f"https://{lab.API_HOST}")
    bench.check("the app finds the exam server by name", stability["ok"]["reachable"], True)
    with bench.step("the lockdown releases"):
        page.must("disable_network_lockdown", True)
    bench.check("the rules are exactly as before", network.rules(), before)
    network.use_default_resolvers()
    time.sleep(DNS_FOLLOWED)
    bench.check("a later change of DNS brings no rule back", network.rules(), before)


def scenario_strangers_cannot_command_the_helper(bench):
    with bench.step("the exam firewall is up"):
        page = with_helper(bench)
        lock(page)
        during = network.rules()
    script = (
        "import socket; s = socket.socket(socket.AF_UNIX); s.settimeout(3);"
        f"s.connect({str(network.HELPER_SOCKET)!r}); s.sendall(b'{json.dumps({'cmd': 'disable', 'token': ''})}\\n');"
        "print(s.recv(200))"
    )
    done = subprocess.run(desktop.as_candidate("python3", "-c", script), capture_output=True, text=True)
    bench.check("another program gets no yes", '"ok":true' in done.stdout, False)
    bench.check("the rules are the same", network.rules(), during)
    bench.check("the token is private", oct(network.MARKER.stat().st_mode & 0o777), "0o600")
    with bench.step("too many idle strangers do not lock the app out"):
        idle = [network.unix_connection() for _ in range(20)]
        until(lambda: page.invoke("network_helper_running") == {"ok": True}, "the helper's answer")
        for connection in idle:
            connection.close()


def scenario_refused_prompt(bench):
    before = network.rules()
    with bench.step("the candidate refuses the administrator prompt"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        with computer.polkit_says_no():
            answer = page.invoke("install_network_helper")
    bench.check("the app says why", answer.get("error") in ("admin_auth_failed", "admin_auth_cancelled"), True)
    bench.observe("answer to a refused prompt", answer)
    began = time.monotonic()
    answer = page.invoke("enable_network_lockdown", **ALLOW)
    bench.check("no lockdown is claimed without a helper", "ok" in answer, False)
    bench.check("and it fails quickly", time.monotonic() - began < 10, True)
    bench.check("no rule changed", network.rules(), before)
