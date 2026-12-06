import http.client
import json
import signal
import ssl
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

gateway, cert, key = sys.argv[1:]

references = {
    f"volt://a0000000-0000-4000-8000-00000000000{index}/1": value
    for index, value in enumerate(("127.0.0.1", "9443", "volt.qualification.test", "9445"), 1)
}


class FixtureHandler(BaseHTTPRequestHandler):
    def do_request(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        upstream_port = {9443: 13000, 9444: 18180}.get(self.server.server_port)
        if upstream_port is None:
            if self.command != "POST" or self.path != "/api/v1/internal/kernel/resolve":
                return self.reply(404, [], b"")
            keys = json.loads(body)["references"]
            if any(ref not in references for ref in keys):
                return self.reply(404, [], b"")
            result = {
                "schema": "volt.resolve.v1",
                "resolution_revision": "qualification",
                "values": {
                    ref: {"value": references[ref], "revision": 1, "visibility": "plain"}
                    for ref in keys
                },
            }
            return self.reply(200, [("Content-Type", "application/json")], json.dumps(result).encode())
        headers = {
            name: value for name, value in self.headers.items()
            if name.lower() not in {"connection", "transfer-encoding", "expect"}
        }
        headers["X-Forwarded-Proto"] = "https"
        upstream = http.client.HTTPConnection("127.0.0.1", upstream_port, timeout=25)
        try:
            upstream.request(self.command, self.path, body or None, headers)
            response = upstream.getresponse()
            self.reply(response.status, response.getheaders(), response.read())
        except (OSError, http.client.HTTPException):
            self.reply(502, [], b"")
        finally:
            upstream.close()

    do_GET = do_POST = do_HEAD = do_PATCH = do_DELETE = do_request

    def reply(self, status, headers, body):
        print(f"{self.command} {self.path.split('?', 1)[0]} {status}", flush=True)
        self.send_response(status)
        for name, value in headers:
            if name.lower() not in {"content-length", "connection", "transfer-encoding", "server", "date"}:
                self.send_header(name, value)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def log_message(self, *_):
        pass


context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain(cert, key)
for address in (("127.0.0.1", 9443), ("127.0.0.1", 9444), (gateway, 9445)):
    server = ThreadingHTTPServer(address, FixtureHandler)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
signal.pause()
