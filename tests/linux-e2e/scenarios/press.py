"""Lab only: the press on Submit after the page was loaded again, many times."""

import json
import subprocess
import time

from e2e import candidate, desktop, network
from e2e.waiting import NeverHappened, until
from scenarios import exam

NOTICE = (255, 246, 222)  # The ground of a notice, beside its words and its button.


def submissions():
    return [len(sent) for sent in network.exam_server()["submissions"].values()]


def notice_is_there():
    command = ["import", "-window", "root", "-crop", "1x1+1200+72", "-depth", "8", "rgb:-"]
    done = subprocess.run(command, env=desktop.ENVIRONMENT, capture_output=True, timeout=30, check=True)
    return tuple(done.stdout[:3]) == NOTICE


def entry(bench):
    """The scenario of exam.py up to the second press. Beside its wait it looks how long the
    notice stays after the heartbeat has reached the server."""
    seen = {}
    bench.observe("press", seen)
    with bench.step("the candidate has code in the exam"):
        page = bench.open_app()
        candidate.sign_in(page)
        exam.reach_contest(bench, page)
        seen["notice at the first load"] = notice_is_there()
        candidate.write_code(page, exam.CODE)
        until(lambda: exam.saved_source() == exam.CODE, "the draft on the exam server", exam.AUTOSAVE)
        until(lambda: exam.RECONNECTING not in page.text(), "the connection", 30)
        submit = page.middle(exam.SUBMIT)
        seen["place"] = submit
    with bench.step("the page's process ends with a submission that never arrives"):
        network.exam_server(holds={"submissions": "request"})
        page.click(exam.SUBMIT)
        until(lambda: network.exam_server()["held"], "the submission to be sent")
        exam.until_loaded_after(exam.end_the_page())
        loaded = time.monotonic()
        # As in exam.until_the_notices_are_gone, with a look at the screen in its second.
        until(exam.heartbeat_of_this_load, "a heartbeat of the new page", 30)
        beat = time.monotonic()
        seen["heartbeat after the load"] = round(beat - loaded, 1)
        seen["notice at the heartbeat"] = notice_is_there()
        until(lambda: not notice_is_there(), "the notice to go", 10, every=0.02)
        seen["notice gone after"] = round(time.monotonic() - beat, 2)
        time.sleep(max(0, beat + 1 - time.monotonic()))
    with bench.step("the candidate submits again"):
        network.exam_server(holds={})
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


for number in range(1, 13):
    globals()[f"scenario_repaired_{number}"] = lambda bench: entry(bench)
for number in range(1, 4):
    globals()[f"scenario_itself_{number}"] = lambda bench: (
        exam.scenario_page_process_ends_before_the_server_knows(bench)
    )
