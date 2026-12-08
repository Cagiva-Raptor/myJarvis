"""WhatsApp Web session: QR pairing through the bundled Baileys bridge.

This is the "open WhatsApp Web and scan the QR code" flow: a Node.js
subprocess speaks the multi-device WhatsApp Web protocol, prints a QR code
string that the UI renders, and appends every message it sees to a JSONL
file.  :class:`myjarvis.connectors.whatsapp.WhatsAppConnector` reads that
file to index chats into the knowledge store.

State lives in ``<config dir>/whatsapp_web``:

``auth/``
    Baileys multi-file auth state (the linked-device credentials).
``messages.jsonl``
    One JSON object per message, appended by the bridge.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import os
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from myjarvis.core.paths import get_config_dir

logger = logging.getLogger(__name__)

# Bundled bridge source (editable install), or its wheel location.
_BRIDGE_SRC = Path(__file__).resolve().parent / "channels" / "whatsapp_baileys_bridge"
if not _BRIDGE_SRC.exists():
    _BRIDGE_SRC = (
        Path(__file__).resolve().parents[1]
        / "_node_modules"
        / "whatsapp_baileys_bridge"
    )

# Locations checked beyond $PATH: a server started by the desktop app inherits a
# minimal PATH on macOS, while Node usually lives in one of Homebrew's bins.
_BINARY_DIRS = (
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "~/.volta/bin",
    "~/.asdf/shims",
    "~/.local/bin",
    "~/.bun/bin",
)


def _binary_dirs() -> List[str]:
    dirs = [os.path.expanduser(d) for d in _BINARY_DIRS]
    nvm_root = Path(os.path.expanduser("~/.nvm/versions/node"))
    if nvm_root.is_dir():
        for entry in sorted(nvm_root.iterdir(), reverse=True):
            dirs.append(str(entry / "bin"))
    return dirs


def _find_binary(name: str) -> str:
    """Resolve an executable even when the process PATH is minimal."""
    found = shutil.which(name)
    if found:
        return found
    for directory in _binary_dirs():
        candidate = Path(directory) / name
        if candidate.is_file() and os.access(candidate, os.X_OK):
            return str(candidate)
    return ""


def _subprocess_env(node_path: str) -> Dict[str, str]:
    """PATH for node/npm children: node's own dir first, then the defaults."""
    env = dict(os.environ)
    parts = [str(Path(node_path).parent), *(_binary_dirs()), env.get("PATH", "")]
    env["PATH"] = os.pathsep.join(p for p in parts if p)
    return env


STATE_DISCONNECTED = "disconnected"
STATE_STARTING = "starting"
STATE_AWAITING_SCAN = "awaiting_scan"
STATE_CONNECTED = "connected"
STATE_ERROR = "error"


