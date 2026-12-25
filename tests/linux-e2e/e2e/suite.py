"""Runs every scenario on the package that was built from this checkout.

    python3 -m e2e.suite [pattern ...]     (inside the candidate container)

A scenario is a function `scenario_*(bench)` in `scenarios/`.
"""

import importlib
import json
import pkgutil
import platform
import subprocess
import sys
import time
from pathlib import Path

import scenarios
from e2e import computer
from e2e.bench import EVIDENCE, Bench, StepFailed

PACKAGE = Path("/packages/ams-access.deb")


def discover(patterns):
    for module in sorted(m.name for m in pkgutil.iter_modules(scenarios.__path__)):
        for name, function in list(vars(importlib.import_module(f"scenarios.{module}")).items()):
            title = f"{module}.{name.removeprefix('scenario_')}"
            wanted = not patterns or any(pattern in title for pattern in patterns)
            if name.startswith("scenario_") and wanted and fits_here(title, function):
                yield title, function


def fits_here(title, function):
    here, needed = platform.freedesktop_os_release()["VERSION_ID"], getattr(function, "needs_ubuntu", "0")
    if float(here) < float(needed):
        print(f"\n{title}\n  not run: it needs UBUNTU={needed}, this is {here}", flush=True)
        return False
    return True


def run(title, function):
    print(f"\n{title}", flush=True)
    bench = Bench(title, PACKAGE)
    try:
        with bench.step("a clean desktop with the package installed"):
            bench.begin()
        function(bench)
    except StepFailed:
        pass
    finally:
        bench.clean_up()
    return {
        "scenario": title,
        "steps": bench.results,
        "observed": bench.observed,
        "passed": all(step["failure"] is None for step in bench.results),
    }


def main(patterns):
    began = time.monotonic()
    EVIDENCE.mkdir(exist_ok=True)
    computer.set_up(EVIDENCE)
    results = [run(title, function) for title, function in discover(patterns)]
    failed = [r["scenario"] for r in results if not r["passed"]]
    (EVIDENCE / "results.json").write_text(json.dumps(results, indent=1))
    # The evidence belongs to whoever started the run, not to root.
    subprocess.run(["chown", "-R", f"--reference={EVIDENCE}", EVIDENCE], check=True)
    steps = [step for r in results for step in r["steps"]]
    print(f"\n{len(results)} scenarios, {len(results) - len(failed)} passed, {len(failed)} failed; "
          f"{len(steps)} checks, {sum(s['failure'] is not None for s in steps)} failed; "
          f"{time.monotonic() - began:.0f}s")  # fmt: skip
    if failed:
        print("Failed:", *failed, sep="\n  ")
    if not results:
        print("No scenario has this name.")
    return 1 if failed or not results else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
