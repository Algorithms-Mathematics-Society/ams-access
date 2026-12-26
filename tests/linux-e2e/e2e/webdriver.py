"""The part of the W3C WebDriver protocol this suite needs, over tauri-driver."""

import base64
import http.client
import json
import time

from e2e.waiting import Hopeless, until

ELEMENT = "element-6066-11e4-a52e-4f735466cecf"
KEYS = {"Control": "\ue009", "Enter": "\ue007", "Escape": "\ue00c", "Backspace": "\ue003"}


class WebDriverError(Exception):
    pass


class Page:
    """The app's main window, seen and used the way a candidate does."""

    def __init__(self, driver_address, application, seconds):
        # One lasting connection. tauri-driver passes our headers on and pools its
        # own connections, so "Connection: close" (what urllib sends) makes
        # WebKitWebDriver close one that tauri-driver is about to use again.
        self._connection = http.client.HTTPConnection(driver_address, timeout=seconds)
        self._session = ""
        capabilities = {"alwaysMatch": {"tauri:options": {"application": application}}}
        answer = self._send("POST", "/session", {"capabilities": capabilities})
        self._connection.sock.settimeout(90)
        self._session = f"/session/{answer['sessionId']}"
        self._send("POST", "/timeouts", {"script": 60_000, "pageLoad": 60_000})

    def _send(self, method, path, body=None):
        data = None if body is None else json.dumps(body)
        headers = {"Content-Type": "application/json"}
        self._connection.request(method, self._session + path, data, headers)
        answer = self._connection.getresponse()
        content = answer.read()
        if answer.status == 404 and self._session and b"invalid session id" in content:
            # What the driver says once the process of the page, or the app, has ended.
            raise Hopeless(f"THE PAGE DIED: WebKitWebProcess or the app has ended ({method} {path})")
        if answer.status != 200:
            raise WebDriverError(f"{method} {path}: {content.decode(errors='replace')[:600]}")
        return json.loads(content)["value"]

    def close(self):
        self._send("DELETE", "")

    # Reading
    def url(self):
        return self._send("GET", "/url")

    def run(self, script, *arguments):
        return self._send("POST", "/execute/sync", {"script": script, "args": list(arguments)})

    def text(self):
        return self.run("return document.body.innerText")

    def screenshot(self):
        return base64.b64decode(self._send("GET", "/screenshot"))

    def invoke(self, command, **arguments):
        """Call a Tauri command as page script would: {"ok": value} or {"error": reason}."""
        script = """
            const done = arguments[arguments.length - 1];
            window.__TAURI__.core.invoke(arguments[0], arguments[1])
              .then((value) => done({ ok: value === undefined ? null : value }))
              .catch((error) => done({ error: error instanceof Error ? error.message : error }));
        """
        body = {"script": script, "args": [command, arguments]}
        return self._send("POST", "/execute/async", body)

    def must(self, command, value=None, **arguments):
        """Call a command and insist on its answer."""
        answer = self.invoke(command, **arguments)
        if answer != {"ok": value}:
            raise AssertionError(f"{command} answered {answer}, expected {value!r}")

    # Finding
    def _find(self, xpath):
        found = self._send("POST", "/elements", {"using": "xpath", "value": xpath})
        return next((e[ELEMENT] for e in found if self._is_shown(e[ELEMENT])), None)

    def _is_shown(self, element):
        try:
            return self._send("GET", f"/element/{element}/displayed")
        except WebDriverError as error:
            if "stale element reference" in str(error):
                return False  # The page has replaced it since it was found.
            raise

    def element(self, xpath, seconds=20):
        return until(lambda: self._find(xpath), f"element {xpath}", seconds)

    def sees(self, words, seconds=20):
        """Wait until the screen shows `words`, whatever their letter case."""
        until(
            lambda: words.casefold() in self.text().casefold(),
            f"the words {words!r} on {self.url()}",
            seconds,
        )

    def has_button(self, label):
        return self._find(button_xpath(label)) is not None

    # Acting
    def click(self, xpath, seconds=20):
        self._send("POST", f"/element/{self._at_rest(xpath, seconds)}/click", {})

    def _at_rest(self, xpath, seconds):
        """The driver reads where the element is, and clicks there afterwards. What still
        moves (the output panel takes 0.18 s to open) is somewhere else by then."""

        def standing_still():
            element = self._find(xpath)
            if element is None:
                return None
            place = self._send("GET", f"/element/{element}/rect")
            time.sleep(0.05)
            return element if self._send("GET", f"/element/{element}/rect") == place else None

        return until(standing_still, f"element {xpath}, at rest", seconds)

    def middle(self, xpath, seconds=20):
        """Where it is, for the mouse of the desktop: the exam fills the whole screen."""
        place = self._send("GET", f"/element/{self._at_rest(xpath, seconds)}/rect")
        return place["x"] + place["width"] / 2, place["y"] + place["height"] / 2

    def press_button(self, label, seconds=20):
        self.click(button_xpath(label), seconds)

    def fill(self, xpath, words):
        element = self.element(xpath)
        self._send("POST", f"/element/{element}/clear", {})
        self._send("POST", f"/element/{element}/value", {"text": words})

    def type(self, words):
        """Keystrokes to whatever has the focus."""
        self._keys([{"type": kind, "value": key} for key in words for kind in ("keyDown", "keyUp")])

    def press(self, *names):
        """One chord, for example press("Control", "a")."""
        keys = [KEYS.get(name, name) for name in names]
        self._keys(
            [{"type": "keyDown", "value": key} for key in keys]
            + [{"type": "keyUp", "value": key} for key in reversed(keys)]
        )

    def _keys(self, actions):
        self._send("POST", "/actions", {"actions": [{"type": "key", "id": "kb", "actions": actions}]})


def button_xpath(label):
    text = f"normalize-space(.)={json.dumps(label)} or @aria-label={json.dumps(label)}"
    return f"//*[self::button or self::a or @role='button'][{text}][not(@disabled)]"
