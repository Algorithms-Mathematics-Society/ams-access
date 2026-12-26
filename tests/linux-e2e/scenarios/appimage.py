"""What only the AppImage does: it carries its own libraries and no package manager updates it."""

import subprocess
import time
from pathlib import Path

from e2e import candidate, desktop
from e2e.waiting import until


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


def scenario_engine_settings_reach_the_page(bench):
    """See linux_wasm_interpreter.rs. The library in use decides: the .deb uses the one of
    the system, the AppImage brings the one of Ubuntu 22.04."""
    installed = desktop.read("dpkg-query", "-W", "-f", "${Version}", "libwebkit2gtk-4.1-0")
    faulty = installed.startswith(("2.44.", "2.48.", "2.49.", "2.50.", "2.51."))
    bench.observe("WebKitGTK of the system", installed)
    with bench.step("the page of the .deb has them only with a faulty engine"):
        bench.open_app().sees("Enter the email you registered with")
        bench.check("as the page has them", settings_of_the_page(), ENGINE_SETTINGS if faulty else {})
    with bench.step("a page that is loaded again has the same"):
        desktop.kill_page()
        until(desktop.page_pids, "the new page")
        bench.check("as the new page has them", settings_of_the_page(), ENGINE_SETTINGS if faulty else {})
        desktop.close_app()
    with bench.step("the page of the AppImage has them, whatever the system has"):
        bench.begin()
        desktop.install_package(beside(bench.package))
        bench.open_app().sees("Enter the email you registered with")
        [page] = desktop.page_pids()
        loaded = Path(f"/proc/{page}/maps").read_text().splitlines()
        used = {line.split()[-1] for line in loaded if "libwebkit2gtk" in line}
        bench.observe("WebKitGTK of the AppImage", sorted(used))
        assert used and not any(path.startswith("/usr/") for path in used), used
        bench.check("as the page has them", settings_of_the_page(), ENGINE_SETTINGS)


ENGINE_SETTINGS = {"JSC_useWasmIPInt": "0", "JSC_useWasmLLInt": "0", "JSC_useOMGJIT": "0"}


def settings_of_the_page():
    [page] = desktop.page_pids()
    given = Path(f"/proc/{page}/environ").read_text().split("\0")
    return dict(line.split("=", 1) for line in given if line.startswith("JSC_"))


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
