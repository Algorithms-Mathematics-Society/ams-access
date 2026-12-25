"""What only the AppImage does: it carries its own libraries and no package manager updates it."""

import subprocess
import time

from e2e import candidate, desktop


def beside(package):
    return package.with_name("ams-access.AppImage")


def scenario_start_without_xwayland(bench):
    """A Wayland desktop without XWayland cannot show the exam window."""
    with bench.step("the AppImage is there"):
        desktop.install_package(beside(bench.package))
    with bench.step("it ends by itself and says what to install"):
        wayland = {**desktop.ENVIRONMENT, "WAYLAND_DISPLAY": "wayland-9"}
        del wayland["DISPLAY"]
        done = subprocess.run(
            desktop.as_candidate(desktop.APP), env=wayland, capture_output=True, text=True, timeout=60
        )
        assert done.returncode == 1, done
        assert 'Install the package "xwayland"' in done.stderr, done.stderr
    bench.check("nothing is left running", desktop.app_pids(), [])


def scenario_home_answers_after_sign_in(bench):
    """GStreamer reads its plugins at the first look at the devices, and the page waits for it."""
    with bench.step("the .deb signs in"):
        usual = longest_silence_after_sign_in(bench, bench.package)
    with bench.step("the AppImage stands still for no longer"):
        bench.begin()
        longest = longest_silence_after_sign_in(bench, beside(bench.package))
        # Both are slower on a busy computer.
        assert longest < 2 + 2.5 * usual, f"no answer for {longest:.1f}s, the .deb for {usual:.1f}s"


def longest_silence_after_sign_in(bench, package, seconds=30):
    desktop.install_package(package)
    page = bench.open_app()
    candidate.enter_code(page)
    longest, end = 0, time.monotonic() + seconds
    while time.monotonic() < end:
        asked = time.monotonic()
        page.text()
        longest = max(longest, time.monotonic() - asked)
        time.sleep(0.05)
    page.sees("Lab Round")
    return longest
