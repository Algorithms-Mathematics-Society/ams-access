"""The candidate's computer: a virtual X11 desktop with a real D-Bus session,
window manager, dconf, sound server and the installed package."""

import errno
import http.client
import os
import re
import shutil
import signal
import socket
import subprocess
import threading
import time
from contextlib import contextmanager, suppress
from pathlib import Path

from e2e.waiting import Hopeless, NeverHappened, until
from e2e.webdriver import Page

# e2e/neighbour.py is a second person with a desktop of their own.
USER = os.environ.get("LAB_USER", "candidate")
SEAT = 0 if USER == "candidate" else 1
UID = 1000 + SEAT
HOME = Path("/home") / USER
INSTALLED = "/usr/bin/ams-access"
APP_IMAGE = Path("/opt/candidate/AMS Access.AppImage")
APP = INSTALLED  # Or the AppImage, see install_package.
STATE = HOME / ".local/state/ams-access"
DRIVER_PORT = 4444 + 10 * SEAT
DRIVER = f"127.0.0.1:{DRIVER_PORT}"
DISPLAY = f":{99 - SEAT}"
SCREEN = (1600, 1000)
# Where stand_ins/labcamera.c was built to.
LAB_CAMERA = Path("/opt/lab-camera")

ENVIRONMENT = {
    "HOME": str(HOME),
    "USER": USER,
    "LANG": "C.UTF-8",
    "PATH": "/usr/local/bin:/usr/bin:/bin",
    "DISPLAY": DISPLAY,
    "XDG_RUNTIME_DIR": f"/run/user/{UID}",
    "DBUS_SESSION_BUS_ADDRESS": f"unix:path=/run/user/{UID}/bus",
    "XDG_CURRENT_DESKTOP": "ubuntu:GNOME",
    "XDG_SESSION_TYPE": "x11",
    "GST_PLUGIN_PATH": str(LAB_CAMERA),
    # The lab has no FUSE to mount an AppImage with.
    "APPIMAGE_EXTRACT_AND_RUN": "1",
    # The browser of scenarios/surroundings.py: its sandbox needs more rights than a
    # container has. The exam app does not use one.
    "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS": "1",
    # No GPU in the lab; the candidate's own machine uses its own.
    "LIBGL_ALWAYS_SOFTWARE": "1",
    # Without this, drawing in software keeps half of a 12 core computer busy.
    "LP_NUM_THREADS": "2",
}
# On a busy build machine the app cannot start `gsettings` as often as it needs
# to within its time limit; see stand_ins/gsettings-server.c.
QUICK_SETTINGS = Path("/opt/lab-gsettings")
BUSY_HOST = os.environ.get("BUSY_HOST") == "1"
if BUSY_HOST:
    ENVIRONMENT["PATH"] = f"{QUICK_SETTINGS}:{ENVIRONMENT['PATH']}"


def as_candidate(*command):
    return ["setpriv", f"--reuid={UID}", f"--regid={UID}", "--init-groups", "--", *command]


def read(*command):
    """Output of a command run in the candidate's session."""
    done = subprocess.run(
        as_candidate(*command), env=ENVIRONMENT, capture_output=True, text=True, timeout=30
    )
    if done.returncode:
        raise RuntimeError(f"{' '.join(command)}: {done.stderr.strip()}")
    return done.stdout


