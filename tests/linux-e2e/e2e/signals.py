"""Which signals reach the page in an exam, and how many of them do harm.

    LAB_PROGRAM=e2e.signals tests/linux-e2e/run.sh <entries of each setting> <minutes in the exam> [first setting]

WebKitGTK 2.50 loses variables of the page when a signal comes inside a gap of two
instructions (stand_ins/pagewatch.c, https://bugs.webkit.org/show_bug.cgi?id=299586).
That a page fails is rare. That a signal comes inside the gap is much more frequent, so
it is counted here, in the real app over whole entries, for each setting by turns.
Prints one line of JSON for each entry; `sum` in place of the numbers adds them up."""

import json
import os
import struct
import subprocess
import sys
import time
from collections import defaultdict
from pathlib import Path

SETTINGS = {
    # The app itself sets JSC_useWasmIPInt=0 on the versions with the fault.
    "as on the branch": {},
    "all compiled before": {"JSC_useWasmLLInt": "0", "JSC_useOMGJIT": "0"},
    "compiled in the main thread": {"JSC_useConcurrentJIT": "0"},
}
# What the page was doing when a signal came, in the order of pagewatch.c. The first three have the gap.
PLACES = ("wasm in the interpreter", "wasm compiled", "JavaScript in the interpreter", "JavaScript compiled",
          "elsewhere in the engine", "waiting", "outside the engine")
# How long the page did nothing else since it was last asked.
FREEZE = """
if (!window.labTicks) {
  window.labTicks = { last: performance.now(), most: 0 };
  setInterval(() => {
    const now = performance.now();
    window.labTicks.most = Math.max(window.labTicks.most, now - window.labTicks.last - 20);
    window.labTicks.last = now;
  }, 20);
}
const most = Math.max(window.labTicks.most, performance.now() - window.labTicks.last - 20);
window.labTicks.most = 0;
return Math.round(most);
"""


def counts():
    """Of all processes of the page since the entry began."""
    whole = defaultdict(int)
    for file in Path("/tmp").glob("counts-*"):
        raw = file.read_bytes()
        words = struct.unpack("38l", raw[:304])
        for name, at in (("signals", 1), ("faults", 3), ("in the gap", 4), ("in the gap, interpreter", 37)):
            whole[name] += words[at]
        for k in range(24):
            name, times = struct.unpack("16sl", raw[304 + 24 * k : 328 + 24 * k])
            if times:
                whole["from " + (name.split(b"\0")[0].decode(errors="replace") or "itself")] += times
        for name, times in zip(PLACES, struct.unpack("7l", raw[1400:1456])):
            whole["at " + name] += times
        for number, times in enumerate(struct.unpack("65l", raw[880:1400])):
            if times:
                whole[f"signal {number}"] += times
    return dict(whole)


