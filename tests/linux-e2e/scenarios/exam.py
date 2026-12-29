"""A whole round on the real app, and what survives when it is cut short."""

import os
import re
import signal
import subprocess
import time
from contextlib import ExitStack
from datetime import datetime

from e2e import candidate, computer, desktop, lab, network
from e2e.exam_api import PRINTED, now
from e2e.waiting import until
from e2e.webdriver import button_xpath

CODE = "int main() { return 42; }"
RECONNECTING = "Reconnecting to the exam server"
FORMULA = "//*[contains(@class,'katex-html')]"
AUTOSAVE = 45  # The workspace sends its draft every 30 s.
SUBMIT = "//button[starts-with(@aria-label, 'Submit') and contains(@aria-label, 'scoring')]"


def only_session():
    return next(iter(network.exam_server()["sessions"].values()))


def saved_source(label="A"):
    drafts = network.exam_server()["drafts"]
    return next((d[label]["source"] for d in drafts.values() if label in d), None)


def reach_contest(bench, page, **setup):
    candidate.enter_contest(page)
    bench.observe("setup", candidate.walk_through_setup(page, **setup))
    page.sees("Statement of problem A", 60)
    page.element(FORMULA)


def scenario_whole_round(bench):
    rules, settings = network.rules(), desktop.desktop_settings()
    with bench.step("the candidate signs in with an emailed code"):
        page = bench.open_app()
        candidate.sign_in(page)
    with bench.step("setup leads into the contest"):
        reach_contest(bench, page)
    window = desktop.app_window()
    bench.check("the exam covers the screen", window["frame"], (0, 0, *desktop.SCREEN))
    bench.observe("window during the exam", window["state"])
    bench.check("only the exam is reachable", network.reachability(), network.LOCKED)
    bench.check("the shortcuts are off", desktop.gsettings("get", "org.gnome.mutter", "overlay-key"), "''\n")

    with bench.step("typed code is saved to the exam server"):
        candidate.write_code(page, CODE)
        until(lambda: saved_source() == CODE, "the draft on the exam server", AUTOSAVE)
    with bench.step("a submission gets its verdict"):
        page.click(SUBMIT)
        until(lambda: network.exam_server()["submissions"], "the submission")
        page.sees("Accepted")
    with bench.step("another problem opens"):
        candidate.open_problem(page, "Balanced Brackets")
        page.sees("Statement of problem B")
    with bench.step("the candidate finishes and comes home"):
        finish(page)
        assert only_session()["status"] == "submitted"
    bench.check("the network is as before", network.rules(), rules)
    settings_return(bench, settings)
    with bench.step("the window is a normal window again"):
        until(lambda: not {"FULLSCREEN", "ABOVE"} & set(desktop.app_window()["state"]), "it")
    with bench.step("the candidate sees their submissions"):
        page.press_button("View my submissions")
        page.sees("Latest attempt per problem")
        page.press_button("Back to Home")
        until(lambda: "/home" in page.url(), "the home screen", 30)
    with bench.step("signing out returns to the start"):
        asked = sign_out(page)
    bench.check("nothing was left to ask about", asked, False)
    with bench.step("after a restart nobody is signed in"):
        desktop.close_app()
        page = bench.open_app()
        page.sees("Enter the email you registered with")
    report = network.exam_server()
    bench.observe("exam server calls", sorted({(r["method"], shape(r["path"])) for r in report["requests"]}))
    bench.observe("proctoring events", sorted({event["kind"] for event in report["events"]}))


def sign_out(page):
    """Sign out for good. Returns whether Home asked about unsent work first."""
    page.press_button("Sign out")
    discard = "Discard and sign out"
    until(lambda: "/home" not in page.url() or page.has_button(discard), "an answer to Sign out")
    asked = "/home" in page.url()
    if asked:
        page.press_button(discard)
        until(lambda: "/home" not in page.url(), "the way out")
    return asked


