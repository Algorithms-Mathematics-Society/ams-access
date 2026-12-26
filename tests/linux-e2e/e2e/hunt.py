"""Enters the exam again and again until the page dies, and keeps what is left of it.

    LAB_PROGRAM=e2e.hunt tests/linux-e2e/run.sh [minutes]     (120 without a number)

Each entry is a new app on a clean account, with the whole setup, 15 s in the exam and
a proper finish. Ends with 1 after the first page that died. Its folder in `evidence`
has the log of the app with the fault (see stand_ins/fault.c), the threads of the
process, and how much memory there was, second by second. LAB_MEMORY=1 also keeps the
memory of the process: up to 1 GB, so not on a computer somebody works on.

Before the first entry come short trials of what WebKit bug 308691 needs: calls with
many arguments while the engine compiles. They say within minutes which numbers of
arguments this processor dies of, and none with the repair.

LAB_FAULT=SEGV (or KILL, TERM) sends that signal to the page in the second entry: the
proof that a dead page is noticed and described.
"""

import csv
import gzip
import itertools
import os
import shutil
import signal
import subprocess
import sys
import threading
import time
from array import array
from pathlib import Path

from e2e import candidate, computer, desktop
from e2e.bench import EVIDENCE, Bench
from e2e.suite import PACKAGE
from scenarios.exam import finish, reach_contest
from scenarios.startup import CALLS_WHILE_COMPILING

FAULTS = Path("/run/lab-faults")
IN_THE_EXAM = 15
CGROUP = Path("/sys/fs/cgroup")
# Of the compressed file with the memory, and what has to stay free on the disk.
MOST_MEMORY, FREE_DISK = 1 << 30, 6 << 30
# As the first command, so that a debugger that is stopped later has written the most.
LOOK = (
    "set pagination off", "set print thread-events off", "info threads",
    "thread apply all bt 60", "thread apply all x/8i $pc", "info sharedlibrary",
)  # fmt: skip


def page_pids():
    listed = subprocess.run(["pgrep", "-u", desktop.USER, "WebKitWebProces"], capture_output=True, text=True)
    return [int(pid) for pid in listed.stdout.split()]


def somebody_waits():
    """A process with a fault, for the Coroner. The files it is done with stay."""
    return any(file.name.isdigit() for file in FAULTS.glob("*"))


def words(path):
    """The first two words of each line, as in /proc/meminfo or memory.events."""
    try:
        lines = [line.replace(":", " ").split() for line in Path(path).read_text().splitlines()]
    except OSError:
        return {}
    return {line[0]: line[1] for line in lines if len(line) > 1}


class Memory(threading.Thread):
    """One line a second about the page's process and the computer it runs on."""

    COLUMNS = ("time", "pid", "page_kb", "page_peak_kb", "threads", "free_kb", "swap_free_kb",
               "lab_bytes", "lab_oom_kills", "lab_throttled_us", "load")  # fmt: skip

    def __init__(self, path):
        super().__init__(daemon=True)
        self.path, self.over, self.peak = path, threading.Event(), 0

    def run(self):
        with open(self.path, "w", newline="", buffering=1) as file:
            table = csv.writer(file)
            table.writerow(self.COLUMNS)
            while not self.over.wait(1):
                pid = next(iter(page_pids()), 0)
                page, free = words(f"/proc/{pid}/status"), words("/proc/meminfo")
                self.peak = max(self.peak, int(page.get("VmHWM", 0)))
                table.writerow((
                    f"{time.time():.1f}", pid, page.get("VmRSS"), page.get("VmHWM"), page.get("Threads"),
                    free.get("MemAvailable"), free.get("SwapFree"), read(CGROUP / "memory.current"),
                    words(CGROUP / "memory.events").get("oom_kill"),
                    words(CGROUP / "cpu.stat").get("throttled_usec"), read("/proc/loadavg")[:4],
                ))  # fmt: skip


def read(path):
    try:
        return Path(path).read_text().strip()
    except OSError:
        return ""


