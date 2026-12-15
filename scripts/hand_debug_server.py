#!/usr/bin/env python3
"""Hand debug web service.

Serves the standalone hand debug page (frontend/dist-debug) and saves the
captured photos to the iCloud Jarvis folder.

Run: python3 scripts/hand_debug_server.py  (listens on all interfaces, port 8777)
"""

from __future__ import annotations

import http.server
import os
import re
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
DIST = HERE.parent / "frontend" / "dist-debug"
OUT_DIR = Path(
    os.environ.get(
        "HAND_DEBUG_OUT",
        "/Users/jurgendictus/Library/Mobile Documents/com~apple~CloudDocs/Jarvis",
    )
)
HOST = os.environ.get("HAND_DEBUG_HOST", "0.0.0.0")
PORT = int(os.environ.get("HAND_DEBUG_PORT", "8777"))
SAFE_NAME = re.compile(r"^[A-Za-z0-9._-]+\.jpg$")


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIST), **kwargs)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/photo":
            name = parse_qs(url.query).get("name", [""])[0]
            path = OUT_DIR / name
            if not SAFE_NAME.match(name) or not path.is_file():
                self.send_error(404)
                return
            data = path.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "image/jpeg")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        super().do_GET()

    def do_POST(self):
        url = urlparse(self.path)
        if url.path != "/api/capture":
            self.send_error(404)
            return
        name = parse_qs(url.query).get("name", [""])[0]
        if not SAFE_NAME.match(name):
            self.send_error(400, "invalid name")
            return
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 20_000_000:
            self.send_error(400, "bad size")
            return
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        (OUT_DIR / name).write_bytes(self.rfile.read(length))
        body = f"saved {name}".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


def main() -> None:
    if not DIST.exists():
        sys.exit(f"{DIST} ontbreekt: bouw eerst met `npm run build:debug` in frontend/")
    with http.server.ThreadingHTTPServer((HOST, PORT), Handler) as srv:
        print(f"Hand debug op http://{HOST}:{PORT}  ->  {OUT_DIR}")
        srv.serve_forever()


if __name__ == "__main__":
    main()
