"""What staff are told about other programs and windows, and how often."""

import re
import time

from e2e import candidate, computer, desktop, network
from e2e.waiting import until
from scenarios.exam import AUTOSAVE, CODE, finish, reach_contest, saved_source

GONE_AFTER = 60  # A program that comes back within a minute was never gone.
LOOKS = 40  # Several looks: there is one every 5 to 15 s.


def told(kind, **wanted):
    """The entries of a kind, as the fields staff read at the end of the text."""
    found = []
    for event in network.exam_server()["events"]:
        if event["kind"] == kind:
            tail = event["detail"].rpartition("[ams1 ")[2].removesuffix("]")
            fields = dict(field.split("=", 1) for field in tail.split())
            fields["severity"] = event["severity"]
            if all(fields.get(name) == value for name, value in wanted.items()):
                found.append(fields)
    return found


def scenario_programs_and_windows_on_x11(bench):
    with bench.step("a browser is open before the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        browser = bench.desktop.spawn("browser", "epiphany-browser", "about:blank")
        until(lambda: desktop.windows_of(browser.pid), "its window", 60)

    def on_heading(heading):
        if heading == "Application check":
            page.sees("GNOME Web")
            bench.observe("the setup step", re.sub(r"\s+", " ", page.text())[-400:])
            for _ in range(2):  # As often as the candidate is asked.
                page.press_button("Check apps again")

    with bench.step("setup names it, and the candidate goes on after two looks"):
        reach_contest(bench, page, on_heading=on_heading)
    with bench.step("staff get one note about it"):
        until(lambda: told("program_open", key="epiphany"), "the note", 60)
        time.sleep(LOOKS)
        notes = told("program_open", key="epiphany")
        assert [note["state"] for note in notes] == ["start"], notes
        assert notes[0]["tries"] == "2", notes
    with bench.step("a window over the exam is one entry with a start"):
        over = bench.desktop.spawn("over", "python3", str(computer.SUITE / "stand_ins/window_over_the_exam.py"))
        until(lambda: told("unknown_window_over_exam"), "the entry", 60)
        time.sleep(LOOKS)
        assert [entry["state"] for entry in told("unknown_window_over_exam")] == ["start"]
    with bench.step("and an end"):
        over.kill()
        until(lambda: len(told("unknown_window_over_exam")) > 1, "the end", GONE_AFTER + 60)
        entries = told("unknown_window_over_exam")
        bench.observe("the entry", entries)
        assert [entry["state"] for entry in entries] == ["start", "end"], entries
        assert entries[0]["episode"] == entries[1]["episode"], entries
    with bench.step("the candidate finishes, and nothing is told twice"):
        finish(page)
        until(lambda: len(told("program_open", key="epiphany")) == 2, "the end of the note", 30)
        assert len(told("unknown_window_over_exam")) == 2


# On the list of known programs, but its name on Linux is not confirmed.
GUESSED = "opera"
ABOUT_LEAVING = ("focus_loss", "program_in_front", "unknown_window_over_exam")


def leavings():
    """What staff read as the beginning of a leaving: kind and severity."""
    return [
        (event["kind"], event["severity"])
        for event in network.exam_server()["events"]
        if event["kind"] in ABOUT_LEAVING and " state=end " not in event["detail"]
    ]


def leave_for(bench, title, command):
    """Another window gets the keyboard, stays in front for a while, and goes."""
    other = bench.desktop.spawn(title, *command, "-title", title, "notes")
    # By its title: xmessage does not say which process it belongs to.
    until(lambda: title in desktop.read("wmctrl", "-l"), "its window")
    desktop.read("wmctrl", "-a", title)
    until(leavings, "an entry", 30)
    time.sleep(10)
    other.kill()


def scenario_leaving_the_exam_is_one_entry(bench):
    with bench.step("the candidate is in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        time.sleep(5)
    bench.check("nothing is told yet", leavings(), [])
    with bench.step("the exam is left for an unknown window"):
        leave_for(bench, "Notes", ["xmessage"])
    bench.check("staff read one entry, and it is a warning", leavings(), [("unknown_window_over_exam", "warning")])
    with bench.step("the candidate finishes and comes home"):
        finish(page)
    bench.observe("all entries", [e["detail"] for e in network.exam_server()["events"] if e["kind"] in ABOUT_LEAVING])


def scenario_leaving_for_a_guessed_name(bench):
    with bench.step("the candidate is in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        time.sleep(5)
    with bench.step("the exam is left for a program whose name is only a guess"):
        leave_for(bench, "Notes", ["bash", "-c", f'exec -a {GUESSED} xmessage -name {GUESSED} "$@"', "-"])
    bench.check(
        "staff read the leaving, and the name as a note",
        sorted(leavings()),
        [("focus_loss", "warning"), ("program_in_front", "info")],
    )
    with bench.step("the candidate finishes and comes home"):
        finish(page)


def still_works(bench, page):
    """The exam is not covered and takes code."""
    bench.check("the exam is not covered", "AnyDesk" in page.text(), False)
    candidate.write_code(page, CODE)
    until(lambda: saved_source() == CODE, "the draft on the exam server", AUTOSAVE)


def closed_by_the_exam(bench, program):
    bench.check("the lockdown closed the program", program.poll(), -9)
    entries = told("program_open", key="anydesk")
    bench.observe("staff read", entries)
    short = [(entry.get("action"), entry["severity"]) for entry in entries]
    bench.check("staff read it once, as a note", short, [("closed_by_app", "info")])


def scenario_waiver_for_a_program_that_came_later(bench):
    """Staff permitted a program, but setup did not find one to use it for. On Linux
    the lockdown closes it all the same."""
    network.exam_server(waived_checks=["restricted_apps"])
    with bench.step("the candidate is in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
    with bench.step("the permitted program is opened, and the exam goes on"):
        permitted = bench.desktop.spawn("permitted", *desktop.fake_program("anydesk"))
        time.sleep(LOOKS)
        still_works(bench, page)
    closed_by_the_exam(bench, permitted)
    with bench.step("the candidate finishes and comes home"):
        finish(page)


def scenario_waiver_for_a_program_that_was_open(bench):
    network.exam_server(waived_checks=["restricted_apps"])
    permitted = bench.desktop.spawn("permitted", *desktop.fake_program("anydesk"))

    def on_heading(heading):
        if heading == "Application check":
            page.sees("Your organizer permitted these apps")
            bench.observe("the setup step", re.sub(r"\s+", " ", page.text())[-400:])
            assert permitted.poll() is None, "setup closed it"
            page.press_button("Continue with organizer approval")

    with bench.step("setup lets the candidate in with it"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page, on_heading=on_heading)
    with bench.step("and the exam goes on"):
        time.sleep(LOOKS)
        still_works(bench, page)
    closed_by_the_exam(bench, permitted)
    with bench.step("the candidate finishes and comes home"):
        finish(page)


def scenario_windows_cannot_be_seen_on_wayland(bench):
    """As the app sees a Wayland desktop. The lab has no compositor: the exam window
    itself is on the X server."""
    desktop.ENVIRONMENT["WAYLAND_DISPLAY"] = "wayland-9"
    try:
        with bench.step("the candidate is in the exam"):
            page = bench.open_app()
            candidate.sign_in(page)
            reach_contest(bench, page)
        with bench.step("staff are told once what could not be looked at"):
            until(lambda: told("check_unavailable", check="windows_above"), "the entry", 90)
            time.sleep(2 * LOOKS)
            entries = told("check_unavailable")
            bench.observe("the entries", entries)
            checks = [entry["check"] for entry in entries]
            assert len(checks) == len(set(checks)), entries
        with bench.step("the candidate finishes and comes home"):
            finish(page)
    finally:
        del desktop.ENVIRONMENT["WAYLAND_DISPLAY"]