def memory(pids):
    most = 0
    for pid in pids:
        for line in Path(f"/proc/{pid}/status").read_text().splitlines():
            if line.startswith("VmHWM"):
                most = max(most, int(line.split()[1]) // 1024)
    return most


def enter(name, minutes):
    from e2e import candidate, desktop, network
    from e2e.bench import Bench
    from e2e.suite import PACKAGE
    from e2e.waiting import until
    from scenarios.exam import CODE, finish

    for file in Path("/tmp").glob("counts-*"):
        file.unlink()
    given = {"LD_PRELOAD": "/opt/lab-watch/watch.so", **SETTINGS[name]}
    desktop.ENVIRONMENT.update(given)
    bench = Bench("signals", PACKAGE)
    began, marks, end, most = time.monotonic(), [], "ok", 0

    def mark(what):
        marks.append({"at": round(time.monotonic() - began, 1), "what": what, "freeze ms": page.run(FREEZE), **counts()})

    try:
        bench.begin()
        page = bench.open_app()
        mark("home")
        candidate.sign_in(page)
        candidate.enter_contest(page)
        mark("setup")
        candidate.walk_through_setup(page, on_heading=mark)
        mark("exam opens")
        page.sees("Statement of problem A", 60)
        mark("paper")
        candidate.write_code(page, CODE)
        started = time.monotonic()
        # The detectors of the exam load in the first minute.
        while (gone := time.monotonic() - started) < minutes * 60:
            desktop.type_words(" ")
            time.sleep(5)
            if gone // 60 != (time.monotonic() - started) // 60:
                mark(f"minute {int((time.monotonic() - started) // 60)}")
        most = memory(desktop.page_pids())
        finish(page)
        mark("finished")
    except Exception as error:  # noqa: BLE001 - told with the rest
        end = repr(error)[:300]
        bench.desktop.screenshot(bench.folder / "screen.png")
    complaints = [e["evidence"] for e in network.exam_server()["events"] if e["kind"] == "presence_monitor_unavailable"]
    processes = len(list(Path("/tmp").glob("counts-*")))
    bench.clean_up()
    for key in given:
        desktop.ENVIRONMENT.pop(key)
    print(json.dumps({"setting": name, "end": end, "minutes": minutes, "page processes": processes,
                      "memory MB": most, "marks": marks, "complaints": complaints}), flush=True)  # fmt: skip
    subprocess.run(["chown", "-R", f"--reference={bench.folder.parent}", str(bench.folder)], check=False)
    until(lambda: not desktop.app_pids(), "the app to end")


def add_up(folder):
    lines = [line for file in sorted(Path(folder).rglob("signals*.log")) for line in open(file, errors="replace")]
    entries = [json.loads(line) for line in lines if line.startswith('{"setting"')]
    print("| setting | entries | not ok | complaints | signals an entry | in the gap, all entries (interpreter) |"
          " later, an hour: signals (in the gap) | longest freeze from the exam's start, ms | memory MB |")  # fmt: skip
    print("|---|---|---|---|---|---|---|---|---|")
    for name in SETTINGS:
        mine = [e for e in entries if e["setting"] == name and e["marks"]]
        if not mine:
            continue
        last = [e["marks"][-1] for e in mine]
        hours = signals = inside = 0
        for e in mine:
            minutes = [m for m in e["marks"] if m["what"].startswith("minute ")]
            if len(minutes) > 1:
                hours += (minutes[-1]["at"] - minutes[0]["at"]) / 3600
                signals += minutes[-1].get("signals", 0) - minutes[0].get("signals", 0)
                inside += minutes[-1].get("in the gap", 0) - minutes[0].get("in the gap", 0)
        freeze = sorted(max(m["freeze ms"] for m in e["marks"] if m["what"].startswith(("paper", "minute")) or m is e["marks"][-1]) for e in mine)
        rate = f"{signals / hours:.0f} ({inside / hours:.1f}), from {hours:.1f} h" if hours else ""
        print(f"| {name} | {len(mine)} | {sum(e['end'] != 'ok' for e in mine)} | {sum(bool(e['complaints']) for e in mine)} | "
              f"{sum(m.get('signals', 0) for m in last) / len(mine):.0f} | {sum(m.get('in the gap', 0) for m in last)} "
              f"({sum(m.get('in the gap, interpreter', 0) for m in last)}) | {rate} | "
              f"{freeze[len(freeze) // 2]}, at most {freeze[-1]} | {max(e['memory MB'] for e in mine)} |")  # fmt: skip
    print("\nWhat the page was doing when they came, all entries. Only the first three can be hurt. Each interruption"
          " is two signals, and the second finds the page waiting for it.\n")
    print("| setting | when | signals | " + " | ".join(PLACES) + " | in the gap |")
    print("|---" * (len(PLACES) + 4) + "|")
    for name in SETTINGS:
        for when in ("setup", "first minute", "later"):
            sums = defaultdict(int)
            for e in entries:
                before = {}
                for m in e["marks"] if e["setting"] == name else ():
                    minute = m["what"].startswith("minute ") or m["what"] == "finished"
                    part = "first minute" if m["what"] == "minute 1" else "later" if minute else "setup"
                    for key in ("signals", "in the gap", *("at " + p for p in PLACES)):
                        sums[key] += (m.get(key, 0) - before.get(key, 0)) if part == when else 0
                    before = m
            print(f"| {name} | {when} | {sums['signals']} | " + " | ".join(str(sums["at " + p]) for p in PLACES)
                  + f" | {sums['in the gap']} |")  # fmt: skip
    who = defaultdict(int)
    for e in entries:
        for key, times in (e["marks"][-1] if e["marks"] else {}).items():
            if key.startswith(("from ", "signal ")):
                who[f"{e['setting']}: {key}"] += times
    print("\nWho sends them, and other signals:", dict(who))
    for e in entries:
        if e["end"] != "ok" or e["complaints"]:
            print(f"\n{e['setting']}: {e['end']} {json.dumps(e['complaints'])[:600]} last {json.dumps(e['marks'][-1:])[:400]}")


def main():
    if sys.argv[1] == "sum":
        return add_up(sys.argv[2])
    from e2e import computer
    from e2e.bench import EVIDENCE

    entries, minutes, first = int(sys.argv[1]), float(sys.argv[2]), int(sys.argv[3]) if len(sys.argv) > 3 else 0
    computer.set_up(EVIDENCE)
    model = next(line for line in open("/proc/cpuinfo") if line.startswith("model name"))
    print(model.strip(), os.cpu_count(), "processors", flush=True)
    names = list(SETTINGS)
    for turn in range(entries):
        for k in range(len(names)):
            enter(names[(first + turn + k) % len(names)], minutes)


main()
