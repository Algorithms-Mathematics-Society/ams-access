"""The two detectors of the exam in a bare web view, under several settings of the engine.

  trial.py run <folder> [--copy 1] [--at-once 4] [--share 1.0] [--only name,name] [--seed 1]
  trial.py sum <folder with the results of all copies>

How much is run is fixed here, before anything runs, and does not depend on what is seen. The
fault that is looked for came in about 1.5 of 100 loads. With 600 loads without one, a rate above
0.5 of 100 is excluded at 95 %; and a setting with 1.5 of 100 against one with none is told apart
(Fisher, one-sided, 5 %) in more than 9 of 10 trials. Each of COPIES computers runs every
setting, in a mixed order, so that no setting has a better computer.

What it is about: WebKitGTK before 2.52 takes its stack back after a call with two instructions,
`mov rsp, rbp; sub rsp, X`, in its interpreters and in compiled WebAssembly. A signal between the
two is written over the variables of the function that runs. Each function that a compiler thread
finishes sends one to the page. See watch.c, and https://bugs.webkit.org/show_bug.cgi?id=299586.
"""

import argparse
import json
import math
import os
import queue
import random
import subprocess
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
COPIES = 8
LEFT_ALONE = ""
REPAIR = "useWasmIPInt=0"
# Without an interpreter the whole module is compiled before it starts, and without OMG nothing is
# compiled again while it runs. So the signals of the compiler threads do not meet running code.
BEFORE = "useWasmIPInt=0,useWasmLLInt=0,useOMGJIT=0"

# name: Ubuntu (and the version of its WebKit package, if not the newest), options of the engine, page, pages for each copy, extra environment.
# "loads" is rounds * pages: 30 * 3 * 8 = 720 for most.
ROUNDS = "rounds=30&looks=2"
SETTINGS = {
    "default": ("22.04", LEFT_ALONE, ROUNDS, 3, {}),
    "no IPInt": ("22.04", REPAIR, ROUNDS, 3, {}),
    "no IPInt, no OMG": ("22.04", f"{REPAIR},useOMGJIT=0", ROUNDS, 3, {}),
    "no IPInt, window closed": ("22.04", REPAIR, ROUNDS, 3, {"CLOSE_THE_WINDOW": "1"}),
    "default, window closed": ("22.04", LEFT_ALONE, ROUNDS, 3, {"CLOSE_THE_WINDOW": "1"}),
    "no IPInt, compiled in the main thread": ("22.04", f"{REPAIR},useConcurrentJIT=0", ROUNDS, 3, {}),
    "no interpreter": ("22.04", f"{REPAIR},useWasmLLInt=0", ROUNDS, 3, {}),
    "no IPInt, compiled later": ("22.04", f"{REPAIR},thresholdForBBQOptimizeAfterWarmUp=15000,"
                                 "thresholdForBBQOptimizeSoon=5000", ROUNDS, 3, {}),
    "all compiled before it runs": ("22.04", BEFORE, ROUNDS, 3, {}),
    "default, 20000 signals a second": ("22.04", LEFT_ALONE, ROUNDS, 1, {"PROD": "50"}),
    "no IPInt, 20000 signals a second": ("22.04", REPAIR, ROUNDS, 1, {"PROD": "50"}),
    "no IPInt, 2000 signals a second": ("22.04", REPAIR, ROUNDS, 1, {"PROD": "500"}),
    "no IPInt, window closed, 20000 signals a second":
        ("22.04", REPAIR, ROUNDS, 1, {"PROD": "50", "CLOSE_THE_WINDOW": "1"}),
    "all compiled before it runs, 20000 signals a second": ("22.04", BEFORE, ROUNDS, 1, {"PROD": "50"}),
    "24.04, 20000 signals a second": ("24.04", LEFT_ALONE, ROUNDS, 1, {"PROD": "50"}),
    "no IPInt, only load and close": ("22.04", REPAIR, "rounds=40&looks=0", 3, {}),
    "no IPInt, only load and close, window closed":
        ("22.04", REPAIR, "rounds=40&looks=0", 3, {"CLOSE_THE_WINDOW": "1"}),
    "no IPInt, one load, 300 looks": ("22.04", REPAIR, "rounds=1&looks=300", 25, {}),
    "no IPInt, one load, 5000 looks": ("22.04", REPAIR, "rounds=1&looks=5000", 1, {}),
    "no IPInt, only load and close, memory watched": ("22.04", REPAIR, "rounds=40&looks=0&fine=90", 3, {}),
    "24.04": ("24.04", LEFT_ALONE, ROUNDS, 5, {}),
    "24.04, one load, 300 looks": ("24.04", LEFT_ALONE, "rounds=1&looks=300", 25, {}),
}
# Ubuntu 24.04 as it came and never updated. Its WebKit has the same step in two, and compiled code
# has it too, but the signals come from fewer places. (22.04 as it came has 2.36.0: the app does
# not start there, it needs a function that came with 2.40.)
MAIN = "useWasmIPInt=0,useConcurrentJIT=0"
AS_IT_CAME = "24.04 2.44.0-2"
OLDER = {
    "2.44.0": (AS_IT_CAME, LEFT_ALONE, ROUNDS, 3, {}),
    "2.44.0, all compiled before it runs": (AS_IT_CAME, BEFORE, ROUNDS, 3, {}),
    "2.44.0, compiled in the main thread": (AS_IT_CAME, MAIN, ROUNDS, 3, {}),
    "2.44.0, 20000 signals a second": (AS_IT_CAME, LEFT_ALONE, ROUNDS, 2, {"PROD": "50"}),
    "2.44.0, all compiled before it runs, 20000 signals a second": (AS_IT_CAME, BEFORE, ROUNDS, 2, {"PROD": "50"}),
    "2.44.0, compiled in the main thread, 20000 signals a second": (AS_IT_CAME, MAIN, ROUNDS, 2, {"PROD": "50"}),
    "2.44.0, one load, 300 looks": (AS_IT_CAME, LEFT_ALONE, "rounds=1&looks=300", 10, {}),
}
# The detectors need SIMD, which only the compiled tiers have, so this cannot run. One page a
# copy, to show it.
CANNOT = {"nothing compiled": ("22.04", f"{REPAIR},useBBQJIT=0,useOMGJIT=0", ROUNDS, 1, {})}