def finish(page):
    page.press_button("Review and finish contest")
    page.press_button("Finish and exit")
    page.press_button("Back to home", 60)
    until(lambda: "/home" in page.url(), "the home screen", 60)


def settings_return(bench, settings):
    """The device check on the home screen switches the shortcuts off for a moment too."""
    with bench.step("the desktop settings are as before"):
        until(lambda: desktop.desktop_settings() == settings, "the settings of before", 20)


def shape(path):
    """A path without the ids that differ from run to run."""
    return "/".join("*" if len(part) == 36 else part for part in path.split("/"))


def scenario_unsent_work_is_asked_about(bench):
    """Code that never reached the exam server is only on this device."""
    with bench.step("the candidate writes code that the exam server does not take"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        network.exam_server(refuses_drafts=True)
        candidate.write_code(page, CODE)
        candidate.open_problem(page, "Balanced Brackets")
        page.sees("Statement of problem B")
    with bench.step("the candidate finishes and comes home"):
        finish(page)
    with bench.step("signing out returns to the start"):
        asked = sign_out(page)
    bench.check("the server never had the code", saved_source(), None)
    bench.check("the app asked before it deleted the code", asked, True)


def scenario_documentation_opens_in_the_exam(bench):
    """The reader is loaded when it is first opened: the exam firewall is up then."""
    with bench.step("the candidate is in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
    bench.check("only the exam is reachable", network.reachability(), network.LOCKED)
    with bench.step("the reader opens"):
        page.press_button("C++ reference")
        page.element("//*[@aria-label='Reference libraries']")
    with bench.step("and shows a page"):
        until(lambda: len(page.run(READER_TEXT)) > 200, "the text of a page")
        bench.observe("first words of the documentation", page.run(READER_TEXT)[:80])


# The pages are in a shadow root, which `innerText` leaves out.
READER_TEXT = """
return [...document.querySelectorAll('*')]
  .map((element) => element.shadowRoot?.textContent.trim() ?? '')
  .reduce((longest, text) => (text.length > longest.length ? text : longest), '');
"""
READER_TITLE = """
const pages = [...document.querySelectorAll('*')].map((element) => element.shadowRoot).filter(Boolean);
return pages.map((page) => page.querySelector('h1')?.innerText.trim()).find(Boolean) ?? null;
"""


def middle(page, find):
    """Where `find`, script that returns an element, is on the full-screen page."""
    script = f"""
        const element = (() => {{ {find} }})();
        if (!element) return null;
        element.scrollIntoView({{ block: 'center' }});
        const {{ x, y, width, height }} = element.getBoundingClientRect();
        return [x + Math.min(width / 2, 60), y + height / 2];
    """

    def at_rest():
        """A page that was just opened may still scroll."""
        first = page.run(script)
        time.sleep(0.7)
        return first if first and first == page.run(script) else None

    return until(at_rest, f"the place of {find}")


# The first line of an example on the page the reader shows.
EXAMPLE = """
const pages = [...document.querySelectorAll('*')].map((element) => element.shadowRoot).filter(Boolean);
const example = pages.flatMap((page) => [...page.querySelectorAll('pre')]).find((pre) => pre.innerText.includes('#include'));
if (!example) return null;
const text = document.createTreeWalker(example, NodeFilter.SHOW_TEXT);
while (text.nextNode()) if (text.currentNode.data.includes('include')) return text.currentNode.parentElement;
return null;
"""


def paste_into_editor(page):
    page.click(candidate.EDITOR)
    desktop.press_keys("ctrl+End", "ctrl+v")


def pastes_blocked():
    return [e["severity"] for e in network.exam_server()["events"] if e["kind"] == "clipboard_paste_blocked"]


def scenario_copy_and_paste_in_the_exam(bench):
    """With the real mouse, keyboard and clipboard."""
    with bench.step("the candidate is in the exam, and the statement has its formula"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        candidate.write_code(page, CODE)
    with bench.step("a line of an example is copied from the C++ reference"):
        page.press_button("C++ reference")
        page.fill("//input[@aria-label='Search the C++ reference']", "std::vector")
        # The list follows the letters typed: as a person would, wait for the right one.
        page.click("(//*[@aria-label='Search results']//*[self::button])[1][contains(., 'std::vector')]")
        until(lambda: page.run(READER_TITLE) == "std::vector", "the article")
        desktop.click(*middle(page, EXAMPLE), times=3)
        until(lambda: "#include" in page.run("return String(getSelection())"), "the selected line")
        desktop.press_keys("ctrl+c")
        until(lambda: "#include" in desktop.clipboard(), "the line in the clipboard")
        copied = desktop.clipboard()
        bench.observe("copied", copied)
    with bench.step("and pasted into the editor"):
        page.press_button("Back to contest")
        paste_into_editor(page)
        until(lambda: copied.strip() in candidate.code_on_screen(page), "the example in the editor")
    bench.check("nothing was blocked", pastes_blocked(), [])
    with bench.step("what the program printed is copied"):
        page.click("//*[@id='contest-output-tab-custom']")
        page.press_button("Add case")
        page.fill("//textarea[contains(@id, '-input')]", "1 2")
        page.press_button("Run custom")
        page.sees(PRINTED)
        printed = f"return [...document.querySelectorAll('*')].findLast((e) => e.innerText?.trim() === '{PRINTED}')"
        desktop.click(*middle(page, printed), times=3)
        until(lambda: PRINTED in page.run("return String(getSelection())"), "the selected line")
        desktop.press_keys("ctrl+c")
        until(lambda: desktop.clipboard().strip() == PRINTED, "it in the clipboard")
    with bench.step("its paste into the editor is blocked, and staff read a warning"):
        paste_into_editor(page)
        until(pastes_blocked, "the event", 30)
    bench.check("one entry", pastes_blocked(), ["warning"])
    bench.check("the editor does not have it", PRINTED in candidate.code_on_screen(page), False)
    with bench.step("text from another program is blocked as before"):
        desktop.set_clipboard("from outside")
        paste_into_editor(page)
        until(lambda: len(pastes_blocked()) > 1, "the event", 30)
    bench.check("as critical", pastes_blocked(), ["warning", "critical"])
    bench.check("the editor does not have it either", "from outside" in candidate.code_on_screen(page), False)
    with bench.step("the candidate finishes and comes home"):
        finish(page)


def scenario_hide_parts_of_the_workspace(bench):
    """WebKitGTK 2.50 never answers again when something that holds a closed
    tooltip gets `display: none`: https://webkit.org/b/299742."""
    with bench.step("the candidate is in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
    with bench.step("a cancelled question leaves the page working"):
        page.press_button("Reset code")
        page.press_button("Cancel")
        until(lambda: not page.has_button("Cancel"), "the dialog to close")
    for button, opposite in (
        ("Collapse output panel", "Expand output panel"),
        ("Collapse questions list", "Expand questions list"),
    ):
        with bench.step(f"{button} and back"):
            page.press_button(button)
            page.press_button(opposite)
            page.element(f"//button[@aria-label='{button}']")


def events(prefix=""):
    return [e["kind"] for e in network.exam_server()["events"] if e["kind"].startswith(prefix)]


def is_open():
    return network.reaches(lab.OTHER_V4) or network.reaches(lab.OTHER_V6)


# The app looks every 30 s, and once more right after.
RULES_ARE_BACK = 45


def scenario_network_rules_removed_in_the_exam(bench):
    """The computer's own firewall is reloaded, or another program works on it."""
    before = network.rules()
    with bench.step("the candidate is in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        during = network.rules()
    bench.check("only the exam is reachable", network.reachability(), network.LOCKED)
    bench.check("nothing is recorded about the network", events("network_lockdown_"), ["network_lockdown_engaged"])

    def lose(what, how, kinds):
        known = len(events("network_lockdown_"))
        with bench.step(f"{what}: the network is open"):
            how()
            began = time.monotonic()
            assert is_open()
        with bench.step(f"{what}: the rules come back by themselves"):
            until(lambda: not is_open(), "a closed network", RULES_ARE_BACK)
            bench.observe(f"{what}: seconds open", round(time.monotonic() - began, 1))
            until(lambda: network.reachability() == network.LOCKED, "all of the exam's network", 5)
        with bench.step(f"{what}: the exam server is told"):
            until(lambda: events("network_lockdown_")[known:] == kinds, str(kinds), 30)

    told = ["network_lockdown_degraded", "network_lockdown_restored"]
    lose("firewall reloaded", lambda: network.reload_firewall(before), told)
    bench.check("the rules are the same as at the start", network.rules(), during)
    lose("only IPv6 emptied", lambda: subprocess.run(["ip6tables", "-F", "AMS_PROCTOR"], check=True), told)
    first = ["-d", lab.OTHER_V4, "-j", "ACCEPT"]
    lose("a rule before ours", lambda: subprocess.run(["iptables", "-I", "OUTPUT", *first], check=True),
         ["network_lockdown_unconfirmed"])  # fmt: skip
    subprocess.run(["iptables", "-D", "OUTPUT", *first], check=True)

    with bench.step("the candidate finishes and comes home"):
        finish(page)
        assert only_session()["status"] == "submitted"
    bench.check("the network is as before the exam", network.rules(), before)
    with bench.step("and stays so"):
        time.sleep(RULES_ARE_BACK)
        assert network.rules() == before


def late_protection(bench, away, back):
    """Entry waits 8 s for the exam firewall and then goes on without it."""
    before = network.rules()
    with bench.step("the candidate gets into the exam while the helper is away"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page, on_heading=lambda heading: heading == "Review your setup" and away())
        assert is_open(), "the firewall is up"
        until(lambda: "network_lockdown_failed" in events(), "the event about it", 30)
    with bench.step("the helper is back, and the app starts the protection"):
        time.sleep(15)  # Long enough for tries that fail.
        back()
        began = time.monotonic()
        until(lambda: not is_open(), "a closed network", 30)
        bench.observe("seconds until the network was closed", round(time.monotonic() - began, 1))
        until(lambda: network.reachability() == network.LOCKED, "the whole firewall", 5)
        until(lambda: "network_lockdown_restored" in events(), "the event about it", 30)
    with bench.step("the candidate finishes and comes home"):
        finish(page)
    bench.check("the network is as before the exam", network.rules(), before)


def scenario_helper_hangs_at_entry(bench):
    pid = []

    def away():
        pid.append(computer.helper_pid())
        os.kill(pid[0], signal.SIGSTOP)

    def back():
        os.kill(pid[0], signal.SIGCONT)

    try:
        late_protection(bench, away, back)
    finally:
        if pid:
            back()  # The next scenario cannot end a stopped helper.


def scenario_helper_stopped_at_entry(bench):
    """The app would start it again itself; the candidate refuses that prompt."""

    def service(verb):
        subprocess.run(["systemctl", verb, network.UNIT], check=True)

    with ExitStack() as later:

        def away():
            later.enter_context(computer.polkit_says_no())
            service("stop")

        late_protection(bench, away, lambda: service("start"))


def scenario_disk_full_in_the_exam(bench):
    """What the app cannot write down still has to reach the exam server."""
    before, settings = network.rules(), desktop.desktop_settings()
    with bench.step("the candidate is in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
    with bench.step("the disk is full, and then something happens"):
        desktop.fill_disk()
        network.reload_firewall(before)
    with bench.step("the exam server gets the events"):
        wanted = {"network_lockdown_degraded", "network_lockdown_restored", "device_storage_full"}
        until(lambda: wanted <= set(events()), str(wanted), 90)
    with bench.step("and the code"):
        candidate.write_code(page, CODE)
        until(lambda: saved_source() == CODE, "the draft on the exam server", AUTOSAVE)
    with bench.step("with room again nothing is sent twice"):
        desktop.free_disk()
        time.sleep(AUTOSAVE)
        for kind in wanted:
            assert events().count(kind) == 1, events()
    with bench.step("the candidate finishes and comes home"):
        finish(page)
        assert only_session()["status"] == "submitted"
    bench.check("the network is as before the exam", network.rules(), before)
    settings_return(bench, settings)


def scenario_crash_in_the_exam(bench):
    rules, settings = network.rules(), desktop.desktop_settings()
    with bench.step("the candidate is writing code in the exam"):
        page = bench.open_app()
        candidate.sign_in_with_slip(page)
        reach_contest(bench, page)
        candidate.write_code(page, CODE)
        until(lambda: saved_source() == CODE, "the draft on the exam server", AUTOSAVE)
    with bench.step("the app is killed and opened again"):
        desktop.kill_app()
        page = bench.open_app()
        until(lambda: "/home" in page.url(), "home, still signed in", 60)
    bench.check("the network is as before", network.rules(), rules)
    settings_return(bench, settings)
    with bench.step("the candidate returns to the exam and finds the code"):
        page.press_button("Resume Active Session", 30)
        bench.observe("second setup", candidate.walk_through_setup(page))
        until(lambda: CODE in candidate.code_on_screen(page), "the code in the editor", 60)
    bench.check("there is still one session", len(network.exam_server()["sessions"]), 1)
    bench.check("only the exam is reachable", network.reachability(), network.LOCKED)


def scenario_page_process_ends_in_the_exam(bench):
    """The web engine has a fault. The app lives on, full screen and locked, and has to
    load the page again: nobody could get out of a dead one. The driver loses its
    session with the page, so the rest is done with the keyboard and the mouse."""
    more = " // and it goes on"
    with bench.step("the candidate is writing code in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        candidate.write_code(page, CODE)
        until(lambda: saved_source() == CODE, "the draft on the exam server", AUTOSAVE)
    with bench.step("the page's process ends with a submission on its way"):
        network.exam_server(holds={"submissions": "answer"})
        page.click(SUBMIT)
        until(lambda: network.exam_server()["submissions"], "the submission")
        desktop.kill_page()
    with bench.step("and once more while the page loads"):
        until(desktop.page_pids, "the new process", every=0.02)
        time.sleep(0.5)
        until_loaded_after(end_the_page())
    bench.check("the exam is still locked", network.reachability(), network.LOCKED)
    with bench.step("the candidate goes on with the same code"):
        time.sleep(10)
        desktop.click(1200, 300)
        desktop.press_keys("ctrl+End")
        desktop.type_words(more)
        until(lambda: saved_source() == CODE + more, "both parts on the exam server", AUTOSAVE)
    with bench.step("after the fourth time it is not loaded again by itself"):
        until_loaded_after(end_the_page())
        loads = end_the_page()
        time.sleep(15)
        assert page_loads() == loads, "it was"
        bench.desktop.screenshot(bench.folder / "notice.png")
        assert network.reachability() == network.LOCKED, "the lockdown went"
    with bench.step("when the notice ends too, it comes back, but not at once"):
        for _ in range(2):
            desktop.kill_page()
            time.sleep(7)
            assert not desktop.page_pids(), "it was opened again at once"
            until(desktop.page_pids, "the notice")
            time.sleep(3)
    with bench.step("the button of the notice opens the exam again"):
        desktop.press_keys("Return")
        until_loaded_after(loads)
    with bench.step("and if that ends as well, the notice is there again"):
        loads = end_the_page()
        until(desktop.page_pids, "the notice", 5)  # At once: a dead picture was there.
        time.sleep(3)
        assert page_loads() == loads, "the exam was opened by itself"
        bench.desktop.screenshot(bench.folder / "notice-again.png")
    report = network.exam_server()
    bench.check("there is still one session", len(report["sessions"]), 1)
    bench.check("the submission counts once", [len(sent) for sent in report["submissions"].values()], [1])
    ends = [e["evidence"] for e in report["events"] if e["kind"] == "presence_monitor_unavailable"]
    told = [(one.get("cause"), one.get("reason"), one.get("count")) for one in ends]
    # Four, then two notices that say nothing new, then the page that was opened again.
    bench.check("the server hears of each end of the exam page", told, [("exam_page_restarted", "crashed", n) for n in (1, 2, 3, 4, 4)])


def scenario_page_stands_still_in_the_exam(bench):
    """An endless loop in the web engine: the process lives, and nothing in the window
    answers. A page that is only slow is left alone."""
    more = " // and it goes on"
    with bench.step("the candidate is writing code in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        candidate.write_code(page, CODE)
        until(lambda: saved_source() == CODE, "the draft on the exam server", AUTOSAVE)
    with bench.step("a page that stands still for 45 seconds is not loaded again"):
        loads, processes = page_loads(), desktop.page_pids()
        desktop.hold_page(45)
        time.sleep(20)
        assert (page_loads(), desktop.page_pids()) == (loads, processes), "it was"
    with bench.step("one that does not come back is"):
        page.run("setTimeout(() => { for (;;); }, 200)")
        started = time.monotonic()
        until_loaded_after(loads, 90)
        bench.observe("seconds until it was there again", round(time.monotonic() - started))
    bench.check("the exam is still locked", network.reachability(), network.LOCKED)
    with bench.step("the candidate goes on with the same code"):
        time.sleep(10)
        desktop.click(1200, 300)
        desktop.press_keys("ctrl+End")
        desktop.type_words(more)
        until(lambda: saved_source() == CODE + more, "both parts on the exam server", AUTOSAVE)
    report = network.exam_server()
    bench.check("there is still one session", len(report["sessions"]), 1)
    ends = [e["evidence"] for e in report["events"] if e["kind"] == "presence_monitor_unavailable"]
    told = [(one.get("cause"), one.get("reason"), one.get("count")) for one in ends]
    bench.check("the server hears of it", told, [("exam_page_restarted", "stood_still", 1)])


def scenario_busy_page_is_not_taken_for_dead(bench):
    """Whoever ends a page that would have come back does the student harm."""

    def silences():
        said = (bench.folder / "tauri-driver.log").read_text(errors="replace")
        return re.findall("the page answered after about (\\S+)|(the page stands still)", said)

    with bench.step("the candidate is writing code in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        candidate.write_code(page, CODE + "\n")
    loads = page_loads()
    with bench.step("a very large text from another program is pasted"):
        desktop.set_clipboard("int a = 1;\n" * 500_000)
        paste_into_editor(page)
        until(pastes_blocked, "the event", 60)
    bench.observe("silences with 5 MB from outside", silences())
    with bench.step("and the largest text of the candidate's own"):
        page.click(candidate.EDITOR)
        for _ in range(13):  # 26 bytes, doubled to 213 kB. The limit is 256 kB.
            desktop.press_keys("ctrl+a", "ctrl+c", "ctrl+End", "ctrl+v")
        until(lambda: len(saved_source() or "") > 200_000, "the draft on the exam server", 2 * AUTOSAVE)
    bench.observe("silences with 213 kB of code", silences())
    with bench.step("the computer sleeps for 100 seconds"):
        desktop.hold_page(100, app_too=True)
        time.sleep(20)
    bench.observe("silences after the sleep", silences())
    assert page_loads() == loads, "the page was loaded again"
    with bench.step("the exam loads its detectors with a tenth of a processor's time"):
        with desktop.slow_page(0.1):
            end_the_page()
            until_loaded_after(loads, 240)
            time.sleep(180)
        time.sleep(20)
    bench.observe("silences on the slow computer", silences())
    bench.check("the page was never taken for dead", [s for _, s in silences() if s], [])
    bench.check("and was loaded again only when it had ended", page_loads(), loads + 1)


def scenario_page_process_ends_before_the_server_knows(bench):
    """What was on its way and never arrived is neither lost nor done twice."""

    def submissions():
        return [len(sent) for sent in network.exam_server()["submissions"].values()]

    def ask_to_finish():
        """Returns once the request is on its way, and held up."""
        before = len(network.exam_server()["held"])
        desktop.click(*review)
        time.sleep(1.5)
        desktop.click(*finish_and_exit)
        until(lambda: len(network.exam_server()["held"]) > before, "the finish to be sent")

    with bench.step("the candidate has code in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        reach_contest(bench, page)
        candidate.write_code(page, CODE)
        until(lambda: saved_source() == CODE, "the draft on the exam server", AUTOSAVE)
        # Without the driver, which the first end takes away, only places are left. The
        # notice of a lost connection is above the editor and moves Submit.
        until(lambda: RECONNECTING not in page.text(), "the connection", 30)
        submit, review = page.middle(SUBMIT), page.middle(button_xpath("Review and finish contest"))
        page.press_button("Review and finish contest")
        finish_and_exit = page.middle(button_xpath("Finish and exit"))
        page.press("Escape")
    with bench.step("the page's process ends with a submission that never arrives"):
        network.exam_server(holds={"submissions": "request"})
        page.click(SUBMIT)
        until(lambda: network.exam_server()["held"], "the submission to be sent")
        until_loaded_after(end_the_page())
        until_the_notices_are_gone()
        bench.desktop.screenshot(bench.folder / "after-the-submission.png")
    bench.check("nothing was submitted", submissions(), [])
    with bench.step("the candidate submits again"):
        network.exam_server(holds={})
        desktop.click(*submit)
        until(submissions, "the submission")
    with bench.step("the page's process ends with a finish that never arrives"):
        network.exam_server(holds={"finish": "request"})
        ask_to_finish()
        until_loaded_after(end_the_page())
        time.sleep(8)
    bench.check("the exam goes on", only_session()["status"], "active")
    with bench.step("the candidate finishes again, and the page's process ends before the answer"):
        network.exam_server(holds={"finish": "answer"})
        ask_to_finish()
        until(lambda: only_session()["status"] == "submitted", "the finish")
        desktop.kill_page()
    with bench.step("the computer is given back"):
        until(is_open, "the network of before", 60)
        until(lambda: desktop.app_window()["state"] == [], "a normal window")
        bench.desktop.screenshot(bench.folder / "after-the-finish.png")
    bench.check("the submission counts once", submissions(), [1])


def scenario_page_process_ends_in_setup(bench):
    """At its last button: everything is checked, and nothing is locked yet."""
    end_the_page_in_setup(bench, starts_in=4, stop_at="[Continue]")


def scenario_page_process_ends_in_the_countdown(bench):
    """Setup has locked the computer and waits for the start. It is loaded again from its
    first page, which can only be gone through with the computer given back."""
    end_the_page_in_setup(bench, starts_in=4, stop_at="Ready for the start.")


def end_the_page_in_setup(bench, starts_in, stop_at):
    settings = desktop.desktop_settings()
    places, locked = {}, stop_at == "Ready for the start."

    def paper_opened():
        asked = [(r["method"], shape(r["path"])) for r in network.exam_server()["requests"]]
        return ("GET", "/participant/contests/*/problems/A") in asked

    with bench.step("the candidate goes through setup before the start"):
        page = bench.open_app()
        network.exam_server(started_hours_ago=-starts_in / 60)
        candidate.sign_in(page)
        candidate.enter_contest(page, "Begin Verification")
        page.element(button_xpath("Begin setup"))
        tabs = candidate.tabs_to(page, "Begin setup")
        assert tabs, "Begin setup is not reached with the keyboard"
        bench.observe("setup", candidate.walk_through_setup(page, stop_at=stop_at, places=places))
        if locked:
            until(lambda: network.reachability() == network.LOCKED, "a locked network")
        else:
            assert page.invoke("is_lockdown_engaged") == {"ok": False}, "locked before the last button"
        places.pop("Begin setup")  # That one was in a window; the others fill the screen.
    with bench.step("the page's process ends, and setup is there again"):
        loads = page_loads()
        desktop.kill_page()
        until_loaded_after(loads)
        time.sleep(4)
        bench.desktop.screenshot(bench.folder / "setup-again.png")
    bench.check("nothing is locked at the beginning of setup", is_open(), True)
    if locked:
        bench.check("the window is an ordinary one again", desktop.app_window()["state"], [])
    with bench.step("the candidate goes through it once more, and the paper opens"):
        desktop.press_keys(*["Tab"] * tabs, "Return")
        time.sleep(3)
        bench.desktop.screenshot(bench.folder / "setup-begun-again.png")
        deadline = time.monotonic() + 300
        while not paper_opened():
            assert time.monotonic() < deadline, "setup did not lead into the contest"
            for place in places.values():
                desktop.click(*place)
                time.sleep(1)
        time.sleep(5)
        bench.desktop.screenshot(bench.folder / "in-the-exam.png")
    bench.check("the exam is locked", network.reachability(), network.LOCKED)
    bench.check("the exam covers the screen", desktop.app_window()["frame"], (0, 0, *desktop.SCREEN))
    bench.check("there is one session", len(network.exam_server()["sessions"]), 1)
    with bench.step("after a crash of the app the settings of before are there again"):
        desktop.kill_app()
        bench.open_app()
        until(is_open, "the network of before", 60)
    settings_return(bench, settings)


def end_the_page():
    """Returns how often the page had been loaded before."""
    loads = page_loads()
    desktop.kill_page()
    assert network.reachability() == network.LOCKED, "the lockdown went with the page"
    assert "FULLSCREEN" in desktop.app_window()["state"]
    return loads


def until_loaded_after(loads, seconds=60):
    until(lambda: page_loads() > loads, "the exam page to load again", seconds)


def until_the_notices_are_gone():
    """Two of them move what is below. "Draft restored" stays for 5 s after the drafts were
    asked for. That the connection is lost stays until a heartbeat is answered: the lab has
    no way out, so the app takes itself for offline at each load."""
    until(lambda: asked_since_the_load("POST", "/participant/sessions/*/heartbeat"), "a heartbeat", 30)
    [drafts, *_] = until(lambda: asked_since_the_load("GET", "/participant/sessions/*/drafts"), "the drafts")
    asked_for = datetime.fromisoformat(drafts.replace("Z", "+00:00"))  # Python 3.10 knows no Z.
    restored = 5 - (now() - asked_for).total_seconds()
    # The page needed up to 1.8 s in 24 tries to take the answer, most likely busy with its checks.
    time.sleep(max(0, restored) + 3)


def asked_since_the_load(method, path):
    """When, for each time. The order in the list tells it from what the old page asked."""
    asked = [(r["method"], shape(r["path"]), r["at"]) for r in network.exam_server()["requests"]]
    loads = [n for n, (*what, _) in enumerate(asked) if what == ["POST", "/participant/sessions"]]
    return [at for *what, at in asked[loads[-1] :] if what == [method, path]]


def page_loads():
    """The room asks for its session once each time it is loaded."""
    asked = [(r["method"], shape(r["path"])) for r in network.exam_server()["requests"]]
    return asked.count(("POST", "/participant/sessions"))
