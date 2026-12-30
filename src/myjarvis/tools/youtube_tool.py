"""YouTube tools — search, video info and subtitles via yt-dlp.

Adapted from Agent-Reach (MIT, Copyright (c) 2025 Agent Eyes),
``agent_reach/channels/youtube.py``. Only the yt-dlp reader, search and
subtitle parts are taken over. Speech-to-text already exists in myJarvis as
``audio_transcribe``, so the Whisper API path is not included.
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from typing import Any
from urllib.parse import urlsplit

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
_VTT_TIME_RE = re.compile(
    r"^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->[ \t]+"
    r"(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}(?:[ \t]|$)"
)
_TAG_RE = re.compile(r"<[^>]+>")

_DEFAULT_LANGS = "nl,en,en-orig"
_MAX_DESCRIPTION_CHARS = 6000
_MAX_TRANSCRIPT_CHARS = 20000
_INFO_TIMEOUT = 60.0
_SUBTITLE_TIMEOUT = 90.0


class _YouTubeError(Exception):
    """A YouTube lookup failed with a message that can be shown to the user."""


def _host_matches(url: str, *domains: str) -> bool:
    """Return True when *url* is http(s) on one of *domains* or a subdomain."""
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower().rstrip(".")
        _ = parsed.port
    except (TypeError, ValueError):
        return False
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    if not host or parsed.username is not None or parsed.password is not None:
        return False
    for domain in domains:
        allowed = domain.lower().rstrip(".")
        if host == allowed or host.endswith("." + allowed):
            return True
    return False


def _video_url(target: str) -> str:
    """Turn a video id or YouTube link into a watch URL."""
    value = str(target or "").strip()
    if _VIDEO_ID_RE.match(value):
        return f"https://www.youtube.com/watch?v={value}"
    candidate = value if "://" in value else f"https://{value}"
    if _host_matches(candidate, "youtube.com", "youtu.be"):
        return candidate
    raise _YouTubeError(
        "Geef een YouTube-link of een video-id van 11 tekens op."
    )


def _ytdlp_tls_args() -> list[str]:
    """Let yt-dlp honour SSL_CERT_FILE behind TLS-inspecting proxies."""
    if os.environ.get("SSL_CERT_FILE") or os.environ.get("SSL_CERT_DIR"):
        return ["--compat-options", "no-certifi"]
    return []


def _ytdlp_argv(*args: str) -> list[str]:
    runtime: list[str] = []
    if shutil.which("deno") is None and shutil.which("node"):
        runtime = ["--js-runtimes", "node"]
    return [
        sys.executable,
        "-m",
        "yt_dlp",
        "--no-warnings",
        *_ytdlp_tls_args(),
        *runtime,
        *args,
    ]


def _run_ytdlp(args: list[str], timeout: float, cwd: str | None = None) -> str:
    """Run yt-dlp and map its common errors to a short Dutch message."""
    try:
        proc = subprocess.run(
            _ytdlp_argv(*args),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            cwd=cwd,
        )
    except FileNotFoundError:
        raise _YouTubeError("yt-dlp is niet geïnstalleerd in de myJarvis-omgeving.") from None
    except subprocess.TimeoutExpired:
        raise _YouTubeError(f"yt-dlp duurde langer dan {timeout:.0f} seconden.") from None
    if proc.returncode != 0:
        stderr = proc.stderr or ""
        err = stderr.lower()
        if any(
            marker in err
            for marker in (
                "video unavailable",
                "private video",
                "has been removed",
                "does not exist",
            )
        ):
            raise _YouTubeError("Video niet gevonden of niet openbaar.")
        if "sign in to confirm" in err or "not a bot" in err:
            raise _YouTubeError(
                "YouTube vraagt om een verificatie. Probeer het later opnieuw "
                "of open de video in de browser."
            )
        if "429" in err or "too many requests" in err:
            raise _YouTubeError("YouTube geeft te veel verzoeken; probeer het later opnieuw.")
        lines = [line.strip() for line in stderr.strip().splitlines() if line.strip()]
        detail = lines[-1][:300] if lines else "onbekende fout"
        raise _YouTubeError(f"yt-dlp-fout: {detail}")
    return proc.stdout


def _is_machine_translated(formats: list) -> bool:
    return any("tlang=" in str(f.get("url", "")) for f in formats or [])


def _compile_lang_patterns(wanted: list[str]) -> list[tuple[bool, re.Pattern[str] | None]]:
    """Validate and compile yt-dlp style language entries."""
    compiled: list[tuple[bool, re.Pattern[str] | None]] = []
    for entry in wanted:
        exclude = entry.startswith("-")
        pattern = entry.removeprefix("-")
        if pattern == "all":
            compiled.append((exclude, None))
            continue
        try:
            compiled.append((exclude, re.compile(pattern, re.I)))
        except re.error:
            raise _YouTubeError(f"Ongeldige taalpatroon: {entry}") from None
    return compiled


def _match_langs(
    patterns: list[tuple[bool, re.Pattern[str] | None]],
    available: list[str],
    *,
    match_orig: bool = False,
) -> list[str]:
    """Pick language codes in pattern order, like yt-dlp ``--sub-langs``."""
    picked: list[str] = []
    for exclude, regex in patterns:
        if regex is None:
            codes = list(available)
        elif match_orig:
            exact = [c for c in available if regex.fullmatch(c)]
            orig = [
                c
                for c in available
                if c not in exact
                and c.lower().endswith("-orig")
                and regex.fullmatch(c[:-5])
            ]
            codes = exact + orig
        else:
            codes = [c for c in available if regex.fullmatch(c)]
        if exclude:
            picked = [c for c in picked if c not in codes]
        else:
            picked += [c for c in codes if c not in picked]
    return picked


def _pick_subtitle_track(
    info: dict,
    wanted: list[str],
    *,
    compiled: list[tuple[bool, re.Pattern[str] | None]] | None = None,
) -> tuple[str, bool] | None:
    """Return (language code, is_automatic) for the track to download."""
    patterns = _compile_lang_patterns(wanted) if compiled is None else compiled
    manual = {
        k: v
        for k, v in (info.get("subtitles") or {}).items()
        if k != "live_chat" and v
    }
    auto = {k: v for k, v in (info.get("automatic_captions") or {}).items() if v}
    spoken = [c for c in auto if not _is_machine_translated(auto[c])]

    for code in _match_langs(patterns, list(manual)):
        return code, False
    for code in _match_langs(patterns, spoken, match_orig=True):
        return code, True
    if ",".join(wanted) == _DEFAULT_LANGS:
        for code in sorted(spoken, key=lambda c: not c.endswith("-orig")):
            human = code.removesuffix("-orig")
            return (human, False) if human in manual else (code, True)
    for code in _match_langs(patterns, list(auto)):
        return code, True
    return None


def _iso_date(yyyymmdd: Any) -> str:
    value = str(yyyymmdd or "")
    if len(value) == 8 and value.isdigit():
        return f"{value[:4]}-{value[4:6]}-{value[6:8]}"
    return ""


def vtt_to_text(vtt: str) -> str:
    """Plain text from WebVTT: drop headers, timings and tags; collapse repeats."""
    out: list[str] = []
    in_cue = False
    block_start = True
    metadata = False
    for line in vtt.splitlines():
        stripped = line.strip()
        if not stripped:
            in_cue, block_start, metadata = False, True, False
            continue
        if block_start:
            block_start = False
            metadata = stripped in {"NOTE", "STYLE", "REGION"} or stripped.startswith(
                ("NOTE ", "NOTE\t")
            )
        if metadata:
            continue
        if _VTT_TIME_RE.match(stripped):
            in_cue = True
            continue
        if not in_cue:
            continue
        text = html.unescape(_TAG_RE.sub("", stripped)).strip()
        if text and (not out or out[-1] != text):
            out.append(text)
    return "\n".join(out)


def _clamp_int(value: Any, default: int, low: int, high: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = default
    return max(low, min(number, high))


def _format_duration(seconds: Any) -> str:
    try:
        total = int(float(seconds))
    except (TypeError, ValueError):
        return ""
    if total <= 0:
        return ""
    hours, rest = divmod(total, 3600)
    minutes, secs = divmod(rest, 60)
    if hours:
        return f"{hours}:{minutes:02d}:{secs:02d}"
    return f"{minutes}:{secs:02d}"


def _format_count(value: Any) -> str:
    try:
        return f"{int(value):,}".replace(",", ".")
    except (TypeError, ValueError):
        return ""


def _truncate(text: str, limit: int, label: str) -> str:
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + f"\n\n[{label} afgekapt na {limit} tekens]"


def _format_video(info: dict) -> str:
    vid = info.get("id") or ""
    url = info.get("webpage_url") or info.get("url") or ""
    if url and not str(url).startswith(("http://", "https://")) and vid:
        url = f"https://www.youtube.com/watch?v={vid}"
    title = info.get("title") or "YouTube-video"
    lines = [f"# {title}"]
    channel = info.get("uploader") or info.get("channel")
    if channel:
        lines.append(f"Kanaal: {channel}")
    published = _iso_date(info.get("upload_date"))
    if published:
        lines.append(f"Datum: {published}")
    duration = _format_duration(info.get("duration"))
    if duration:
        lines.append(f"Duur: {duration}")
    views = _format_count(info.get("view_count"))
    if views:
        lines.append(f"Weergaven: {views}")
    if url:
        lines.append(f"URL: {url}")
    description = str(info.get("description") or "").strip()
    if description:
        lines.append("")
        lines.append("## Beschrijving")
        lines.append(_truncate(description, _MAX_DESCRIPTION_CHARS, "Beschrijving"))
    return "\n".join(lines)


def _download_subtitle(
    url: str,
    info: dict,
    wanted: list[str],
    timeout: float,
) -> tuple[str, str, bool]:
    """Download the best matching VTT subtitle and return (code, text, auto)."""
    compiled = _compile_lang_patterns(wanted)
    choice = _pick_subtitle_track(info, wanted, compiled=compiled)
    if choice is None:
        raise _YouTubeError(
            f"geen ondertitels gevonden in {', '.join(wanted)}"
        )
    code, automatic = choice
    tmp = tempfile.mkdtemp(prefix="myjarvis-subs-")
    try:
        info_path = os.path.join(tmp, "info.json")
        with open(info_path, "w", encoding="utf-8") as fh:
            json.dump(info, fh)
        _run_ytdlp(
            [
                "--load-info-json",
                info_path,
                "--skip-download",
                "--no-simulate",
                "--write-auto-subs" if automatic else "--write-subs",
                "--sub-langs",
                re.escape(code),
                "--sub-format",
                "vtt",
                "-o",
                "%(id)s.%(ext)s",
            ],
            timeout,
            cwd=tmp,
        )
        files = sorted(f for f in os.listdir(tmp) if f.endswith(".vtt"))
        if not files:
            raise _YouTubeError(
                f"geen ondertitelbestand ontvangen voor {code}"
            )
        with open(os.path.join(tmp, files[0]), encoding="utf-8", errors="replace") as fh:
            text = vtt_to_text(fh.read())
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    if not text.strip():
        raise _YouTubeError("het ondertitelbestand is leeg")
    return code, text, automatic


@ToolRegistry.register("youtube_search")
class YouTubeSearchTool(BaseTool):
    """Search YouTube videos via yt-dlp."""

    tool_id = "youtube_search"
    is_local = False

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="youtube_search",
            description=(
                "Zoek video's op YouTube en geef titel, kanaal, duur en link "
                "terug. Gebruik daarna youtube_read om de inhoud of het "
                "transcript van een video te lezen."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Zoekopdracht voor YouTube.",
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Aantal resultaten (1-20, standaard 5).",
                        "default": 5,
                    },
                },
                "required": ["query"],
            },
            category="search",
            timeout_seconds=90.0,
            required_capabilities=["network:fetch"],
        )

    def execute(self, **params: Any) -> ToolResult:
        query = str(params.get("query") or "").strip()
        if not query:
            return ToolResult(
                tool_name="youtube_search",
                content="Geef een zoekopdracht op.",
                success=False,
            )
        limit = _clamp_int(params.get("limit"), 5, 1, 20)
        try:
            out = _run_ytdlp(
                ["--flat-playlist", "--dump-json", f"ytsearch{limit}:{query}"],
                _INFO_TIMEOUT,
            )
        except _YouTubeError as exc:
            return ToolResult(
                tool_name="youtube_search",
                content=str(exc),
                success=False,
            )

        rows: list[str] = []
        for line in out.splitlines():
            if not line.strip():
                continue
            try:
                info = json.loads(line)
            except json.JSONDecodeError:
                continue
            vid = info.get("id") or ""
            url = info.get("url") or ""
            if url and not str(url).startswith(("http://", "https://")) and vid:
                url = f"https://www.youtube.com/watch?v={vid}"
            if not url and vid:
                url = f"https://www.youtube.com/watch?v={vid}"
            title = info.get("title") or "Zonder titel"
            channel = info.get("channel") or info.get("uploader") or ""
            duration = _format_duration(info.get("duration"))
            meta = " | ".join(part for part in (channel, duration) if part)
            rows.append(f"{len(rows) + 1}. {title}\n   {url}\n   {meta}".rstrip())

        if not rows:
            return ToolResult(
                tool_name="youtube_search",
                content=f"Geen video's gevonden voor '{query}'.",
                success=True,
                metadata={"count": 0, "query": query},
            )
        return ToolResult(
            tool_name="youtube_search",
            content=(
                f"YouTube-zoekresultaten voor '{query}' ({len(rows)}):\n\n"
                + "\n\n".join(rows)
            ),
            success=True,
            metadata={"count": len(rows), "query": query},
        )


@ToolRegistry.register("youtube_read")
class YouTubeReadTool(BaseTool):
    """Read YouTube video info and subtitles via yt-dlp."""

    tool_id = "youtube_read"
    is_local = False

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="youtube_read",
            description=(
                "Lees een YouTube-video: titel, kanaal, datum, duur, "
                "weergaven en beschrijving, en standaard ook het transcript "
                "uit de ondertitels (handmatig of automatisch). Gebruik dit "
                "om vragen over de inhoud van een video te beantwoorden. "
                "Werkt met een YouTube-link of een video-id van 11 tekens."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": "YouTube-link of video-id.",
                    },
                    "lang": {
                        "type": "string",
                        "description": (
                            "Voorkeurstalen voor ondertitels, komma-gescheiden; "
                            "standaard 'nl,en,en-orig' met terugval op de "
                            "gesproken taal."
                        ),
                        "default": _DEFAULT_LANGS,
                    },
                    "include_transcript": {
                        "type": "boolean",
                        "description": (
                            "Neem het transcript op (standaard true). Zet op "
                            "false als alleen de video-info nodig is."
                        ),
                        "default": True,
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": (
                            "Maximale lengte van het transcript "
                            "(1000-100000, standaard 20000)."
                        ),
                        "default": _MAX_TRANSCRIPT_CHARS,
                    },
                },
                "required": ["target"],
            },
            category="search",
            timeout_seconds=165.0,
            required_capabilities=["network:fetch"],
        )

    def execute(self, **params: Any) -> ToolResult:
        target = str(params.get("target") or params.get("url") or "").strip()
        if not target:
            return ToolResult(
                tool_name="youtube_read",
                content="Geef een YouTube-link of video-id op.",
                success=False,
            )
        try:
            url = _video_url(target)
        except _YouTubeError as exc:
            return ToolResult(
                tool_name="youtube_read",
                content=str(exc),
                success=False,
            )

        include_transcript = params.get("include_transcript", True)
        if isinstance(include_transcript, str):
            include_transcript = include_transcript.strip().lower() not in (
                "false",
                "0",
                "nee",
                "no",
            )
        lang = str(params.get("lang") or _DEFAULT_LANGS).strip() or _DEFAULT_LANGS
        wanted = [part.strip() for part in lang.split(",") if part.strip()]
        max_chars = _clamp_int(
            params.get("max_chars"), _MAX_TRANSCRIPT_CHARS, 1000, 100000
        )

        try:
            raw_info = _run_ytdlp(["-J", "--no-playlist", url], _INFO_TIMEOUT)
            info = json.loads(raw_info)
        except _YouTubeError as exc:
            return ToolResult(
                tool_name="youtube_read",
                content=str(exc),
                success=False,
            )
        except (json.JSONDecodeError, ValueError):
            return ToolResult(
                tool_name="youtube_read",
                content="Kon de video-info van YouTube niet lezen.",
                success=False,
            )

        content = _format_video(info)
        metadata: dict[str, Any] = {"url": info.get("webpage_url") or url}
        if include_transcript:
            try:
                code, transcript, automatic = _download_subtitle(
                    url, info, wanted, _SUBTITLE_TIMEOUT
                )
            except _YouTubeError as exc:
                content += f"\n\n[Transcript niet opgehaald: {exc}]"
                metadata["transcript"] = "unavailable"
            else:
                transcript = _truncate(transcript, max_chars, "Transcript")
                label = f"{code}, automatisch" if automatic else code
                content += f"\n\n## Transcript ({label})\n{transcript}"
                metadata["transcript"] = "ok"
                metadata["transcript_lang"] = code
                metadata["transcript_automatic"] = automatic
        return ToolResult(
            tool_name="youtube_read",
            content=content,
            success=True,
            metadata=metadata,
        )


__all__ = [
    "YouTubeReadTool",
    "YouTubeSearchTool",
    "vtt_to_text",
]
