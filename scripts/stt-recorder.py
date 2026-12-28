#!/usr/bin/env python3
"""Lokale web UI om stemopnames te maken voor de STT-benchmark.

Start:  python3 scripts/stt-recorder.py          (poort 8777, alleen 127.0.0.1)
Open:   via Tailscale serve (zie docs) met ?k=<token>

Opnames komen per microfoon en per taal in een eigen set:
  ~/.myjarvis/stt-bench/recordings/<microfoon>/<nl|en>/<naam>.wav (16 kHz mono)
  ~/.myjarvis/stt-bench/recordings/<microfoon>/<nl|en>/<naam>.txt (het woord)
Dat is het formaat dat stt-benchmark.py leest.
De token staat in ~/.myjarvis/stt-bench/token (chmod 600).
"""

import argparse
import hmac
import json
import os
import re
import secrets
import sys
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

HERE = Path(__file__).resolve().parent
HTML = HERE / "stt-recorder.html"
BASE = Path.home() / ".myjarvis/stt-bench"
OUT = BASE / "recordings"
TOKEN_FILE = BASE / "token"
COOKIE = "stt_session"
NAME = re.compile(r"^[a-z0-9][a-z0-9_-]{0,80}$")
SET = re.compile(r"^[a-z0-9_]{1,60}/(nl|en)$")
MAX_BYTES = 10 * 1024 * 1024
TOKEN = ""

DENIED_PAGE = (
    '<!doctype html><html lang="nl"><head><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width, initial-scale=1">'
    "<title>Geen toegang</title>"
    "<style>"
    ":root{color-scheme:dark}"
    "*{box-sizing:border-box}"
    "body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;"
    "font-family:-apple-system,system-ui,sans-serif;color:#e6edf3;"
    "background:radial-gradient(900px 500px at 50% -10%,#2a1a20 0%,"
    "transparent 60%),#0b0f14}"
    ".card{width:min(420px,90vw);background:#131a22;border:1px solid #3b2228;"
    "border-radius:20px;"
    "padding:36px 28px;text-align:center;box-shadow:0 20px 50px -20px rgba(0,0,0,.6)}"
    ".icon{width:64px;height:64px;margin:0 auto 18px;border-radius:50%;"
    "display:flex;align-items:center;"
    "justify-content:center;background:#2a1417;border:1px solid #6b2328;"
    "color:#f85149;font-size:28px}"
    "h1{font-size:20px;margin:0 0 8px}"
    "p{margin:0;color:#8b96a5;font-size:14px;line-height:1.5}"
    "code{color:#e6edf3;background:#0d131a;border:1px solid #243041;"
    "border-radius:6px;padding:1px 6px}"
    '</style></head><body><div class="card">'
    '<div class="icon">&#128274;</div>'
    "<h1>Geen toegang</h1>"
    "<p>De link is ongeldig of de token ontbreekt.<br>"
    "Open de link met <code>?k=</code> uit "
    "<code>~/.myjarvis/stt-bench/token</code>.</p>"
    "</div></body></html>"
).encode("utf-8")


def load_token() -> str:
    BASE.mkdir(parents=True, exist_ok=True)
    if TOKEN_FILE.exists():
        return TOKEN_FILE.read_text(encoding="utf-8").strip()
    token = secrets.token_urlsafe(24)
    fd = os.open(TOKEN_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(token + "\n")
    return token


def token_ok(given: str) -> bool:
    return bool(TOKEN) and bool(given) and hmac.compare_digest(given, TOKEN)


class Handler(BaseHTTPRequestHandler):
    server_version = "stt-recorder"

    def log_message(self, fmt, *args):
        pass

    def _session_ok(self) -> bool:
        raw = self.headers.get("Cookie", "")
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:
            return False
        morsel = jar.get(COOKIE)
        return bool(morsel) and token_ok(morsel.value)

    def _send(self, code, body, ctype, extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for key, value in extra or []:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code, obj):
        self._send(
            code,
            json.dumps(obj, ensure_ascii=False).encode("utf-8"),
            "application/json; charset=utf-8",
        )

    def _denied(self, code=403):
        self._send(code, DENIED_PAGE, "text/html; charset=utf-8")

    def _name(self, qs):
        name = qs.get("name", [""])[0]
        if not NAME.match(name):
            raise ValueError("ongeldige naam")
        return name

    def _set_dir(self, qs) -> Path:
        value = qs.get("set", [""])[0]
        if not SET.match(value):
            raise ValueError("ongeldige set")
        return OUT / value

    def do_GET(self):
        url = urlparse(self.path)
        qs = parse_qs(url.query)
        if url.path == "/":
            given = qs.get("k", [""])[0]
            if token_ok(given):
                # Token uit de URL naar een cookie; daarna verdwijnt hij uit de URL.
                cookie = (
                    f"{COOKIE}={given}; Path=/; HttpOnly; SameSite=Strict; "
                    "Max-Age=2592000"
                )
                self._send(
                    302, b"", "text/plain", [("Location", "/"), ("Set-Cookie", cookie)]
                )
            elif self._session_ok():
                self._send(200, HTML.read_bytes(), "text/html; charset=utf-8")
            else:
                self._denied()
            return
        if not self._session_ok():
            return self._denied(401)
        if url.path == "/api/list":
            try:
                folder = self._set_dir(qs)
            except ValueError as exc:
                return self._json(400, {"error": str(exc)})
            folder.mkdir(parents=True, exist_ok=True)
            done = {}
            for wav in sorted(folder.glob("*.wav")):
                txt = wav.with_suffix(".txt")
                if txt.exists():
                    done[wav.stem] = txt.read_text(encoding="utf-8").strip()
            self._json(200, {"dir": str(folder), "done": done})
        elif url.path == "/api/audio":
            try:
                path = self._set_dir(qs) / f"{self._name(qs)}.wav"
            except ValueError as exc:
                return self._json(400, {"error": str(exc)})
            if not path.exists():
                return self._json(404, {"error": "geen opname"})
            self._send(200, path.read_bytes(), "audio/wav")
        else:
            self._json(404, {"error": "niet gevonden"})

    def do_POST(self):
        url = urlparse(self.path)
        if not self._session_ok():
            return self._denied(401)
        if url.path != "/api/save":
            return self._json(404, {"error": "niet gevonden"})
        # Eigen header: een andere website kan dit niet zonder CORS-preflight.
        if self.headers.get("X-Recorder") != "1":
            return self._json(403, {"error": "geweigerd"})
        qs = parse_qs(url.query)
        try:
            folder = self._set_dir(qs)
            name = self._name(qs)
        except ValueError as exc:
            return self._json(400, {"error": str(exc)})
        text = qs.get("text", [""])[0].strip()[:200]
        if not text:
            return self._json(400, {"error": "ontbrekende tekst"})
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 44 or length > MAX_BYTES:
            return self._json(400, {"error": "ongeldige grootte"})
        body = self.rfile.read(length)
        if body[:4] != b"RIFF":
            return self._json(400, {"error": "geen WAV"})
        folder.mkdir(parents=True, exist_ok=True)
        tmp = folder / f".{name}.tmp"
        tmp.write_bytes(body)
        tmp.replace(folder / f"{name}.wav")
        (folder / f"{name}.txt").write_text(text + "\n", encoding="utf-8")
        self._json(200, {"ok": True, "name": name})


def main() -> int:
    global TOKEN
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8777)
    args = parser.parse_args()
    TOKEN = load_token()
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    print(f"STT recorder: http://127.0.0.1:{args.port}  →  {OUT}", flush=True)
    print(f"Token: {TOKEN_FILE} (chmod 600)", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
