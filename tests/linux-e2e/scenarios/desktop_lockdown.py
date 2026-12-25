"""Keyboard shortcuts, full screen and recovery, as the desktop itself sees them."""

import json
import time

from e2e import desktop
from e2e.waiting import until

JOURNAL = desktop.STATE / "kb-backup"
# Settings a candidate may well have changed; each must come back as it was,
# and the ones never touched must stay unset rather than be "set to default".
OWN_SETTINGS = {
    ("org.gnome.desktop.wm.keybindings", "switch-applications"): "['<Alt>Tab', '<Super>j']",
    ("org.gnome.desktop.wm.keybindings", "close"): "['<Super>w']",
    ("org.gnome.mutter", "overlay-key"): "'Super_R'",
    ("org.gnome.desktop.wm.preferences", "num-workspaces"): "7",
    ("org.gnome.desktop.interface", "enable-hot-corners"): "true",
}
BLOCKED = {
    ("org.gnome.desktop.wm.keybindings", "switch-applications"): "@as []",
    ("org.gnome.desktop.wm.keybindings", "close"): "@as []",
    ("org.gnome.shell.keybindings", "toggle-overview"): "@as []",
    ("org.gnome.mutter", "overlay-key"): "''",
    ("org.gnome.desktop.wm.preferences", "num-workspaces"): "1",
    ("org.gnome.desktop.interface", "enable-hot-corners"): "false",
}


def value(schema, key):
    return desktop.gsettings("get", schema, key).strip()


def prepare(bench):
    for (schema, key), chosen in OWN_SETTINGS.items():
        desktop.gsettings("set", schema, key, chosen)
    page = bench.open_app()
    page.sees("Enter the email you registered with")
    return page


def lock(page):
    page.must("lock_desktop", True)
    until(
        lambda: {"FULLSCREEN", "ABOVE"} <= set(desktop.app_window()["state"]),
        "a full-screen window above all others",
    )


def scenario_lock_and_release(bench):
    with bench.step("a desktop with the candidate's own settings"):
        page = prepare(bench)
        settings, changes = desktop.desktop_settings(), desktop.user_changes()
        window = desktop.app_window()
    with bench.step("the lockdown engages"):
        lock(page)
    during = desktop.app_window()
    bench.check("the window covers the screen", during["frame"], (0, 0, *desktop.SCREEN))
    bench.observe("window during the exam", during["state"])
    bench.check("the shortcuts are off", {name: value(*name) for name in BLOCKED}, BLOCKED)
    bench.check("the way back is on disk", json.loads(JOURNAL.read_text()) != {}, True)
    bench.check("and private", oct(JOURNAL.stat().st_mode & 0o777), "0o600")
    bench.check("the app says it is locked", page.invoke("is_lockdown_engaged"), {"ok": True})
    bench.observe("settings changed", sorted(json.loads(JOURNAL.read_text())))

    with bench.step("a window opened on top does not stay there"):
        other = bench.desktop.spawn("other-window", "xmessage", "-title", "Notes", "notes")
        until(lambda: "Notes" in desktop.read("wmctrl", "-l"), "the other window")
        order = desktop.stacking_order()
        assert order[-1] == desktop.app_window()["id"], order
        other.kill()

    with bench.step("the lockdown releases"):
        page.must("unlock_desktop")
        until(lambda: "FULLSCREEN" not in desktop.app_window()["state"], "a normal window")
    bench.check("every setting is as before", desktop.desktop_settings(), settings)
    bench.check("nothing is left set by us", desktop.user_changes(), changes)
    bench.check("the window is as before", desktop.app_window(), window)
    bench.check("no recovery is pending", JOURNAL.exists(), False)


def scenario_crash_and_recovery(bench):
    with bench.step("a locked desktop with the candidate's own settings"):
        page = prepare(bench)
        settings, changes = desktop.desktop_settings(), desktop.user_changes()
        lock(page)
    with bench.step("the app is killed; its way back survives"):
        desktop.kill_app()
        assert value("org.gnome.mutter", "overlay-key") == "''"
        assert JOURNAL.exists()
    with bench.step("the next start restores the desktop"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        until(lambda: not JOURNAL.exists(), "the end of the recovery")
    bench.check("every setting is as before", desktop.desktop_settings(), settings)
    bench.check("nothing is left set by us", desktop.user_changes(), changes)
    status = page.invoke("get_lockdown_restore_status")
    bench.check("nothing is reported as pending", status["ok"]["pending"], False)
    with bench.step("the lockdown engages again after the crash"):
        lock(page)
        page.must("unlock_desktop")
    bench.check("and releases to the same settings", desktop.desktop_settings(), settings)


def scenario_quit_while_locked(bench):
    with bench.step("a locked desktop with the candidate's own settings"):
        page = prepare(bench)
        settings, changes = desktop.desktop_settings(), desktop.user_changes()
        lock(page)
    with bench.step("the window closes"):
        desktop.close_app()
    bench.check("every setting is as before", desktop.desktop_settings(), settings)
    bench.check("nothing is left set by us", desktop.user_changes(), changes)


def scenario_terminated_while_locked(bench):
    """Logging out or shutting down sends SIGTERM, which the app can answer."""
    with bench.step("a locked desktop with the candidate's own settings"):
        page = prepare(bench)
        settings = desktop.desktop_settings()
        lock(page)
    with bench.step("the app is asked to end"):
        desktop.terminate_app()
    bench.check("every setting is as before", desktop.desktop_settings(), settings)


def scenario_restricted_app_is_closed(bench):
    with bench.step("a locked desktop"):
        page = prepare(bench)
        lock(page)
    with bench.step("a forbidden program does not live long"):
        forbidden = bench.desktop.spawn("obs", *desktop.fake_program("obs"))
        until(lambda: forbidden.poll() is not None, "the end of the forbidden program", 10)
    with bench.step("after the exam it may run again"):
        page.must("unlock_desktop")
        allowed = bench.desktop.spawn("obs-later", *desktop.fake_program("obs"))
        until_still_running(allowed)


def until_still_running(process, seconds=3):
    """The kill shield looks once a second; two missed rounds prove it is off."""
    try:
        process.wait(timeout=seconds)
    except Exception:  # noqa: BLE001 - TimeoutExpired is the good outcome
        process.kill()
        return
    raise AssertionError("the program was closed although the lockdown is over")


def scenario_leaving_without_an_exam_is_not_recorded(bench):
    """Locked, but in no exam: there is nobody to tell. What staff read of a leaving
    during the exam is in `surroundings`."""
    with bench.step("a locked desktop"):
        page = prepare(bench)
        lock(page)
    with bench.step("another window takes the keyboard"):
        bench.desktop.spawn("other-window", "xmessage", "-title", "Notes", "notes")
        until(lambda: "Notes" in desktop.read("wmctrl", "-l"), "the other window")
        desktop.read("wmctrl", "-a", "Notes")
        time.sleep(10)
    bench.check("nothing is written down", page.invoke("get_proctoring_log"), {"ok": []})
