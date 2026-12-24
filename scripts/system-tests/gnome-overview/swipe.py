"""Swipes in a GNOME Shell started by run.sh, without and with the guard."""

import subprocess
import sys
import time

from gi.repository import Gio, GLib

SHELL = ("org.gnome.Shell", "/org/gnome/Shell")
PROPERTIES = "org.freedesktop.DBus.Properties"
bus = Gio.bus_get_sync(Gio.BusType.SESSION)


def call(interface, method, signature, *arguments):
    variant = GLib.Variant(signature, arguments)
    return bus.call_sync(*SHELL, interface, method, variant, None, 0, -1, None).unpack()


def is_open():
    return call(PROPERTIES, "Get", "(ss)", SHELL[0], "OverviewActive")[0]


def swipe(hold=0.0):
    """What the shell's own swipe tracker says when fingers move up."""
    say = lambda what: call(SHELL[0], "Eval", "(s)", f"Main.overview._swipeTracker.emit({what})")
    assert say("'begin', 0")[0], "the shell does not run this script"
    steps = 12 + round(hold / 0.025)
    for step in range(steps):
        say(f"'update', {min(1, (step + 1) / 12)}")
        time.sleep(0.025)
    say("'end', 250, 1")


def closed_after(limit=2.0):
    """Seconds from the fingers' end until it is closed, or None."""
    start = time.monotonic()
    while time.monotonic() - start < limit:
        if not is_open():
            return time.monotonic() - start
        time.sleep(0.02)
    return None


for _ in range(60):
    try:
        is_open()
        break
    except GLib.Error:
        time.sleep(0.3)
time.sleep(3)

swipe()
time.sleep(1)
assert is_open(), "without the guard a swipe must open the overview"
print("without the guard: open")

test = "closes_the_overview_of_the_running_shell"
guard = subprocess.Popen([sys.argv[1], test, "--ignored"], stdout=subprocess.PIPE, text=True)
after = closed_after()
assert after is not None, "an overview that is open at the start stays open"
print(f"open at the start: closed after {after:.2f} s")
time.sleep(1)
for name, hold in [("a swipe", 0), ("a second swipe", 0), ("a swipe held for a second", 1)]:
    swipe(hold)
    after = closed_after()
    assert after is not None, f"{name}: it stays open"
    print(f"{name}: closed {after:.2f} s after the fingers")
    time.sleep(1)
output = guard.communicate(timeout=30)[0]
assert guard.returncode == 0, output
swipe()
time.sleep(1)
assert is_open(), "after the exam the overview must work again"
print("after the exam: open")
