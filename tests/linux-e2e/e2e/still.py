"""Why the page of the app stands still in setup on an older WebKitGTK.

    LAB_STAGE=still LAB_PROGRAM=e2e.still tests/linux-e2e/run.sh <entries of each case> ["case;case"]

Seen on Ubuntu 24.04 as it came (2.44.0), twice of twice, near the face check. Each entry goes
through setup and stays half a minute in the exam. When the page owes an answer for STILL
seconds, the stacks of all its threads are written down twice, five seconds apart, with the
processor time that each thread used in between: a loop uses it, a lock does not."""

import json
import os
import re
import subprocess
import sys
import threading
import time
from collections import Counter
from pathlib import Path

STILL = 20
THREE = {"JSC_useWasmIPInt": "0", "JSC_useWasmLLInt": "0", "JSC_useOMGJIT": "0"}
# The detectors never get ready, the camera and its picture stay.
NO_DETECTORS = """
for (const name of ["instantiate", "instantiateStreaming", "compile", "compileStreaming"])
  WebAssembly[name] = () => new Promise(() => {});
"""
# name: environment, script for the page of setup, whether the package with the GL sink is installed.
# It stays installed, so these come last. Ubuntu's desktop has it: libwebkit2gtk recommends it.
CASES = {
    "as it is": ({}, None, False),
    "three settings of the engine": (THREE, None, False),
    "without the detectors": ({}, NO_DETECTORS, False),
    "without the DMABUF renderer": ({"WEBKIT_DISABLE_DMABUF_RENDERER": "1"}, None, False),
    "with the GL sink": ({}, None, True),
    "with the GL sink, three settings": (THREE, None, True),
}


def page_threads(pid):
    used = {}
    for task in Path(f"/proc/{pid}/task").iterdir():
        try:
            name, rest = re.match(r"\d+ \((.*)\) (.*)", (task / "stat").read_text(), re.S).groups()
        except (OSError, AttributeError):
            continue
        fields = rest.split()
        used[f"{task.name} {name}"] = int(fields[11]) + int(fields[12])
    return used


def page_pids():
    listed = subprocess.run(["pgrep", "-f", "WebKitWebProcess"], capture_output=True, text=True)
    return [int(pid) for pid in listed.stdout.split()]


def what_is_full(why):
    """The memory of the computer and of the page, its files, and whether the system ended a program."""
    said = [f"  {why}:"]
    for line in Path("/proc/meminfo").read_text().splitlines():
        if line.startswith(("MemAvailable", "Shmem:", "SwapFree")):
            said.append(" ".join(line.split()))
    events = Path("/sys/fs/cgroup/memory.events")
    if events.exists():
        said.append(" ".join(events.read_text().split()))
    for pid in page_pids():
        try:
            status = Path(f"/proc/{pid}/status").read_text()
            files = [os.readlink(file) for file in Path(f"/proc/{pid}/fd").iterdir()]
            limit = re.search(r"Max open files +(\d+)", Path(f"/proc/{pid}/limits").read_text()).group(1)
        except (OSError, AttributeError):
            continue
        kinds = Counter(re.sub(r"[\d:\[\]]+", "", file) for file in files).most_common(3)
        memory = " ".join(re.findall(r"(?:State|RssAnon|RssShmem):.*", status)).replace("\t", " ")
        said.append(f"page {pid}: {memory}, {len(files)} of {limit} files, most: {kinds}")
    print(" | ".join(said), flush=True)


def stacks(folder):
    pids = page_pids()
    print(f"  processes of the page: {pids or 'none, it has ended'}", flush=True)
    for pid in pids:
        for turn in (1, 2):
            before = page_threads(pid)
            time.sleep(5)
            after = page_threads(pid)
            busy = {k: (v - before.get(k, 0)) / 5 for k, v in after.items() if v > before.get(k, 0)}
            print(f"  busy threads of {pid}, % of a processor: {json.dumps(busy)}", flush=True)
            with open(folder / f"stacks-{pid}-{turn}.txt", "w") as out:
                subprocess.run(
                    ["gdb", "-p", str(pid), "-batch", "-ex", "set pagination off", "-ex", "set print frame-arguments scalars",
                     "-ex", "thread apply all bt 45", "-ex", "info sharedlibrary"],
                    stdout=out, stderr=subprocess.STDOUT, timeout=300, check=False,
                )  # fmt: skip
        text = (folder / f"stacks-{pid}-1.txt").read_text(errors="replace")
        main = text[text.rfind("\nThread 1 ") :][:6000]
        print(f"  main thread of {pid}:\n{main}", flush=True)