class WhatsAppWebSession:
    """Run the Baileys bridge and track its QR / connection state."""

    def __init__(self, runtime_dir: Optional[str] = None) -> None:
        base = Path(runtime_dir) if runtime_dir else get_config_dir() / "whatsapp_web"
        self._runtime_dir = base
        self._auth_dir = base / "auth"
        self._messages_file = base / "messages.jsonl"
        # Reentrant: start()/state() nest lock acquisitions.
        self._lock = threading.RLock()
        self._process: Optional[subprocess.Popen] = None
        self._reader: Optional[threading.Thread] = None
        self._stop_requested = False
        self._status = STATE_DISCONNECTED
        self._qr = ""
        self._me = ""
        self._error = ""

    # -- public state ---------------------------------------------------------

    @property
    def messages_file(self) -> Path:
        """JSONL file the bridge appends incoming and historical messages to."""
        return self._messages_file

    def is_paired(self) -> bool:
        """True when linked-device credentials exist on disk."""
        return (self._auth_dir / "creds.json").exists()

    def state(self) -> Dict[str, Any]:
        """Return a snapshot of the session status."""
        with self._lock:
            return self._snapshot()

    def _snapshot(self) -> Dict[str, Any]:
        """Build a status snapshot; the caller must hold ``self._lock``."""
        return {
            "status": self._status,
            "qr": self._qr,
            "phone": self._phone_from_me(self._me),
            "error": self._error,
        }

    # -- lifecycle ------------------------------------------------------------

    def start(self) -> Dict[str, Any]:
        """Start the bridge in the background (returns immediately)."""
        with self._lock:
            if self._process is not None and self._process.poll() is None:
                return self._snapshot()
            if self._status == STATE_STARTING:
                return self._snapshot()
            self._status = STATE_STARTING
            self._qr = ""
            self._error = ""
            self._stop_requested = False

        thread = threading.Thread(target=self._run, daemon=True)
        thread.start()
        return self._snapshot()

    def _run(self) -> None:
        try:
            bridge_js = self._ensure_bridge()
        except Exception as exc:  # noqa: BLE001 - surfaced through state()
            logger.warning("WhatsApp Web bridge setup failed: %s", exc)
            with self._lock:
                self._status = STATE_ERROR
                self._error = str(exc)
            return

        self._auth_dir.mkdir(parents=True, exist_ok=True)

        node_path = _find_binary("node")

        try:
            proc = subprocess.Popen(
                [
                    node_path,
                    str(bridge_js),
                    "--auth-dir",
                    str(self._auth_dir),
                    "--messages-file",
                    str(self._messages_file),
                ],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                text=True,
                bufsize=1,
                env=_subprocess_env(node_path),
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("Could not start WhatsApp Web bridge: %s", exc)
            with self._lock:
                self._status = STATE_ERROR
                self._error = str(exc)
            return

        with self._lock:
            self._process = proc
            self._status = STATE_AWAITING_SCAN

        reader = threading.Thread(target=self._reader_loop, args=(proc,), daemon=True)
        reader.start()
        with self._lock:
            self._reader = reader

        logger.info("WhatsApp Web bridge started (pid=%s)", proc.pid)

    def _ensure_bridge(self) -> Path:
        """Copy the bundled bridge into the runtime dir and return bridge.js."""
        node_path = _find_binary("node")
        npm_path = _find_binary("npm")
        if not node_path or not npm_path:
            raise RuntimeError(
                "Node.js is required for WhatsApp Web linking. Install Node.js "
                "22 or newer and try again."
            )

        runtime = self._runtime_dir
        runtime.mkdir(parents=True, exist_ok=True)

        pkg_src = _BRIDGE_SRC / "package.json"
        pkg_dst = runtime / "package.json"
        if pkg_src.exists() and (
            not pkg_dst.exists() or pkg_src.stat().st_mtime > pkg_dst.stat().st_mtime
        ):
            shutil.copy2(pkg_src, pkg_dst)

        lock_src = _BRIDGE_SRC / "package-lock.json"
        if lock_src.exists():
            shutil.copy2(lock_src, runtime / "package-lock.json")

        dist_src = _BRIDGE_SRC / "dist"
        dist_dst = runtime / "dist"
        if dist_src.exists():
            if dist_dst.exists():
                shutil.rmtree(dist_dst)
            shutil.copytree(dist_src, dist_dst)

        # Reinstall when the bundled dependency set changes (a stale Baileys
        # build is rejected by WhatsApp during the handshake).
        stamp = runtime / ".bridge-deps"
        pkg_digest = hashlib.sha1(pkg_src.read_bytes()).hexdigest()[:16] if pkg_src.exists() else ""
        installed_digest = stamp.read_text().strip() if stamp.exists() else ""
        needs_install = not (runtime / "node_modules").exists() or (
            pkg_digest and pkg_digest != installed_digest
        )

        if needs_install:
            logger.info("Installing WhatsApp bridge dependencies in %s", runtime)
            result = subprocess.run(
                [npm_path, "install", "--omit=dev", "--no-audit", "--no-fund"],
                cwd=str(runtime),
                capture_output=True,
                text=True,
                env=_subprocess_env(node_path),
            )
            if result.returncode != 0:
                raise RuntimeError(
                    "npm install for the WhatsApp bridge failed: "
                    + (result.stderr or result.stdout or "").strip()[-400:]
                )
            if pkg_digest:
                stamp.write_text(pkg_digest)

        bridge_js = runtime / "dist" / "bridge.js"
        if not bridge_js.exists():
            # A source checkout or wheel without a prebuilt dist: compile the
            # bundled TypeScript here so linking does not depend on the
            # release pipeline having run `tsc`.
            src_src = _BRIDGE_SRC / "src"
            if not src_src.exists():
                raise RuntimeError(f"WhatsApp bridge entry point missing at {bridge_js}")
            shutil.copytree(src_src, runtime / "src", dirs_exist_ok=True)
            tsconfig = _BRIDGE_SRC / "tsconfig.json"
            if tsconfig.exists():
                shutil.copy2(tsconfig, runtime / "tsconfig.json")
            env = _subprocess_env(node_path)
            install = subprocess.run(
                [npm_path, "install", "--no-audit", "--no-fund"],
                cwd=str(runtime),
                capture_output=True,
                text=True,
                env=env,
            )
            build = subprocess.run(
                [npm_path, "run", "build"],
                cwd=str(runtime),
                capture_output=True,
                text=True,
                env=env,
            )
            if install.returncode != 0 or build.returncode != 0 or not bridge_js.exists():
                raise RuntimeError(
                    "Building the WhatsApp bridge failed: "
                    + (build.stderr or install.stderr or "").strip()[-400:]
                )
            if pkg_digest:
                stamp.write_text(pkg_digest)

        return bridge_js

    def _reader_loop(self, proc: subprocess.Popen) -> None:
        try:
            assert proc.stdout is not None
            for raw_line in proc.stdout:
                line = raw_line.strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                self._handle_event(event)
        except Exception:  # noqa: BLE001
            logger.debug("WhatsApp Web reader stopped", exc_info=True)
        finally:
            with self._lock:
                if not self._stop_requested and self._status != STATE_CONNECTED:
                    if self._status != STATE_ERROR:
                        self._status = STATE_DISCONNECTED
                self._process = None

    def _handle_event(self, event: Dict[str, Any]) -> None:
        kind = event.get("type", "")
        with self._lock:
            if kind == "qr":
                self._qr = event.get("data", "")
                self._error = ""
                if self._status != STATE_CONNECTED:
                    self._status = STATE_AWAITING_SCAN
            elif kind == "status":
                if event.get("status") == "connected":
                    self._status = STATE_CONNECTED
                    self._qr = ""
                    self._me = event.get("me", "") or self._me
                    self._error = ""
                else:
                    self._status = STATE_DISCONNECTED
                    self._me = ""
            elif kind == "error":
                message = str(event.get("message", "unknown error"))
                if "Logged out" in message:
                    self._status = STATE_DISCONNECTED
                    self._qr = ""
                else:
                    self._error = message

    def stop(self) -> None:
        """Terminate the bridge process (keeps the linked-device credentials)."""
        with self._lock:
            self._stop_requested = True
            proc = self._process
            self._process = None
            self._status = STATE_DISCONNECTED
            self._qr = ""
            self._me = ""

        if proc is None:
            return
        try:
            if proc.stdin is not None:
                proc.stdin.write('{"type":"disconnect"}\n')
                proc.stdin.flush()
                proc.stdin.close()
        except Exception:  # noqa: BLE001
            logger.debug("Could not send bridge disconnect", exc_info=True)
        try:
            proc.terminate()
            proc.wait(timeout=5.0)
        except Exception:  # noqa: BLE001
            logger.debug("Bridge termination error", exc_info=True)

    def logout(self) -> None:
        """Stop the bridge and unlink the device (removes stored credentials)."""
        self.stop()
        if self._auth_dir.exists():
            shutil.rmtree(self._auth_dir, ignore_errors=True)
        with self._lock:
            self._error = ""
            self._qr = ""

    # -- helpers --------------------------------------------------------------

    @staticmethod
    def _phone_from_me(me: str) -> str:
        """Turn ``<number>[:<device>]@s.whatsapp.net`` into ``+<number>``."""
        if not me or "@" not in me:
            return ""
        user = me.split("@", 1)[0].split(":", 1)[0]
        return f"+{user}" if user.isdigit() else user


def qr_svg_data_url(qr: str) -> str:
    """Render a QR string as an inline SVG data URL for the UI."""
    if not qr:
        return ""
    try:
        import qrcode
        import qrcode.image.svg

        image = qrcode.make(qr, image_factory=qrcode.image.svg.SvgPathImage, box_size=10)
        buffer = io.BytesIO()
        image.save(buffer)
        encoded = base64.b64encode(buffer.getvalue()).decode("ascii")
        return f"data:image/svg+xml;base64,{encoded}"
    except Exception:  # noqa: BLE001
        logger.debug("Could not render WhatsApp QR code", exc_info=True)
        return ""


_session: Optional[WhatsAppWebSession] = None
_session_lock = threading.Lock()


def get_session() -> WhatsAppWebSession:
    """Return the process-wide WhatsApp Web session."""
    global _session
    with _session_lock:
        if _session is None:
            _session = WhatsAppWebSession()
        return _session


__all__ = [
    "WhatsAppWebSession",
    "get_session",
    "qr_svg_data_url",
]
