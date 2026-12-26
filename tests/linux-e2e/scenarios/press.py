"""Lab only: why a press on Submit was lost after the page had been loaded again."""

import json
import time

from e2e import candidate, desktop, network
from e2e.waiting import NeverHappened, until
from e2e.webdriver import button_xpath
from scenarios import exam

# Every change of what the first seconds of the exam look like, and what each press hits.
WATCH = """
const [xpath, words] = arguments;
window.__seen = [];
window.__hits = [];
const look = () => {
  const button = document.evaluate(xpath, document, null, 9, null).singleNodeValue;
  const box = button && button.getBoundingClientRect();
  const now = {
    onLine: navigator.onLine,
    notice: document.body.innerText.includes(words),
    submitAt: box && Math.round(box.y + box.height / 2),
  };
  const last = window.__seen.at(-1);
  if (!last || JSON.stringify(last.now) !== JSON.stringify(now))
    window.__seen.push({ pageAge: Math.round(performance.now()), now });
};
look();
setInterval(look, 100);
document.addEventListener("pointerdown", (event) => {
  const button = event.target.closest("button");
  const hit = button ? "button " + button.innerText.trim() : String(event.target.className).slice(0, 60);
  window.__hits.push({ x: event.clientX, y: event.clientY, hit });
}, true);
"""


def submissions():
    return [len(sent) for sent in network.exam_server()["submissions"].values()]


def scenario_what_a_press_hits(bench):
    """With the driver alive, so that the page itself says what was hit."""
    with bench.step("the first seconds of the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        exam.reach_contest(bench, page)
        page.run(WATCH, exam.SUBMIT, exam.RECONNECTING)
        until(lambda: exam.RECONNECTING in page.text(), "the notice", 10)
        with_notice = page.middle(exam.SUBMIT)
        until(lambda: exam.RECONNECTING not in page.text(), "the connection", 30)
        time.sleep(1)
        at_rest = page.middle(exam.SUBMIT)
        bench.observe("places", {"with the notice": with_notice, "at rest": at_rest})
        bench.observe("the first seconds", page.run("return window.__seen"))
        bench.observe("default route", desktop.read("ip", "route"))
    with bench.step("a press where Submit was with the notice"):
        desktop.click(*with_notice)
        time.sleep(5)
        focused = page.run("return document.activeElement.className")
        bench.observe("hit with the old place", {"hits": page.run("return window.__hits"), "focus": focused})
        bench.desktop.screenshot(bench.folder / "pressed-the-old-place.png")
    bench.check("it submits nothing", submissions(), [])
    with bench.step("a press where it is now"):
        desktop.click(*at_rest)
        until(submissions, "the submission")
        bench.observe("all hits", page.run("return window.__hits"))


def entry(bench, measured, waits):
    """The scenario of exam.py up to the second press, measured and awaited one way."""
    seen = {"measured": measured, "waits": waits}
    bench.observe("press", seen)
    with bench.step("the candidate has code in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        exam.reach_contest(bench, page)
        if measured == "with the notice":
            until(lambda: exam.RECONNECTING in page.text(), "the notice", 10)
            submit = page.middle(exam.SUBMIT)
        candidate.write_code(page, exam.CODE)
        until(lambda: exam.saved_source() == exam.CODE, "the draft on the exam server", exam.AUTOSAVE)
        until(lambda: exam.RECONNECTING not in page.text(), "the connection", 30)
        if measured == "at rest":
            submit = page.middle(exam.SUBMIT)
        button = desktop.looks(*page.middle(exam.SUBMIT))
        page.press_button("Review and finish contest")
        page.element(button_xpath("Finish and exit"))
        page.press("Escape")
    with bench.step("the page's process ends with a submission that never arrives"):
        network.exam_server(holds={"submissions": "request"})
        page.click(exam.SUBMIT)
        until(lambda: network.exam_server()["held"], "the submission to be sent")
        loads, beats = exam.end_the_page(), exam.heartbeats()
        exam.until_loaded_after(loads)
        loaded = time.monotonic()
        if waits == "8 seconds":
            time.sleep(8)
        else:
            exam.until_the_same_again(submit, button, beats)
    with bench.step("the candidate submits again"):
        network.exam_server(holds={})
        seen["place"] = submit
        seen["seconds after the load"] = round(time.monotonic() - loaded, 1)
        seen["heartbeat before the press"] = exam.heartbeats() > beats
        bench.desktop.screenshot(bench.folder / "before-the-press.png")
        desktop.click(*submit)
        try:
            until(submissions, "the submission")
            seen["submitted"] = True
        except NeverHappened:
            seen["submitted"] = False
        bench.desktop.screenshot(bench.folder / "after-the-press.png")
    print("PRESS", json.dumps(seen), flush=True)
    bench.check("it is submitted", seen["submitted"], True)


def repeated(number, measured, waits):
    return lambda bench: entry(bench, measured, waits)


for number in range(1, 13):
    if number <= 3:
        globals()[f"scenario_early_{number}"] = repeated(number, "with the notice", "8 seconds")
    globals()[f"scenario_before_{number}"] = repeated(number, "at rest", "8 seconds")
    globals()[f"scenario_repaired_{number}"] = repeated(number, "at rest", "the right state")
