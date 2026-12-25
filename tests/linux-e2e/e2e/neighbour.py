"""A second person logged in on the candidate's computer, with their own app.

The scenario talks to it through `neighbour()`. The other half runs as
`LAB_USER=neighbour python3 -m e2e.neighbour <folder for logs>`: a desktop and an
app of its own, and one command for that app per line.
"""

import json
import os
import subprocess
import sys
from contextlib import contextmanager

from e2e import desktop

NAME = "neighbour"


class Neighbour:
    def __init__(self, process):
        self._process = process

    def _ask(self, order):
        self._process.stdin.write(json.dumps(order) + "\n")
        self._process.stdin.flush()
        answer = self._process.stdout.readline()
        assert answer, "the second person's side has ended, see neighbour.log"
        return json.loads(answer)

    def invoke(self, command, **arguments):
        return self._ask([command, arguments])

    def close_app(self):
        return self._ask(["close", {}])


@contextmanager
def neighbour(folder):
    if subprocess.run(["id", NAME], capture_output=True).returncode:
        subprocess.run(["useradd", "--create-home", "--uid", "1001", NAME], check=True)
    folder = folder / NAME
    folder.mkdir()
    with open(folder / "neighbour.log", "w") as log:
        process = subprocess.Popen(
            [sys.executable, "-m", "e2e.neighbour", folder],
            env={**os.environ, "LAB_USER": NAME},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=log, text=True,
        )  # fmt: skip
        person = Neighbour(process)
        try:
            person._ask(["open", {}])
            yield person
        finally:
            process.stdin.close()
            process.wait(60)


def main(folder):
    subprocess.run(["pkill", "-KILL", "-u", desktop.USER], check=False)
    desktop.forget_everything()
    screen = desktop.Desktop(folder)
    page = None
    try:
        screen.start()
        for line in sys.stdin:
            command, arguments = json.loads(line)
            if command == "open":
                page, answer = screen.open_app(), {"ok": None}
                page.sees("Enter the email you registered with")
            elif command == "close":
                desktop.close_app()
                answer = {"ok": None}
            else:
                answer = page.invoke(command, **arguments)
            print(json.dumps(answer), flush=True)
    finally:
        subprocess.run(["pkill", "-KILL", "-u", desktop.USER], check=False)
        screen.stop()


if __name__ == "__main__":
    main(sys.argv[1])
