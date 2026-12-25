"""The GNOME Shell started by run.sh: what it shows, and fingers on its touchpad."""

import json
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


def run(script):
    """The value of a line of JavaScript in the shell."""
    worked, value = call(SHELL[0], "Eval", "(s)", script)
    assert worked, f"the shell does not run this script: {value}"
    return json.loads(value) if value else None


def wait_for_shell():
    for _ in range(60):
        try:
            is_open()
            break
        except GLib.Error:
            time.sleep(0.3)
    time.sleep(3)
    # A shell that has just started may begin with the overview open.
    run("Main.overview.hide(); null")
    time.sleep(1)


def fingers(what):
    """What the shell's own swipe tracker says. An error in a listener is the shell's."""
    run(f"Main.overview._swipeTracker.emit({what}); null")


def swipe(hold=0.0, meanwhile=None):
    """Fingers move up, stay for `hold` seconds, and leave."""
    fingers("'begin', 0")
    for step in range(12 + round(hold / 0.025)):
        fingers(f"'update', {min(1, (step + 1) / 12)}")
        time.sleep(0.025)
    if meanwhile:
        meanwhile()
    fingers("'end', 250, 1")


def click(x, y):
    """With a mouse of its own."""
    run(
        "globalThis.mouse ??= imports.gi.Clutter.get_default_backend().get_default_seat()"
        ".create_virtual_device(imports.gi.Clutter.InputDeviceType.POINTER_DEVICE); null"
    )
    now = "global.get_current_time() * 1000"
    for action in (
        f"notify_absolute_motion({now}, {x - 4}, {y - 4})",
        f"notify_absolute_motion({now}, {x}, {y})",
        f"notify_button({now}, 1, 1)",
        f"notify_button({now}, 1, 0)",
    ):
        run(f"mouse.{action}; null")
        time.sleep(0.06)


def in_front():
    return run("global.display.focus_window?.title ?? null")
