"""Starting, starting twice, and closing the app."""

import threading
import time
from unittest.mock import patch

from e2e import candidate, desktop, network
from e2e.waiting import until
from e2e.webdriver import WebDriverError
from scenarios.appimage import settings_of_the_page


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


def scenario_page_process_ends_on_home(bench):
    """See scenario_page_process_ends_in_the_exam."""

    def contests_asked():
        asked = [request["path"] for request in network.exam_server()["requests"]]
        return asked.count("/participant/contests")

    with bench.step("the candidate is on Home"):
        candidate.sign_in(bench.open_app())
    with bench.step("the page's process ends, and Home is there again, signed in"):
        before = contests_asked()
        desktop.kill_page()
        until(lambda: contests_asked() > before, "Home to ask for the contests")
    bench.check("nothing is locked", desktop.app_window()["state"], [])


def scenario_page_process_ends_with_nowhere_to_write(bench):
    """On a full disk the app cannot say what happened, and has to load the page anyway.
    Some desktops keep what programs say in a file."""
    said = desktop.HOME / "session-errors"

    def opened():
        asked = [request["path"] for request in network.exam_server()["requests"]]
        return asked.count("/client/version")

    with bench.step("the app is open, and then the disk is full"):
        bench.desktop.spawn("full", "bash", "-c", f"exec {desktop.APP} 2>>{said}")
        until(opened, "the sign-in screen", 60)
        time.sleep(3)
        desktop.fill_disk(said)  # Its last block, which had room.
        app, before = desktop.app_pids(), opened()
    with bench.step("the page's process ends, and the page is there again"):
        desktop.kill_page()
        until(lambda: opened() > before, "the sign-in screen")
    bench.check("the app has not ended", desktop.app_pids(), app)


# The face and phone checks call WebAssembly functions with many arguments while the
# engine still compiles them, which a faulty engine does not survive. Here is nothing
# but such calls: a module of small functions with arguments[0] parameters, made anew
# until the time is up. An engine with the fault fails in the first second.
CALLS_WHILE_COMPILING = """
    const [parameters, milliseconds] = arguments, callees = 40, callers = 60;
    const number = (n) => n > 127 ? [n & 127 | 128, ...number(n >>> 7)] : [n];
    const list = (items) => [...number(items.length), ...items.flat()];
    const sized = (bytes) => [...number(bytes.length), ...bytes];
    const range = (length, make) => Array.from({ length }, (_, i) => make(i));
    const name = (i) => sized([...`call${i}`].map((letter) => letter.charCodeAt(0)));
    // The numbers of locals differ, so that the stack ends at every alignment.
    const code = (locals, body) => sized([...(locals ? [1, locals, 0x7f] : [0]), ...body, 0x0b]);
    const calls = range(callees, (i) => [...range(parameters, () => [0x20, 0]).flat(), 0x10, i]).flat();
    const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
      1, ...sized(list([[0x60, ...sized(range(parameters, () => 0x7f)), 0], [0x60, 1, 0x7f, 0]])),
      3, ...sized(list([...range(callees, () => [0]), ...range(callers, () => [1])])),
      7, ...sized(list(range(callers, (i) => [...name(i), 0, callees + i]))),
      10, ...sized(list([...range(callees, () => code(0, [])), ...range(callers, (i) => code(i % 8, calls))])),
    ]);
    const end = performance.now() + milliseconds;
    try {
      while (performance.now() < end) {
        const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes));
        for (let again = 0; again < 300; again++)
          for (let i = 0; i < callers; i++) exports[`call${i}`](again);
      }
      return "fine";
    } catch (error) { return String(error); }
"""


def scenario_page_survives_the_compiler(bench):
    """WebKit bugs 308691 and 299586, see linux_wasm_interpreter.rs. Which numbers of
    parameters the first one hits depends on the processor."""
    page = bench.open_app()
    page.sees("Enter the email you registered with")
    for parameters in range(7, 13):
        with bench.step(f"functions with {parameters} parameters are called while they are compiled"):
            bench.check("they do nothing, and end", page.run(CALLS_WHILE_COMPILING, parameters, 4000), "fine")


# Starts a program that may never make code while it runs, nor anything it starts.
NO_NEW_CODE = """
import ctypes, os, sys
PR_SET_MDWE, REFUSE_EXEC_GAIN = 65, 1
if ctypes.CDLL(None).prctl(PR_SET_MDWE, REFUSE_EXEC_GAIN, 0, 0, 0):
    sys.exit("this kernel cannot forbid it: it needs Linux 6.3")
os.execv(sys.argv[1], sys.argv[1:])
"""


def scenario_opens_where_no_new_code_is_allowed(bench):
    """A hardened system, or an engine whose compiler somebody has switched off. WebKit
    then has nothing but its interpreters, see linux_wasm_interpreter.rs."""

    def opened():
        return "/client/version" in [request["path"] for request in network.exam_server()["requests"]]

    def opens(name, *command, settings=(), **more):
        with bench.step(f"{name}: the app opens"):
            network.exam_server(reset=True)
            with patch.dict(desktop.ENVIRONMENT, more | dict(settings)):
                bench.desktop.spawn(name.replace(" ", "-"), *command, desktop.APP)
            until(opened, "the sign-in screen", 60)
            page = until(desktop.page_pids, "the page")
        bench.check(f"{name}: the engine is as it was set up", settings_of_the_page(), dict(settings))
        with bench.step(f"{name}: the page lives until the app is closed"):
            time.sleep(5)
            assert desktop.page_pids() == page, "it ended"
            desktop.close_app()
            until(lambda: not desktop.page_pids(), "the page's process to end")

    # Without a graphics card Mesa makes code to draw, and the page ends where it may not.
    # Softpipe draws without, as a graphics card does.
    opens("no new code", "python3", "-c", NO_NEW_CODE, GALLIUM_DRIVER="softpipe")
    opens("no compiler", settings={"JSC_useJIT": "0"})
    opens("no first compiler", settings={"JSC_useBBQJIT": "0"})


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