def enter(name, turn):
    from e2e import candidate, desktop
    from e2e.bench import Bench
    from e2e.suite import PACKAGE

    given, script, _ = CASES[name]
    desktop.ENVIRONMENT.update(given)
    bench = Bench(f"still.{name.replace(' ', '-').replace(',', '')}-{turn}", PACKAGE)
    began, seen, end, waiting = time.monotonic(), [], "through", [None]
    over, stood = threading.Event(), threading.Event()

    def watch():
        told = began
        while not over.wait(1):
            since = waiting[0]
            if time.monotonic() - told > 10:
                told = time.monotonic()
                what_is_full(f"{told - began:.0f} s")
            if since and time.monotonic() - since > STILL:
                stood.set()
                print(f"  no answer for {STILL} s, {time.monotonic() - began:.0f} s after the start", flush=True)
                try:
                    bench.desktop.screenshot(bench.folder / "still.png")
                    stacks(bench.folder)
                finally:
                    subprocess.run(["pkill", "-KILL", "-f", "WebKitWebProcess"], check=False)
                return

    try:
        bench.begin()
        page = bench.open_app()
        send = page._send

        def timed(*arguments):
            waiting[0] = time.monotonic()
            try:
                return send(*arguments)
            finally:
                waiting[0] = None

        page._send = timed
        watcher = threading.Thread(target=watch, daemon=True)
        watcher.start()
        candidate.ONWARD += ("Continue and request a proctor review",)  # 6.1.2 said it this way
        candidate.sign_in(page)
        candidate.enter_contest(page)
        if script:
            page.run(script)
        candidate.walk_through_setup(page, on_heading=lambda what: seen.append((round(time.monotonic() - began), what)))
        page.sees("Statement of problem A", 60)
        for _ in range(6):
            time.sleep(5)
            page.text()
        bench.desktop.screenshot(bench.folder / "exam.png")
    except Exception as error:  # noqa: BLE001 - told with the rest
        end = repr(error)[:300]
        bench.desktop.screenshot(bench.folder / "end.png")
    if stood.is_set():
        watcher.join(700)
        end = "STOOD STILL"
    over.set()
    bench.clean_up()
    for key in given:
        desktop.ENVIRONMENT.pop(key)
    log = (bench.folder / "tauri-driver.log").read_text(errors="replace")
    print(json.dumps({"case": name, "end": end, "seconds": round(time.monotonic() - began),
                      "GBM lines": log.count("Failed to get GBM device"), "headings": seen[-4:]}), flush=True)  # fmt: skip


def main():
    from e2e import computer
    from e2e.bench import EVIDENCE

    entries = int(sys.argv[1])
    computer.set_up(EVIDENCE)
    print(subprocess.run(
        "ls -l /dev/dri; dpkg-query -W | grep -E 'webkit|javascriptcore|gstreamer|gbm|mesa|libgl'",
        shell=True, capture_output=True, text=True).stdout, flush=True)  # fmt: skip
    names = [n for n in CASES if len(sys.argv) < 3 or n in sys.argv[2].split(";")]
    installed = False
    for name in names:
        if CASES[name][2] and not installed:
            installed = subprocess.run(["apt-get", "install", "-y", "--no-download", "--no-install-recommends", "gstreamer1.0-gl"], check=True)
        for turn in range(entries):
            print(f"\n{name}, entry {turn + 1}", flush=True)
            enter(name, turn)
    subprocess.run(["chown", "-R", f"--reference={EVIDENCE}", EVIDENCE], check=False)


if __name__ == "__main__":
    main()
