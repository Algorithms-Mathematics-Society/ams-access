"""The camera with frames in dma-buf memory, which is how a real one delivers them.

GStreamer before 1.24 keeps the graphics driver's image of such a frame on the
frame itself. Two playing <video> elements of one camera then release it under
each other's hands, and the page dies:
https://gitlab.freedesktop.org/gstreamer/gstreamer/-/work_items/1288.
The AppImage carries such a GStreamer to every computer.

It needs 24.04: without a graphics card, Mesa takes dma-bufs only in newer versions
than 22.04 has. In a 22.04 container the frames are copied, and nothing can go wrong.
"""

import json
import re
import time
from collections import Counter
from unittest.mock import patch

from e2e import candidate, computer, desktop, network
from e2e.waiting import until
from scenarios import needs_ubuntu
from scenarios.appimage import beside
from scenarios.exam import finish

REAL_FRAMES = {"LAB_CAMERA_MEMORY": "dmabuf", "GST_DEBUG": "glupload:6", "GST_DEBUG_NO_COLOR": "1"}
PLAYED_AS_DMABUF = re.compile(r"uploader \w*Dmabuf\w* returned 1,")
# What GStreamer says about a frame that another player has already released. Not
# "gst_mini_object_unref: assertion 'mini_object != NULL'": that one
# comes once in builds without the mistake too.
BROKEN_FRAME = re.compile(
    r"CRITICAL.*?: (gst_mini_object_unref: assertion '.*> 0"
    r"|gst_egl_image_\w+|gst_buffer_peek_memory|gst_is_dmabuf_memory)"
)
IN_THE_EXAM = 20


@needs_ubuntu("24.04")
def scenario_frames_of_a_real_camera(bench):
    with bench.step("the AppImage is there, and the lab camera in it"):
        desktop.install_package(beside(bench.package))
        unpacked = desktop.unpack_app_image()
    with bench.step("the candidate may make dma-buf memory (host: modprobe udmabuf)"):
        desktop.read("test", "-w", str(computer.UDMABUF))
    try:
        with patch.dict(desktop.ENVIRONMENT, REAL_FRAMES | unpacked):
            use_the_camera(bench)
    finally:
        log = (bench.folder / "tauri-driver.log").read_text(errors="replace")
        bench.check("the frames were played as dma-buf", bool(PLAYED_AS_DMABUF.search(log)), True)
        bench.check("no frame was released twice", Counter(BROKEN_FRAME.findall(log)), {})


def use_the_camera(bench):
    with bench.step("the candidate signs in"):
        page = bench.open_app()
        candidate.sign_in(page)
        first = web_processes()
    with bench.step("setup with the camera leads into the contest"):
        candidate.enter_contest(page)
        candidate.walk_through_setup(page)
        page.sees("Statement of problem A", 60)
    with bench.step(f"the contest is there after {IN_THE_EXAM}s with the camera on"):
        time.sleep(IN_THE_EXAM)
        page.sees("Statement of problem A")
    bench.check("the page never died", web_processes(), first)
    with bench.step("the candidate finishes and comes home"):
        finish(page)
    bench.observe("proctoring events", [event["kind"] for event in network.exam_server()["events"]])
    with bench.step("the report on the checks arrives"):
        until(lambda: how_long_checks_ran(network.exam_server()["events"]), "it", 45)
    report = network.exam_server()
    ran = how_long_checks_ran(report["events"])
    bench.observe("seconds each check ran, of how many", ran)
    for check in ("camera", "face", "phone"):
        bench.check(f"the {check} check gave answers", ran.get(check, (0, 0))[0] > 0, True)
    photos = [call for call in report["requests"] if call["path"].endswith("/identity-photo")]
    bench.check("a photo at the start and one at the end", len(photos), 2)


def how_long_checks_ran(events):
    """The app's last word on it, such as `face:15/20,phone:15/20`."""
    last = [json.dumps(event) for event in events if event["kind"] == "check_coverage"][-1:]
    found = re.findall(r"(\w+):(\d+)/(\d+)", "".join(last))
    return {check: (int(ran), int(of)) for check, ran, of in found}


def web_processes():
    return [process for process in desktop.app_family() if "WebKitWebProces" in process]