def number(page, name):
    return int(dict(part.split("=") for part in page.split("&")).get(name, 0))


def image(system):
    return "detector-trial:" + system.replace(" ", "-")


def build(system):
    ubuntu, _, webkit = system.partition(" ")
    subprocess.run(
        ["docker", "build", "--quiet", "--build-arg", f"UBUNTU={ubuntu}", "--build-arg", f"WEBKIT={webkit}",
         "--tag", image(system), "--build-context", f"scripts={HERE.parents[2] / 'scripts'}",
         "--build-context", f"docker={HERE.parent / 'docker'}", str(HERE)],
        check=True, stdout=subprocess.DEVNULL)


def one_page(setting, page, pages):
    ubuntu, options, _, _, extra = setting
    env = [f"JSC_{o}" for o in options.split(",") if o] + [f"{k}={v}" for k, v in extra.items()]
    command = ["docker", "run", "--rm", "--init", "--network", "none", "--cpus", "1", "--memory", "3g",
               "--shm-size", "512m", "--ulimit", "core=0", "--volume", f"{pages}:/pages:ro"]
    for e in env:
        command += ["--env", e]
    limit = 180 + 8 * number(page, "rounds") + number(page, "looks")
    try:
        done = subprocess.run([*command, image(ubuntu), page], capture_output=True, text=True,
                              timeout=limit * 3)
        return json.loads(done.stdout.splitlines()[-1])
    except (subprocess.TimeoutExpired, json.JSONDecodeError, IndexError) as error:
        return {"result": "no result", "rounds": 0, "errors": repr(error)[:500]}


