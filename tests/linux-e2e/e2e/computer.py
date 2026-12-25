"""System side of the candidate's computer: what root sets up before a session."""

import grp
import os
import shutil
import subprocess
from contextlib import contextmanager
from pathlib import Path

from e2e import desktop, lab, network
from e2e.waiting import until

SUITE = Path(__file__).resolve().parent.parent
# The candidate types an administrator password into polkit's prompt. The lab
# has nobody to type, so polkit itself says yes; pkexec and its checks are real.
POLKIT_YES = f"""[The candidate approves the prompt]
Identity=unix-user:{desktop.USER}
Action=org.freedesktop.policykit.exec
ResultAny=yes
"""
READY = Path("/run/lab-is-set-up")
# Makes camera frames like those of a real camera, see stand_ins/labdmabuf.c.
UDMABUF = Path("/dev/udmabuf")
POLKIT_RULE = Path("/etc/polkit-1/localauthority/50-local.d/lab.pkla")


def set_up(logs):
    """Once per container: a second suite run in the same one finds it done."""
    if READY.exists():
        return
    trust_lab_certificate()
    network.use_default_resolvers()
    network.add_own_rules()
    subprocess.run(["ip", "route", "replace", f"{lab.RELAY_V4}/32", "via", lab.API_V4], check=True)
    shutil.copy(SUITE / "stand_ins/systemctl", "/usr/local/bin/systemctl")
    Path("/run/systemd/system").mkdir(parents=True, exist_ok=True)
    if UDMABUF.exists():
        let_candidate_open(UDMABUF)
    start_polkit(logs)
    READY.touch()


def let_candidate_open(device):
    """Through its group, in this container only: the device itself stays as it is."""
    number = device.stat().st_gid
    try:
        group = grp.getgrgid(number).gr_name
    except KeyError:
        group = "lab-device"
        subprocess.run(["groupadd", "--gid", str(number), group], check=True)
    subprocess.run(["usermod", "--append", "--groups", group, desktop.USER], check=True)


def trust_lab_certificate():
    shutil.copy("/lab/ca.pem", "/usr/local/share/ca-certificates/lab.crt")
    subprocess.run(["update-ca-certificates"], check=True, capture_output=True)


@contextmanager
def polkit_says_no():
    POLKIT_RULE.write_text(POLKIT_YES.replace("ResultAny=yes", "ResultAny=no"))
    try:
        yield
    finally:
        POLKIT_RULE.write_text(POLKIT_YES)


def start_polkit(logs):
    POLKIT_RULE.parent.mkdir(parents=True, exist_ok=True)
    POLKIT_RULE.write_text(POLKIT_YES)
    os.makedirs("/run/dbus", exist_ok=True)
    log = open(Path(logs) / "system-services.log", "ab")
    subprocess.Popen(["dbus-daemon", "--system", "--nofork"], stdout=log, stderr=log)
    until(Path("/run/dbus/system_bus_socket").exists, "the system bus")
    # Ubuntu 22.04 has it in the first place, 24.04 in the second.
    places = ("/usr/libexec/polkitd", "/usr/lib/polkit-1/polkitd")
    polkitd = next(place for place in places if Path(place).exists())
    subprocess.Popen([polkitd, "--no-debug"], stdout=log, stderr=log)
    until(
        lambda: subprocess.run(
            desktop.as_candidate("pkexec", "true"), env=desktop.ENVIRONMENT, capture_output=True
        ).returncode
        == 0,
        "polkit to answer pkexec",
    )


def helper_pid():
    done = subprocess.run(
        ["pgrep", "-x", "-f", "/usr/local/lib/ams-access/ams-access-networkhelper"],
        capture_output=True,
        text=True,
    )
    return int(done.stdout) if done.stdout else None


def remove_helper():
    """Back to a computer where the network helper was never installed."""
    if (Path("/etc/systemd/system") / network.UNIT).exists():
        subprocess.run(["systemctl", "stop", network.UNIT], check=True)
    for path in (
        f"/etc/systemd/system/{network.UNIT}",
        "/usr/local/lib/ams-access/ams-access-networkhelper",
        "/etc/ams-access/network-helper-client.conf",
        network.HELPER_SOCKET,
        network.MARKER,
    ):
        Path(path).unlink(missing_ok=True)
