"""Runs in the container: one page, from its start to its last round or its first failure.

Prints one line of JSON. A page ends as "done", "failed" (the detector threw), "ended" (its
process died), "still" (no sign of life for STILL seconds) or "no start"."""

import collections
import http.server
import json
import os
import re
import signal
import struct
import subprocess
import sys
import threading
import time
from pathlib import Path

STILL = 90
said, spoke = [], [time.monotonic()]


class Pages(http.server.SimpleHTTPRequestHandler):
    extensions_map = {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
                      ".wasm": "application/wasm", ".json": "application/json", "": "application/octet-stream"}

    def do_POST(self):
        said.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
        spoke[0] = time.monotonic()
        self.send_response(204)
        self.end_headers()

    def log_message(self, *_):
        pass


def page_process():
    found = subprocess.run(["pgrep", "-f", "WebKitWebProcess"], capture_output=True, text=True).stdout.split()
    return int(found[0]) if found else None


def layout(pid):
    """Where the things lie that matter: stack, engine, its room for compiled code."""
    places = {}
    for line in Path(f"/proc/{pid}/maps").read_text().splitlines():
        span, rights, *rest = line.split(maxsplit=5)
        name = rest[-1] if len(rest) == 4 else ""
        start, end = (int(x, 16) for x in span.split("-"))
        if name == "[stack]":
            places["stack"] = f"{start:x}-{end:x}"
        elif "libjavascriptcoregtk" in name:
            places.setdefault("engine", f"{start:x}")
        elif "x" in rights and "w" in rights:
            places.setdefault("compiled code", f"{start:x}-{end:x}")
    return places


def place(address, places):
    engine = int(places.get("engine", "0"), 16)
    inside = engine and 0 <= address - engine < 1 << 26
    return f"engine+{address - engine:x}" if inside else f"compiled code {address:x}"


def close_the_window():
    """The same library, except that the stack is taken back in one instruction.

    shl r, 3; mov rsp, rbp; sub rsp, r        becomes  neg r; lea rsp, [rbp + r * 8]
    (nobody reads r after that, and the change in 2.52 overwrites it too)
    add rax, 96; mov rsp, rbp; sub rsp, rax   becomes  neg rax; lea rsp, [rbp + rax - 96]"""
    path = engine()
    code, places = path.read_bytes(), 0
    for old, new in (("48c1e203 4889ec 4829d4", "48f7da 488d64d500 6690"),
                     ("49c1e203 4889ec 4c29d4", "49f7da 4a8d64d500 6690"),
                     ("41c1e203 4889ec 4c29d4", "49f7da 4a8d64d500 6690"),
                     ("4883c060 4889ec 4829c4", "48f7d8 488d6405a0 6690")):
        old, new = bytes.fromhex(old), bytes.fromhex(new)
        places += code.count(old)
        code = code.replace(old, new)
    left = len(re.findall(rb"\x48\x89\xec[\x48\x4c]\x29[\xc4\xd4]", code))
    path.unlink()
    path.write_bytes(code)
    return {"closed": places, "left": left}


def steps_in_the_engine():
    """What the library has after `mov rsp, rbp`: the second instruction of the gap that watch.c
    knows, the end of a function, or something else, which then has to be looked at."""
    code, seen = engine().read_bytes(), collections.Counter()
    for found in re.finditer(rb"\x48(?:\x89\xec|\x8b\xe5)", code):
        after = code[found.end():found.end() + 3]
        known = after[:2] in (b"\x48\x29", b"\x4c\x29") and after[2:] in (b"\xd4", b"\xc4")
        seen["the gap" if known else "end of a function" if after[:1] == b"\x5d" else after.hex(" ")] += 1
    return dict(seen.most_common(20))


def engine():
    return next(Path("/usr/lib/x86_64-linux-gnu").glob("libjavascriptcoregtk-4.1.so.0.*"))


