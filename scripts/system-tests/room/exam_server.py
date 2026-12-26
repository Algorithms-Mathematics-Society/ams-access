"""The exam server of the Linux lab, for one test on this computer.

    python exam_server.py <certificate and key.pem> <address> <port> <control port>

The app gets the same answers as in tests/linux-e2e. The control port, on loopback
only, tells what was asked and changes the round, as in the lab.
"""

import ssl
import sys
from http.server import ThreadingHTTPServer
from pathlib import Path
from socketserver import TCPServer

sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "tests" / "linux-e2e"))

from e2e import exam_api, internet  # noqa: E402

# The address of the app's pages on Windows. The lab only knows that of Linux and macOS.
exam_api.ALLOWED_ORIGINS.add("http://tauri.localhost")


class LocalOnly(internet.ApiHandler):
    def setup(self):
        if self.client_address[0] != "127.0.0.1":
            raise ConnectionError("only this computer is served")
        super().setup()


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
    Quiet(("127.0.0.1", int(control)), internet.ControlHandler).serve_forever()


if __name__ == "__main__":
    main(*sys.argv[1:])
