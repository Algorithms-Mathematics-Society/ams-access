"""Another program is put in front of the exam from a held swipe, and the exam comes back.

front.py <test binary of platform-rs> <test binary of the app> <x11 or wayland>
"""

import os
import subprocess
import sys
import time

from desktop import click, in_front, run, swipe, wait_for_shell

GUARD, APP, BACKEND = sys.argv[1:]
OTHER = """
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import GLib, Gtk
GLib.set_prgname("other")
window = Gtk.Window(title="other")
window.maximize()
window.show_all()
Gtk.main()
"""
ICON = """(() => {
  const apps = Main.overview.dash._box.get_children().filter(c => c.child?._delegate?.app);
  const icon = apps.find(c => c.child._delegate.app.get_windows()[0]?.title === 'other');
  if (!icon) return null;
  const [x, y] = icon.get_transformed_position(), [w, h] = icon.get_transformed_size();
  return [x + w / 2, y + h / 2];
})()"""


def until(condition, limit):
    """Seconds until it is so, or None."""
    start = time.monotonic()
    while time.monotonic() - start < limit:
        if condition():
            return time.monotonic() - start
        time.sleep(0.02)
    return None


def start_exam(**settings):
    test = "an_exam_window_for_the_system_test"
    # Setup does not hold on to the front: `KEEP` begins two seconds after the start.
    exam = subprocess.Popen(
        [APP, test, "--ignored"],
        env={**environment, "GDK_BACKEND": BACKEND, **settings},
        stdout=subprocess.DEVNULL,
    )
    assert until(lambda: in_front() == "exam", 8) is not None, "the exam does not open"
    time.sleep(2.5)
    return exam


def click_on_the_other_program():
    place = run(ICON)
    assert place, "the other program has no icon"
    click(*place)


def leave():
    """Seconds from the fingers' end until the exam is in front again, or None."""
    seen = []

    def meanwhile():
        click_on_the_other_program()
        seen.append(in_front())

    swipe(0.3, meanwhile)
    return seen[0], until(lambda: in_front() == "exam", 2)


wait_for_shell()
# There is no systemd here that could start the services X11 programs may need.
run("Main.wm._startX11Services = async task => task.return_boolean(true); null")
environment = {**os.environ, "GDK_BACKEND": "wayland"}
for name in ("DISPLAY", "XAUTHORITY", "WAYLAND_DISPLAY"):
    environment[name] = run(f"imports.gi.GLib.getenv('{name}')") or ""
other = subprocess.Popen([sys.executable, "-c", OTHER], env=environment)
assert until(lambda: in_front() == "other", 8) is not None, "the other program does not open"

guard = subprocess.Popen(
    [GUARD, "closes_the_overview_of_the_running_shell", "--ignored"], stdout=subprocess.DEVNULL
)
exam = start_exam()
seen, after = leave()
assert (seen, after) == ("other", None), "without help the other program must stay in front"
print(f"{BACKEND}, without help: the other program stays in front")
exam.kill()
exam.wait()

exam = start_exam(KEEP="1")
slowest = 0
for _ in range(5):
    seen, after = leave()
    assert after is not None, "the exam does not come back"
    slowest = max(slowest, after)
    time.sleep(0.4)
print(f"{BACKEND}: in front again after {slowest:.2f} s at most, 5 times")

before = run("global.get_window_actors().length")
click(640, 400)
time.sleep(0.6)
opened = run("global.get_window_actors().length")
time.sleep(1.2)
assert opened > before, "the list in the exam does not open"
assert run("global.get_window_actors().length") == opened, "the list in the exam closes by itself"
print(f"{BACKEND}: a list in the exam stays open")
for program in (exam, other, guard):
    program.kill()