class Desktop:
    def __init__(self, logs):
        self.logs = Path(logs)
        self._running = []

    def spawn(self, name, *command, root=False):
        log = open(self.logs / f"{name}.log", "ab")
        process = subprocess.Popen(
            command if root else as_candidate(*command),
            env=ENVIRONMENT,
            stdout=log,
            stderr=log,
            start_new_session=True,
        )
        self._running.append(process)
        return process

    def start(self):
        runtime = Path(ENVIRONMENT["XDG_RUNTIME_DIR"])
        runtime.mkdir(parents=True, exist_ok=True)
        os.chown(runtime, UID, UID)
        runtime.chmod(0o700)
        width, height = SCREEN
        self.spawn("xvfb", "Xvfb", DISPLAY, "-screen", "0", f"{width}x{height}x24", "-noreset")
        until(lambda: read("xdpyinfo"), "the virtual screen")
        address = ENVIRONMENT["DBUS_SESSION_BUS_ADDRESS"]
        self.spawn("dbus", "dbus-daemon", "--session", "--nofork", f"--address={address}")
        until((runtime / "bus").exists, "the session bus")
        if BUSY_HOST:
            socket = runtime / "gsettings-server"
            socket.unlink(missing_ok=True)
            self.spawn("gsettings-server", str(QUICK_SETTINGS / "gsettings-server"), str(socket))
            until(socket.exists, "the settings server")
        self.spawn("openbox", "openbox")
        until(lambda: "openbox" in read("wmctrl", "-m").lower(), "the window manager")
        self.spawn("pulseaudio", "pulseaudio", "--daemonize=no", "--exit-idle-time=-1")
        until(lambda: read("pactl", "info"), "the sound server")
        # A microphone that hears a steady tone, so the level check has a signal.
        read("pactl", "load-module", "module-null-sink", "sink_name=room")
        read("pactl", "load-module", "module-sine", "sink=room", "frequency=300")
        read(
            "pactl", "load-module", "module-remap-source",
            "master=room.monitor", "source_name=mic", "source_properties=device.description=LabMic",
        )  # fmt: skip
        read("pactl", "set-default-source", "mic")

    def stop(self):
        for process in reversed(self._running):
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait()

    # The app
    def open_app(self, seconds=90):
        """A new driver each time: the last one may have died with the app."""
        self._end_drivers()
        log = self.logs / "tauri-driver.log"
        said = log.stat().st_size if log.exists() else 0
        driver = self.spawn(
            "tauri-driver", "tauri-driver", "--port", str(DRIVER_PORT),
            "--native-port", str(DRIVER_PORT + 1), "--native-driver", "/usr/bin/WebKitWebDriver",
        )  # fmt: skip

        def answers():
            if driver.poll() is not None:
                last = log.read_bytes()[said:].decode(errors="replace").strip().splitlines()[-1:]
                raise Hopeless(f"tauri-driver ended with {driver.returncode}: {' '.join(last)}")
            return driver_answers()

        until(answers, "tauri-driver")
        return Page(DRIVER, APP, seconds)

    def _end_drivers(self):
        """A killed driver keeps its port until it is really gone."""
        drivers = ("-u", USER, "tauri-driver|WebKitWebDrive")
        subprocess.run(["pkill", "-KILL", *drivers], check=False)

        def ended():
            for process in self._running:
                process.poll()  # One that nobody has asked about stays in the list.
            return subprocess.run(["pgrep", *drivers], stdout=subprocess.DEVNULL).returncode == 1

        until(ended, "the last driver to end")
        for port in (DRIVER_PORT, DRIVER_PORT + 1):
            try:
                until(lambda: socket.create_server(("127.0.0.1", port)).close() is None, f"port {port} to be free")
            except NeverHappened as error:
                holder = subprocess.run(["ss", "-Hltnp", f"sport = :{port}"], capture_output=True, text=True)
                raise NeverHappened(f"{error} Held by: {holder.stdout.strip()}") from None

    def screenshot(self, path):
        subprocess.run(
            ["import", "-window", "root", str(path)], env=ENVIRONMENT, timeout=30, check=False
        )


def driver_answers():
    """Not with urllib: its "Connection: close" can end the next request too (see Page)."""
    connection = http.client.HTTPConnection(DRIVER, timeout=5)
    try:
        connection.request("GET", "/status")
        return connection.getresponse().status == 200
    finally:
        connection.close()


def app_pids():
    pids = []
    for entry in Path("/proc").iterdir():
        try:
            # An AppImage unpacks itself: only the end of the path is the same.
            if entry.name.isdigit() and entry.stat().st_uid == UID and INSTALLED in os.readlink(entry / "exe"):
                pids.append(int(entry.name))
        except OSError:
            pass  # A process that ended between the listing and the look.
    return pids


