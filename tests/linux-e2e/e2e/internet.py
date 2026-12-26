"""The other side of the lab network: exam server, resolvers, and "the internet".

Runs in its own container. `python3 -m e2e.internet <certificate.pem>`
"""

import json
import socket
import socketserver
import ssl
import subprocess
import sys
import threading
import time
from datetime import timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit

from e2e import exam_api, lab

API = exam_api.ExamApi()
HELD_FOR = 20  # Seconds, see ExamApi.holds.


class ApiHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 60

    def _reply(self, status, payload, extra=()):
        body = b"" if status == 204 else json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if self.headers.get("Origin") in exam_api.ALLOWED_ORIGINS:
            self.send_header("Access-Control-Allow-Origin", self.headers["Origin"])
            self.send_header("Access-Control-Expose-Headers", "Retry-After, Date, ETag")
            self.send_header("Vary", "Origin")
        for name, value in extra:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        known = self.headers.get("Origin") in exam_api.ALLOWED_ORIGINS
        self._reply(
            200 if known else 400,
            {},
            [
                ("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS"),
                ("Access-Control-Allow-Headers", exam_api.ALLOWED_HEADERS),
            ]
            if known
            else (),
        )

    def _dispatch(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length)
        url = urlsplit(self.path)
        held = API.holds.get(url.path.rsplit("/", 1)[-1]) if self.command == "POST" else None
        if held:
            API.held.append(url.path)
        if held == "request":
            time.sleep(HELD_FOR)
            self.close_connection = True
            return
        try:
            body = json.loads(raw) if raw else None
            status, payload = API.handle(self.command, url.path, url.query, self.headers, body)
        except exam_api.Refused as refusal:
            status, payload = refusal.status, {"detail": refusal.detail}
        if held == "answer":
            time.sleep(HELD_FOR)
        self._reply(status, payload)

    do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _dispatch

    def log_message(self, *_):
        pass


class ControlHandler(BaseHTTPRequestHandler):
    """What the test asks of the lab itself, never the app."""

    def do_GET(self):
        body = json.dumps(API.snapshot()).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        order = json.loads(self.rfile.read(length) or b"{}")
        if order.get("reset"):
            API.reset()
        if "waived_checks" in order:
            API.waived_checks = order["waived_checks"]
        if "refuses_drafts" in order:
            API.refuses_drafts = order["refuses_drafts"]
        if "holds" in order:
            API.holds = order["holds"]
        if "started_hours_ago" in order:
            API.started = exam_api.now() - timedelta(hours=order["started_hours_ago"])
        if "latest_version" in order:
            API.latest_version = order["latest_version"]
        self.do_GET()

    def log_message(self, *_):
        pass


class LoginPageHandler(BaseHTTPRequestHandler):
    """A Wi-Fi that wants a login first: plain requests end on its own page."""

    def do_GET(self):
        self.send_response(302)
        self.send_header("Location", "http://login.wifi.test/")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *_):
        pass


class Echo(socketserver.StreamRequestHandler):
    """A long-lived connection, to see what the firewall does to open ones."""

    def handle(self):
        for line in self.rfile:
            self.wfile.write(line)


class EchoServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


class HttpServerV6(ThreadingHTTPServer):
    address_family = socket.AF_INET6


class EchoServerV6(EchoServer):
    address_family = socket.AF_INET6


def serve(server):
    threading.Thread(target=server.serve_forever, daemon=True).start()


def start_resolver(*addresses):
    listen = [f"--listen-address={address}" for address in addresses]
    return subprocess.Popen(
        ["dnsmasq", "--keep-in-foreground", "--bind-interfaces", "--no-resolv", "--no-hosts"]
        + ["--user=root", "--pid-file=", "--except-interface=lo", *listen]
        + [
            f"--host-record={lab.API_HOST},{lab.API_V4},{lab.API_V6}",
            f"--host-record={lab.OTHER_HOST},{lab.OTHER_V4},{lab.OTHER_V6}",
            f"--host-record={lab.LOGIN_PAGE_HOST},{lab.OTHER_V4}",
            f"--host-record={lab.PROBE_HOST},{lab.OTHER_V4},{lab.OTHER_V6}",
        ]
    )


def main(certificate):
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(certificate)
    tls.set_alpn_protocols(["http/1.1"])
    for server_type, address in ((ThreadingHTTPServer, lab.API_V4), (HttpServerV6, lab.API_V6)):
        api = server_type((address, 443), ApiHandler)
        api.socket = tls.wrap_socket(api.socket, server_side=True, do_handshake_on_connect=False)
        serve(api)
    for address in (lab.API_V4, lab.OTHER_V4, lab.RELAY_V4, lab.DNS_V4, lab.NEW_DNS_V4):
        serve(EchoServer((address, lab.TCP_ECHO_PORT), Echo))
    serve(EchoServer((lab.OTHER_V4, 443), Echo))
    serve(ThreadingHTTPServer((lab.OTHER_V4, 80), LoginPageHandler))
    serve(EchoServerV6((lab.OTHER_V6, 443), Echo))
    for address in (lab.API_V6, lab.OTHER_V6):
        serve(EchoServerV6((address, lab.TCP_ECHO_PORT), Echo))
    serve(ThreadingHTTPServer((lab.API_V4, lab.CONTROL_PORT), ControlHandler))
    resolvers = [start_resolver(lab.DNS_V4, lab.DNS_V6), start_resolver(lab.NEW_DNS_V4)]
    print("lab internet ready", flush=True)
    for resolver in resolvers:
        resolver.wait()


if __name__ == "__main__":
    main(sys.argv[1])