def run(given):
    out = Path(given.folder)
    out.mkdir(parents=True, exist_ok=True)
    pages = Path(os.environ["DETECTOR_PAGES"]).resolve()
    settings = OLDER if given.older else {**SETTINGS, **CANNOT}
    if given.only:
        settings = {name: settings[name] for name in given.only.split(";")}
    for ubuntu in sorted({s[0] for s in settings.values()}):
        build(ubuntu)
    # Whole rounds are owed. A page that fails gives back the rounds it did not get to.
    tasks = [(name, number(s[2], "rounds")) for name, s in settings.items()
             for _ in range(max(1, round(s[3] * given.share)))]
    random.Random(given.seed + given.copy).shuffle(tasks)
    todo, left = queue.Queue(), [len(tasks)]
    for task in tasks:
        todo.put(task)
    broken = []  # a page that does not even begin says something about the trial, not about WebKit
    lock, until = threading.Lock(), time.monotonic() + given.minutes * 60

    def work():
        while time.monotonic() < until:
            try:
                name, rounds = todo.get(timeout=1)
            except queue.Empty:
                if left[0] <= 0:
                    return
                continue
            setting = settings[name]
            page = setting[2].replace(f"rounds={number(setting[2], 'rounds')}", f"rounds={rounds}")
            if broken:
                return
            seen = {"setting": name, "copy": given.copy, "page": page, **one_page(setting, page, pages)}
            with lock:
                with open(out / f"pages-{given.copy}.jsonl", "a") as file:
                    file.write(json.dumps(seen) + "\n")
                if seen["result"] in ("no start", "no result") and name not in CANNOT:
                    broken.append(f"{name}: {seen}"[:3000])
                rest = rounds - max(1, seen["rounds"])
                if seen["result"] in ("failed", "ended", "still") and rest > 0 and name not in CANNOT:
                    todo.put((name, rest))
                else:
                    left[0] -= 1
                told = [f'{s.get("type")} {s.get("where", s.get("moment", ""))} {s.get("error", s.get("count", ""))}'
                        for s in seen.get("said", []) if s["type"] != "done"]
                print(f'{seen["result"]:9} {seen["rounds"]:3} of {rounds:3} rounds {seen.get("seconds", 0):6} s  '
                      f'{seen.get("inside the window", "?"):3} of {seen.get("stops of the main thread", "?"):6} signals inside  '
                      f'{name}  {"; ".join(told)[:300]}', flush=True)

    workers = [threading.Thread(target=work) for _ in range(given.at_once)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join()
    if broken:
        raise SystemExit("THE TRIAL IS BROKEN\n" + "\n".join(broken))
    if left[0] > 0:
        print(f"NOT FINISHED: {left[0]} pages were left when the time was over")


def excluded(failures, tries):
    """The rate above which there would be fewer failures than seen in 19 of 20 trials."""
    low, high = 0.0, 1.0
    for _ in range(50):
        rate = (low + high) / 2
        chance = sum(math.comb(tries, k) * rate**k * (1 - rate) ** (tries - k) for k in range(failures + 1))
        low, high = (rate, high) if chance > 0.05 else (low, rate)
    return high


def fewer(failures, tries, base_failures, base_tries):
    """Fisher, one-sided: the chance of this few failures when the rate is that of the base."""
    both = failures + base_failures
    return sum(math.comb(tries, k) * math.comb(base_tries, both - k) for k in range(failures + 1)) / math.comb(
        tries + base_tries, both)


def add_up(folder):
    seen = [json.loads(line) for file in sorted(Path(folder).rglob("pages-*.jsonl")) for line in open(file)]
    BAD = ("failed", "ended", "still")
    rows = {}
    for name in {**SETTINGS, **CANNOT, **OLDER}:
        mine = [s for s in seen if s["setting"] == name]
        if mine:
            loads = sum(s["rounds"] for s in mine)
            looks = sum(s["rounds"] * number(s["page"], "looks") if s["result"] == "done" else 0 for s in mine)
            rows[name] = (loads, looks, sum(s["result"] in BAD for s in mine), mine)
    first = "no IPInt" if "no IPInt" in rows else next(iter(rows))
    base = rows[first]
    print("| setting | loads | looks at least | failures | in 100 loads | at most, 95 % | as few by chance"
          " | how | signals a load | in the window, in 100 loads | load, look, later look in ms | memory, MB |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|")
    for name, (loads, looks, bad, mine) in rows.items():
        if not loads:
            print(f"| {name} | 0 | 0 | | | | | {mine[0]['result']} | | | | |")
            continue
        how = ", ".join(f"{sum(s['result'] == r for s in mine)} {r}" for r in ("failed", "still", "ended") if any(s["result"] == r for s in mine))
        stops = sum(s.get("stops of the main thread", 0) + s.get("prods", 0) for s in mine) / loads
        hits = 100 * sum(s.get("inside the window", 0) for s in mine) / loads
        times = [s["said"][-1]["times"] for s in mine if s["result"] == "done"]
        middle = ", ".join(str(sorted(t[k] for t in times)[len(times) // 2]) for k in ("load", "first look", "later look")
                           ) if times else ""
        peak = max(s.get("peak MB", 0) for s in mine)
        print(f"| {name} | {loads} | {looks} | {bad} | {100 * bad / loads:.2f} | {100 * excluded(bad, loads):.2f} | "
              f"{fewer(bad, loads, base[2], base[0]):.3f} | {how} | {stops:.0f} | {hits:.0f} | {middle} | {peak} |")
    print(f"\n\"As few by chance\" compares with \"{first}\". A setting is only better when it is small.\n")
    # A count of 0 in the window says something only where the window looks as watch.c knows it.
    print("| WebKit | after `mov rsp, rbp` in the library | signals after another one than the known | where |")
    print("|---|---|---|---|")
    for webkit in sorted({s["webkit"] for s in seen if s.get("webkit")}):
        mine = [s for s in seen if s.get("webkit") == webkit and not s.get("window")]
        steps = {json.dumps(s.get("steps in the engine")) for s in mine}
        others = {place.split(": ")[-1] for s in mine for place in s.get("other", [])}
        print(f"| {webkit} | {'; '.join(sorted(steps))} | {sum(s.get('after another mov rsp, rbp', 0) for s in mine)}"
              f" | {', '.join(sorted(others)[:10])} |")
    print()
    for s in seen:
        if s["result"] == "done" or s["setting"] in CANNOT:
            continue
        print(f"<details><summary>{s['setting']}, copy {s['copy']}: {s['result']} in round {s['rounds']} "
              f"({s.get('last title', '')})</summary>\n\n```")
        print(json.dumps({k: s.get(k) for k in ("webkit", "layout", "stops", "inside the window", "where", "said", "faults", "errors")}, indent=1)[:6000])
        print("```\n</details>\n")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("what", choices=["run", "sum"])
    parser.add_argument("folder")
    parser.add_argument("--copy", type=int, default=1)
    parser.add_argument("--at-once", type=int, default=4)
    parser.add_argument("--share", type=float, default=1.0)
    parser.add_argument("--minutes", type=float, default=280)
    parser.add_argument("--only", default="", help="names of settings, with ; between them")
    parser.add_argument("--older", action="store_true", help="the settings on 2.44.0 and nothing else")
    parser.add_argument("--seed", type=int, default=1)
    given = parser.parse_args()
    if given.what == "sum":
        return add_up(given.folder)
    run(given)


main()