def app_family():
    """The app, its web processes and the helpers it starts as the candidate."""
    listed = subprocess.run(
        ["pgrep", "-l", "-u", USER, "ams-|WebKitWebProces|WebKitNetwork"], capture_output=True, text=True
    )
    return listed.stdout.splitlines()


def wait_until_closed(seconds=20):
    until(lambda: not app_pids(), "the app to close", seconds)


def kill_app():
    """What a crash or a power cut leaves: nothing of ours gets to run."""
    for pid in app_pids():
        os.kill(pid, signal.SIGKILL)
    wait_until_closed()


def page_pids():
    listed = subprocess.run(["pgrep", "-u", USER, "-f", "WebKitWebProcess"], capture_output=True, text=True)
    return [int(pid) for pid in listed.stdout.split()]


def kill_page():
    """What a fault in the web engine leaves: the app lives, its page does not. Not with
    SIGSEGV: the engine catches that one, and survives it when there was no fault."""
    before = page_pids()
    for pid in before:
        os.kill(pid, signal.SIGKILL)
    until(lambda: not set(before) & set(page_pids()), "the page's process to end")


def hold_page(seconds, app_too=False):
    """A page that answers nothing for a while. With the app itself: a computer that sleeps."""
    held = page_pids() + (app_pids() if app_too else [])
    for pid in held:
        os.kill(pid, signal.SIGSTOP)
    time.sleep(seconds)
    for pid in held:
        os.kill(pid, signal.SIGCONT)


@contextmanager
def slow_page(share):
    """The page's process gets this share of its time, also one that starts meanwhile."""
    over = threading.Event()

    def brake():
        while not over.is_set():
            for word, seconds in ((signal.SIGSTOP, 0.2 * (1 - share)), (signal.SIGCONT, 0.2 * share)):
                for pid in page_pids():
                    with suppress(ProcessLookupError):
                        os.kill(pid, word)
                time.sleep(seconds)

    braking = threading.Thread(target=brake)
    braking.start()
    try:
        yield
    finally:
        over.set()
        braking.join()


def terminate_app():
    for pid in app_pids():
        os.kill(pid, signal.SIGTERM)
    wait_until_closed()


def fake_program(name):
    """A harmless process that looks like `name` in the process list."""
    return ["bash", "-c", f"exec -a {name} sleep 600"]


# Windows, read from the window manager rather than from the app
def app_window():
    for line in read("wmctrl", "-l", "-p", "-G").splitlines():
        window, _desktop, pid, x, y, width, height, _host, *title = line.split()
        if int(pid) in app_pids():
            state = read("xprop", "-id", window, "_NET_WM_STATE")
            return {
                "id": window,
                "title": " ".join(title),
                "frame": tuple(map(int, (x, y, width, height))),
                "state": sorted(re.findall(r"_NET_WM_STATE_(\w+)", state)),
            }
    return None


def stacking_order():
    """Window ids from the bottom to the top, in wmctrl's notation."""
    listed = read("xprop", "-root", "_NET_CLIENT_LIST_STACKING")
    return [f"0x{int(window, 16):08x}" for window in re.findall(r"0x[0-9a-f]+", listed)]


def close_app():
    """The close button of the app's window."""
    read("wmctrl", "-i", "-c", app_window()["id"])
    wait_until_closed()


def close_windows_of(pid):
    """Close buttons of another process's windows, as the candidate would click them."""
    for window in until(lambda: windows_of(pid), "a window of the other process"):
        read("wmctrl", "-i", "-c", window)


def windows_of(pid):
    listed = (line.split()[:3] for line in read("wmctrl", "-l", "-p").splitlines())
    return [window for window, _desktop, owner in listed if int(owner) == pid]


def gsettings(*arguments):
    """Always the real tool, also when the app gets the quick one."""
    return read("/usr/bin/gsettings", *arguments)


def desktop_settings():
    """Every setting of every GNOME schema, exactly as the candidate has it."""
    return gsettings("list-recursively")


