"""Starting, starting twice, and closing the app."""

import threading

from e2e import desktop, network
from e2e.waiting import until
from e2e.webdriver import WebDriverError


def scenario_first_start(bench):
    with bench.step("the app opens on the sign-in screen"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
    bench.observe("address of the page", page.url())
    bench.observe("origin of the page", page.run("return location.origin"))
    bench.observe("user agent", page.run("return navigator.userAgent"))
    bench.observe("secure context", page.run("return isSecureContext"))
    window = desktop.app_window()
    bench.check("the window has its title", window["title"], "AMS Access")
    bench.observe("window at start", {"frame": window["frame"], "state": window["state"]})

    seen = network.exam_server()["requests"]
    bench.check(
        "the exam server sees the origin it allows",
        {request["origin"] for request in seen},
        {"tauri://localhost"},
    )

    with bench.step("closing the window ends the app and all its helpers"):
        desktop.close_app()
        until(lambda: not desktop.app_family(), "an empty process list")


def scenario_second_start_is_refused(bench):
    with bench.step("the first copy is open"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        first = desktop.app_pids()
    with bench.step("a second copy explains itself and does not open a window"):
        second = bench.desktop.spawn("second-start", desktop.APP)
        log = bench.folder / "second-start.log"
        until(lambda: "cannot acquire desktop ownership" in log.read_text(), "the refusal")
    with bench.step("the second copy leaves once its message is closed"):
        desktop.close_windows_of(second.pid)
        until(lambda: second.poll() is not None, "the second copy to end")
    bench.check("the first copy is untouched", desktop.app_pids(), first)
    bench.check("the first copy still answers", page.invoke("is_lockdown_engaged"), {"ok": False})


TOUCHPAD = ("org.gnome.desktop.peripherals.touchpad", "send-events")


def scenario_touchpad_that_is_off(bench):
    """An old version switched it off for the exam. GNOME's setting; the lab has no
    touchpad, so the X server's own switch is not covered."""

    def open_and_answer(*keys):
        """WebDriver has its session only once the question is answered."""
        asked = []

        def answer():
            asked.append(until(desktop.app_window, "the question")["title"])
            bench.desktop.screenshot(bench.folder / f"question-{keys[0]}.png")
            desktop.read("xdotool", "key", *keys)

        thread = threading.Thread(target=answer, daemon=True)
        thread.start()
        page = bench.open_app()
        page.sees("Enter the email you registered with")
        thread.join()
        return asked

    def touchpad():
        return desktop.gsettings("get", *TOUCHPAD).strip()

    with bench.step("Enter switches it on, and the app opens"):
        desktop.gsettings("set", *TOUCHPAD, "disabled")
        open_and_answer("Return")
    bench.check("the touchpad is on", touchpad(), "'enabled'")
    desktop.close_app()
    with bench.step("Leave it off leaves it off"):
        desktop.gsettings("set", *TOUCHPAD, "disabled")
        open_and_answer("alt+l")
    bench.check("the touchpad is off", touchpad(), "'disabled'")
    desktop.close_app()
    with bench.step("and is not asked again"):
        page = bench.open_app()
        page.sees("Enter the email you registered with")
    bench.check("the touchpad is still off", touchpad(), "'disabled'")


def scenario_shipped_app_cannot_be_driven(bench):
    """Every other scenario drives a test build. The one candidates get must not
    let WebDriver, and so any script, into the exam page."""
    with bench.step("the package candidates get is installed"):
        desktop.install_package(bench.package.with_name("shipped.deb"))
    with bench.step("WebDriver gets no session"):
        try:
            bench.desktop.open_app(seconds=30)
        except (WebDriverError, OSError) as refusal:
            print(f"       {refusal!r}"[:200])
        else:
            raise AssertionError("WebDriver can run any script in the exam page")
    with bench.step("the app itself opens"):
        bench.desktop.spawn("shipped", desktop.APP)
        until(desktop.app_window, "its window")
