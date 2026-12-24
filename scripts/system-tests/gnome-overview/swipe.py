"""Swipes in a GNOME Shell started by run.sh, without and with the guard."""

import subprocess
import sys
import time

from desktop import is_open, swipe, wait_for_shell


def closed_after(limit=2.0):
    """Seconds from the fingers' end until it is closed, or None."""
    start = time.monotonic()
    while time.monotonic() - start < limit:
        if not is_open():
            return time.monotonic() - start
        time.sleep(0.02)
    return None


wait_for_shell()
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
