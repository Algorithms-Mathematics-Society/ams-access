"""The exam server of the Linux lab, for one test on this computer.

    python exam_server.py <certificate and key.pem> <address> <port> <control port>

The app gets the same answers as in tests/linux-e2e. The control port, on loopback
only, tells what was asked and changes the round, as in the lab.
"""

import io
import json
import select
import socket
import ssl
import sys
import time
from http.server import ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tests" / "linux-e2e"))

from e2e import exam_api, internet  # noqa: E402

# The address of the app's pages on Windows. The lab only knows that of Linux and macOS.
exam_api.ALLOWED_ORIGINS.add("http://tauri.localhost")


# Seconds between an entry of the server and its answer, for what the app sends (GET is
# never held up). What came of each is in ANSWERS.
SLOW = {"seconds": 0}
ANSWERS = []


class LocalOnly(internet.ApiHandler):
    def setup(self):
        if self.client_address[0] != "127.0.0.1":
            raise ConnectionError("only this computer is served")
        super().setup()

    def _app_has_gone(self):
        """While it waits for an answer the app says nothing: anything now is a goodbye."""
        plain = socket.socket(fileno=socket.dup(self.connection.fileno()))
        try:
            return bool(select.select([plain], [], [], 0)[0])
        finally:
            plain.close()

    def _reply(self, status, payload, extra=()):
        if self.command in ("GET", "OPTIONS"):
            return super()._reply(status, payload, extra)
        entry = {"method": self.command, "path": self.path, "status": status}
        entry.update(began=time.time(), cut=None, answered=None)
        ANSWERS.append(entry)
        # The app itself gives up a draft after 8 seconds, and a submission after 20.
        limit = SLOW["seconds"] if self.path.endswith("/submissions") else 6
        until = entry["began"] + min(SLOW["seconds"], limit)
        while time.time() < until and not entry["cut"]:
            if self._app_has_gone():
                entry["cut"] = time.time()
            time.sleep(0.05)
        super()._reply(status, payload, extra)
        entry["answered"] = time.time()


class Control(internet.ControlHandler):
    """Also: `slow`, and the answers to what the app sent."""

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        order = json.loads(raw or b"{}")
        if "slow" in order:
            SLOW["seconds"] = order["slow"]
        if order.get("reset"):
            ANSWERS.clear()
            SLOW["seconds"] = 0
        self.rfile = io.BytesIO(raw)
        super().do_POST()

    def do_GET(self):
        body = json.dumps({**internet.API.snapshot(), "answers": ANSWERS}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Quiet(ThreadingHTTPServer):
    def server_bind(self):
        # The one of HTTPServer also looks up this computer's name: half a minute on a Mac.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    def handle_error(self, request, client_address):
        pass  # A closed connection. What was asked and answered is in the control port.


def main(certificate, address, port, control):
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certificate)
    api = Quiet((address, int(port)), LocalOnly)
    api.socket = tls.wrap_socket(api.socket, server_side=True, do_handshake_on_connect=False)
    internet.serve(api)
    print("ready", flush=True)
    Quiet(("127.0.0.1", int(control)), Control).serve_forever()


if __name__ == "__main__":
    main(*sys.argv[1:])