def press_keys(*chords):
    """Real keys through the X server, to whatever has the keyboard."""
    read("xdotool", "key", "--delay", "80", *chords)


def type_words(words):
    """The same, letter by letter."""
    read("xdotool", "type", "--delay", "80", words)


def click(x, y, times=1):
    read("xdotool", "mousemove", str(round(x)), str(round(y)), "click", "--repeat", str(times), "--delay", "60", "1")


def looks(x, y, width=60, height=20):
    """The colours around a place, to see later whether the same thing is still there."""
    corner = f"{width}x{height}+{round(x - width / 2)}+{round(y - height / 2)}"
    command = ["import", "-window", "root", "-crop", corner, "-depth", "8", "rgb:-"]
    return subprocess.run(command, env=ENVIRONMENT, capture_output=True, timeout=30, check=True).stdout


def looks_like(before, now):
    """Edges are not drawn the same to the last bit after a page is loaded again."""
    return len(before) == len(now) > 0 and all(abs(a - b) <= 8 for a, b in zip(before, now))


def clipboard():
    return read("xclip", "-selection", "clipboard", "-out")


def set_clipboard(words):
    command = as_candidate("xclip", "-selection", "clipboard", "-in")
    subprocess.run(command, env=ENVIRONMENT, input=words, text=True, timeout=30, check=True)


def user_changes():
    """dconf's own database: what is set by the user, not what is default."""
    return read("dconf", "dump", "/")


def install_package(path):
    """dpkg on a clean desktop, with the package's real maintainer scripts. An
    AppImage is only copied, as a candidate would."""
    global APP
    if path.suffix == ".AppImage":
        # In a folder of the candidate's own: only there can the app replace itself.
        APP_IMAGE.parent.mkdir(exist_ok=True)
        shutil.copy(path, APP_IMAGE)
        APP_IMAGE.chmod(0o755)
        for owned in (APP_IMAGE.parent, APP_IMAGE):
            os.chown(owned, UID, UID)
        APP = str(APP_IMAGE)
        return
    APP = INSTALLED
    done = subprocess.run(["dpkg", "--install", path], capture_output=True, text=True)
    if done.returncode:
        raise RuntimeError(f"dpkg --install {path}: {done.stdout}{done.stderr}")


def package_version():
    asked = ["dpkg-query", "--show", "--showformat", "${Version}", "ams-access"]
    return subprocess.run(asked, capture_output=True, text=True, check=True).stdout


def unpack_app_image():
    """An AppImage uses only the GStreamer plugins inside it, and the lab camera is one.
    Returns what the AppImage's own start would add to the environment."""
    global APP
    folder = APP_IMAGE.parent
    unpacked = folder / "squashfs-root"
    shutil.rmtree(unpacked, ignore_errors=True)  # Of the build before this one.
    command = as_candidate(str(APP_IMAGE), "--appimage-extract")
    subprocess.run(command, cwd=folder, env=ENVIRONMENT, stdout=subprocess.DEVNULL, timeout=120, check=True)
    shutil.copy(LAB_CAMERA / "libgstlabcamera.so", unpacked / "usr/lib/gstreamer-1.0")
    APP = str(unpacked / "AppRun")
    return {"APPDIR": str(unpacked)}


def fill_disk(*others):
    """Not a byte is left for the candidate, nor in the last block of the files `others`.
    The home folder is a disk of its own."""
    assert os.path.ismount(HOME), f"{HOME} has to be a small disk of its own"
    for path in (HOME / "filler", *others):
        with open(path, "ab", buffering=0) as filler:
            for size in (1 << 20, 1 << 12, 1):
                try:
                    while True:
                        filler.write(b"x" * size)
                except OSError as error:
                    if error.errno != errno.ENOSPC:
                        raise


def free_disk():
    (HOME / "filler").unlink()


def forget_everything():
    """A new account on the same computer: no profile, no desktop changes."""
    subprocess.run(["find", str(HOME), "-mindepth", "1", "-delete"], check=True)