def main():
    query = sys.argv[1]
    steps = steps_in_the_engine()
    window = close_the_window() if os.environ.get("CLOSE_THE_WINDOW") else None
    os.environ.update(HOME="/tmp/home", XDG_RUNTIME_DIR="/tmp/run", DISPLAY=":7", NO_AT_BRIDGE="1",
                      LIBGL_ALWAYS_SOFTWARE="1", LP_NUM_THREADS="2",
                      WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS="1")
    for folder in ("/tmp/home", "/tmp/run"):
        os.makedirs(folder, 0o700)
    os.chdir("/pages")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 8000), Pages)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    subprocess.Popen(["Xvfb", ":7", "-screen", "0", "1280x800x24"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    while not os.path.exists("/tmp/.X11-unix/X7"):
        time.sleep(0.05)

    errors = open("/tmp/errors", "w+", errors="replace")
    began = spoke[0] = time.monotonic()
    viewer = subprocess.Popen(
        ["dbus-run-session", "--", "/opt/trial/viewer", f"http://localhost:8000/page.html?{query}"],
        env={**os.environ, "LD_PRELOAD": "/opt/trial/watch.so"},
        stdout=subprocess.PIPE, stderr=errors, text=True, errors="replace")
    state = {"title": "", "webkit": "", "ended": None, "console": []}

    def read():
        for line in viewer.stdout:
            if line.startswith("TITLE "):
                state["title"] = line[6:].strip()
                spoke[0] = time.monotonic()
            elif line.startswith("WEBKIT "):
                state["webkit"] = line.split()[1]
            elif line.startswith("ENDED "):
                state["ended"] = line.split()[1]
            elif "CONSOLE" in line and len(state["console"]) < 10:
                state["console"].append(line.strip()[:300])

    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    places, result = {}, None
    while result is None:
        time.sleep(0.2)
        if not places and state["title"] and page_process():
            places = layout(page_process())
        last = said[-1]["type"] if said else ""
        if last == "done":
            result = last
        elif last == "failed":
            result = last if said[-1]["round"] else "no start"
        elif viewer.poll() is not None:
            reader.join(5)
            result = "ended"
        elif time.monotonic() - spoke[0] > STILL:
            result = "still" if state["title"] else "no start"
    seconds = time.monotonic() - began
    pid = page_process()
    if result in ("still", "no start") and pid:
        for _ in range(5):
            os.kill(pid, signal.SIGRTMIN + 8)
            time.sleep(0.3)
    try:
        peak = int(re.search(r"VmHWM:\s+(\d+)", Path(f"/proc/{pid}/status").read_text())[1]) // 1024
    except (OSError, TypeError):
        peak = 0
    try:
        counts = struct.unpack("70l", Path("/tmp/counts").read_bytes()[:560])
    except (OSError, struct.error):
        counts = (0,) * 70
    errors.flush()
    errors.seek(0)
    text = errors.read()
    faults = [line for line in text.splitlines() if line.startswith("FAULT")][:120]
    begun = [int(n) for n in re.findall(r"round (\d+)", state["title"])]
    ends = said[-1] if said and said[-1]["type"] in ("done", "failed") else {}
    print(json.dumps({
        "result": result, "rounds": ends.get("round") or (begun[0] if begun else 0),
        "last title": state["title"], "seconds": round(seconds, 1), "webkit": state["webkit"],
        "layout": places, "peak MB": peak, "said": said[-40:], "faults": faults, "ended": state["ended"],
        "stops": counts[0], "stops of the main thread": counts[1], "prods": counts[2],
        "inside the window": counts[4], "window": window,
        "steps in the engine": steps, "after another mov rsp, rbp": counts[37],
        "other": [f"{place(counts[38 + 2 * n], places)}: {struct.pack('l', counts[39 + 2 * n]).hex(' ')}"
                  for n in range(min(16, counts[37]))],
        "where": [f"{place(counts[5 + 2 * n], places)}, frame {counts[6 + 2 * n]:x}"
                  for n in [k % 16 for k in range(max(0, counts[4] - 16), counts[4])]],
        "console": [] if result == "done" else state["console"],
        "errors": "" if result == "done" else text[-3000:],
    }), flush=True)
    viewer.kill()
    os._exit(0)


main()