def keep_memory(pid, path):
    """What the thread list leaves open is answered by the memory, later and elsewhere.

    Not a core file: that also has the many gigabytes WebKit only reserves. Here is what
    can be written to and is in use: a line `address length` (hex), then as many bytes.
    """
    size, piece = os.sysconf("SC_PAGE_SIZE"), 4096
    in_use = 0b11 << 62  # In memory, or in the swap file.
    with (open(f"/proc/{pid}/pagemap", "rb", 0) as pages, open(f"/proc/{pid}/mem", "rb", 0) as memory,
          gzip.open(path, "wb", 1) as file):  # fmt: skip
        for line in Path(f"/proc/{pid}/maps").read_text().splitlines():
            place, rights, *_ = line.split()
            first, end = (int(address, 16) // size for address in place.split("-"))
            if "w" not in rights:
                continue
            for start in range(first, end, piece):
                pages.seek(start * 8)
                found = pages.read(min(piece, end - start) * 8)
                if not found or (found == found[:8] * (len(found) // 8) and not found[7] >> 6):
                    continue
                used = [start + n for n, page in enumerate(array("Q", found)) if page & in_use]
                for _, run in itertools.groupby(enumerate(used), lambda pair: pair[1] - pair[0]):
                    run = [page for _, page in run]
                    memory.seek(run[0] * size)
                    try:
                        content = memory.read(len(run) * size)
                    except OSError:
                        continue  # Memory of a device.
                    file.write(f"{run[0] * size:x} {len(content):x}\n".encode() + content)
                if os.path.getsize(path) > MOST_MEMORY or shutil.disk_usage(EVIDENCE).free < FREE_DISK:
                    print("  only a part of the memory was kept", flush=True)
                    return


class Coroner(threading.Thread):
    """Looks at each process that waits in FAULTS, and then lets it go."""

    def __init__(self):
        super().__init__(daemon=True)
        self.folder, self.looking, self.keeps_memory = EVIDENCE, threading.Lock(), False

    def run(self):
        while True:
            with self.looking:
                for file in FAULTS.glob("*"):
                    if file.name.isdigit() and "\nEND\n" in read(file) + "\n":
                        self.look(file)
            time.sleep(0.2)

    def look(self, file):
        pid = file.name
        name = self.folder / f"fault-{pid}"
        Path(f"{name}.txt").write_text(file.read_text())
        orders = [part for line in LOOK for part in ("-ex", line)]
        with open(f"{name}.threads.txt", "w") as out:
            run = ["gdb", "--batch", "-nx", *orders, "-p", pid]
            subprocess.run(run, stdout=out, stderr=out, timeout=300, check=False)
        try:
            if self.keeps_memory:
                keep_memory(pid, f"{name}.memory.gz")
        except Exception as error:  # noqa: BLE001 - the rest is worth more
            print(f"  the memory was not kept: {error}", flush=True)
        (FAULTS / f"{pid}.done").touch()
        file.unlink()

    def finished(self):
        """After a page died: whether it is one of ours to describe, waits until that is done."""
        time.sleep(2)
        with self.looking:
            pass


def enter(bench, send=None):
    """One entry. Returns how it ended: None, or in words."""
    page_was = []
    where = "the start"
    try:
        bench.begin()
        page = bench.open_app()
        page_was = page_pids()
        candidate.sign_in(page)
        where = "setup"
        reach_contest(bench, page)
        where = "the exam"
        until = time.monotonic() + IN_THE_EXAM
        while time.monotonic() < until:
            if send and time.monotonic() > until - IN_THE_EXAM / 2:
                print(f"  the lab sends {send.name} to the page", flush=True)
                os.kill(page_was[0], send)
                send = None
            page.url()
            gone = not page_was or not set(page_was) <= set(page_pids())
            if gone or somebody_waits():
                raise RuntimeError("the process of the page has ended")
            time.sleep(0.5)
        where = "the way out"
        finish(page)
    except Exception as error:  # noqa: BLE001 - every end is looked at below
        time.sleep(1)
        died = somebody_waits() or not page_was or not set(page_was) <= set(page_pids())
        app = "the app lives" if desktop.app_pids() else "the app is gone too"
        bench.desktop.screenshot(bench.folder / "screen.png")
        return f"{'THE PAGE DIED' if died else 'the lab failed'} in {where}, {app}: {error!r}"[:600]
    return None


def trials(coroner):
    """The detector for faces makes calls with 12 arguments. Returns what was hit."""
    hit = []
    for arguments in range(6, 17):
        bench = Bench(f"calls-{arguments:02d}", PACKAGE)
        coroner.folder = bench.folder
        page_was = []
        try:
            bench.begin()
            page = bench.open_app()
            page.sees("Enter the email you registered with")
            page_was = page_pids()
            end = page.run(CALLS_WHILE_COMPILING, arguments, 8000)
        except Exception as error:  # noqa: BLE001 - the lab's own trouble must not end the hunt
            time.sleep(1)
            died = somebody_waits() or not page_was or not set(page_was) <= set(page_pids())
            end = "THE PAGE DIED" if died else f"the lab failed: {error!r}"[:300]
            coroner.finished()
        bench.clean_up()
        print(f"calls with {arguments} arguments: {end}", flush=True)
        if end != "fine":
            hit.append(arguments)
    print(f"numbers of arguments that failed: {hit or 'none'}", flush=True)
    return hit


def main(minutes):
    computer.set_up(EVIDENCE)
    FAULTS.mkdir(mode=0o777, exist_ok=True)
    FAULTS.chmod(0o777)
    versions = subprocess.run(["dpkg-query", "-W"], capture_output=True, text=True, check=True).stdout
    (EVIDENCE / "versions.txt").write_text(versions)
    (EVIDENCE / "processor.txt").write_text(read("/proc/cpuinfo").split("\n\n")[0] + "\n")
    print(f"{os.cpu_count()} processors, for the lab (microseconds of each period): {read(CGROUP / 'cpu.max')}")
    print(next(line for line in read("/proc/cpuinfo").splitlines() if line.startswith("model name")))
    print(subprocess.run(["/opt/lab-fault/xsave"], capture_output=True, text=True, check=True).stdout, end="")
    print(*(line for line in versions.splitlines() if "webkit2gtk-4" in line or "gstreamer1.0-0" in line), sep="\n")
    sent = getattr(signal, f"SIG{os.environ['LAB_FAULT']}") if os.environ.get("LAB_FAULT") else None
    coroner = Coroner()
    coroner.start()
    trials(coroner)
    coroner.keeps_memory = os.environ.get("LAB_MEMORY") == "1"
    began = time.monotonic()
    entries = failures = 0
    end = None
    while time.monotonic() - began < minutes * 60 and failures < 3 and not (end and "DIED" in end):
        entries += 1
        started = time.monotonic()
        bench = Bench(f"entry-{entries:03d}", PACKAGE)
        coroner.folder = bench.folder
        memory = Memory(bench.folder / "memory.csv")
        memory.start()
        end = enter(bench, sent if entries == 2 else None)
        if end:
            coroner.finished()
        failures += bool(end)
        memory.over.set()
        memory.join()
        bench.clean_up()
        print(f"{entries}: {time.monotonic() - started:.0f} s, page at most {memory.peak // 1024} MB, "
              f"{end or 'ok'}", flush=True)  # fmt: skip
        if not end:
            subprocess.run(["rm", "-r", str(bench.folder)], check=True)
    died = bool(end and "DIED" in end)
    print(f"{entries} entries, {'the last page died' if died else 'no page died'}, {failures} failures")
    subprocess.run(["chown", "-R", f"--reference={EVIDENCE}", EVIDENCE], check=True)
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main(float(sys.argv[1]) if len(sys.argv) > 1 else 120))
