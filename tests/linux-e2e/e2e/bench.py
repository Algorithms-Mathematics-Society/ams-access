"""One scenario: named steps, checks, and evidence when they fail."""

import json
import shutil
import subprocess
import time
import traceback
from contextlib import contextmanager
from pathlib import Path

from e2e import computer, desktop, network

EVIDENCE = Path("/evidence")


class StepFailed(Exception):
    """The rest of this scenario depends on the step, so it ends here."""


class Bench:
    def __init__(self, scenario, package):
        self.package = package
        self.results = []
        self.observed = {}
        self.folder = EVIDENCE / scenario
        shutil.rmtree(self.folder, ignore_errors=True)
        self.folder.mkdir(parents=True)
        self.desktop = desktop.Desktop(self.folder)
        self.page = None

    # Results
    @contextmanager
    def step(self, name):
        began = time.monotonic()
        try:
            yield
        except StepFailed:
            raise
        except Exception as error:  # noqa: BLE001 - recorded with its evidence
            self._record(name, began, f"{type(error).__name__}: {error}")
            (self.folder / "traceback.txt").write_text(traceback.format_exc())
            self.keep_evidence(name)
            raise StepFailed(name) from error
        self._record(name, began)

    def check(self, name, actual, expected):
        """A fact the rest does not depend on: the scenario goes on after a failure."""
        failure = None if actual == expected else f"expected {expected!r}, got {actual!r}"
        self._record(name, time.monotonic(), failure)
        if failure:
            self.keep_evidence(name)

    def observe(self, name, value):
        """Not right or wrong by itself: for whoever reads results.json."""
        self.observed[name] = value

    def _record(self, name, began, failure=None):
        seconds = round(time.monotonic() - began, 1)
        self.results.append({"step": name, "seconds": seconds, "failure": failure})
        mark = "FAIL" if failure else "ok"
        print(f"  {mark:4} {name} ({seconds}s)" + (f"\n       {failure}" if failure else ""), flush=True)

    def keep_evidence(self, name):
        slug = "".join(c if c.isalnum() else "-" for c in name)[:60]
        self.desktop.screenshot(self.folder / f"{slug}.png")
        try:
            page = {"url": self.page.url(), "text": self.page.text()} if self.page else None
        except Exception as error:  # noqa: BLE001 - the page may be what broke
            page = repr(error)
        facts = {"page": page, "firewall": network.rules(), "window": self._window()}
        (self.folder / f"{slug}.json").write_text(json.dumps(facts, indent=1))

    def _window(self):
        try:
            return desktop.app_window()
        except Exception as error:  # noqa: BLE001 - evidence only
            return repr(error)

    # The computer
    def begin(self):
        """A clean account on a clean computer with the package installed."""
        self.clean_up()
        desktop.forget_everything()
        desktop.install_package(self.package)
        network.exam_server(reset=True)
        network.remember_neighbours()
        self.desktop.start()

    def clean_up(self):
        subprocess.run(["pkill", "-KILL", "-u", desktop.USER], check=False)
        self.desktop.stop()
        computer.remove_helper()
        network.flush_exam_rules()
        network.use_default_resolvers()

    def open_app(self):
        self.page = self.desktop.open_app()
        return self.page
