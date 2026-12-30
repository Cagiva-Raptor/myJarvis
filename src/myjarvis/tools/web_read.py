"""web_read — read a public web page as clean text.

Local HTML extraction comes first. When that fails or returns too little text
(for example on a JavaScript-heavy page), the tool falls back to Jina Reader
(``https://r.jina.ai/``). Adapted from Agent-Reach (MIT, Copyright (c) 2025
Agent Eyes), ``agent_reach/channels/web.py``.
"""

from __future__ import annotations

import re
from typing import Any
from urllib.parse import urlsplit

import httpx

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.security.ssrf import check_ssrf
from myjarvis.tools._stubs import BaseTool, ToolSpec
from myjarvis.tools.web_search import WebSearchTool

_MAX_CHARS_DEFAULT = 8000
_MIN_LOCAL_CHARS = 300
_MAX_JINA_BYTES = 2_000_000
_JINA_TIMEOUT = 30.0
_USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"
_JINA_TARGET_STATUS_RE = re.compile(r"^Warning: Target URL returned error (\d{3})\b", re.M)
_PDF_NOTE = "cannot be read directly"


class _WebReadError(Exception):
    """A page could not be read; the message is safe to show to the user."""


def _clamp_int(value: Any, default: int, low: int, high: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = default
    return max(low, min(number, high))


def _validate_public_url(raw: str) -> str:
    """Return a normalised public http(s) URL, or raise _WebReadError."""
    candidate = str(raw or "").strip()
    if not candidate:
        raise _WebReadError("Geef een URL op.")
    if "://" not in candidate:
        candidate = f"https://{candidate}"
    try:
        parsed = urlsplit(candidate)
        _ = parsed.port
    except (TypeError, ValueError):
        raise _WebReadError("Ongeldige URL.") from None
    if (
        parsed.scheme.lower() not in ("http", "https")
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
    ):
        raise _WebReadError("Alleen openbare http(s)-URL's zijn toegestaan.")
    ssrf_error = check_ssrf(candidate)
    if ssrf_error:
        raise _WebReadError(f"SSRF-beveiliging blokkeerde de URL: {ssrf_error}")
    return candidate


def _local_extract(url: str, max_chars: int) -> tuple[str, str]:
    """Fetch and strip a page locally; return (text, error)."""
    try:
        text = WebSearchTool._fetch_url(url, max_chars=max_chars) or ""
    except Exception as exc:
        return "", str(exc) or type(exc).__name__
    return text, ""


def _local_is_useful(text: str) -> bool:
    stripped = text.strip()
    return len(stripped) >= _MIN_LOCAL_CHARS and _PDF_NOTE not in stripped


def _is_antibot_page(body: str) -> bool:
    """Recognise high-confidence Jina/Cloudflare challenge pages."""
    sample = body[:4096].casefold()
    jina_captcha_warning = "warning:" in sample and "requiring captcha" in sample
    challenge_structure = any(
        marker in sample
        for marker in (
            "title: just a moment...",
            "## performing security verification",
            "title: attention required! | cloudflare",
        )
    )
    cloudflare_block = "title: attention required! | cloudflare" in sample and (
        "ray id" in sample or "/cdn-cgi/challenge-platform/" in sample
    )
    return (jina_captcha_warning and challenge_structure) or cloudflare_block


def _jina_target_status(body: str) -> int | None:
    """Return the HTTP status Jina reports for the target page, if any."""
    header = body.split("Markdown Content:", 1)[0]
    match = _JINA_TARGET_STATUS_RE.search(header)
    return int(match.group(1)) if match else None


def _parse_jina(body: str) -> tuple[str, str]:
    """Return (title, markdown body) from a Jina Reader response."""
    title_match = re.search(r"^Title:\s*(.*)$", body, re.M)
    title = title_match.group(1).strip() if title_match else ""
    content = (
        body.split("Markdown Content:", 1)[1]
        if "Markdown Content:" in body
        else body
    )
    return title, content.strip()


def _truncate(text: str, limit: int) -> str:
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + "\n\n[Inhoud afgekapt]"


def _jina_read(url: str, max_chars: int, timeout: float = _JINA_TIMEOUT) -> tuple[str, str]:
    """Read a page through Jina Reader; return (title, content)."""
    try:
        with httpx.stream(
            "GET",
            f"https://r.jina.ai/{url}",
            headers={"User-Agent": _USER_AGENT, "Accept": "text/plain"},
            timeout=timeout,
            follow_redirects=False,
        ) as response:
            if response.status_code == 429:
                raise _WebReadError("Jina Reader heeft de limiet bereikt (HTTP 429).")
            if response.status_code >= 400:
                raise _WebReadError(f"Jina Reader gaf HTTP {response.status_code}.")
            chunks: list[bytes] = []
            total = 0
            for chunk in response.iter_bytes():
                total += len(chunk)
                if total > _MAX_JINA_BYTES:
                    raise _WebReadError("Het antwoord van Jina Reader is te groot.")
                chunks.append(chunk)
            raw = b"".join(chunks)
    except httpx.TimeoutException:
        raise _WebReadError(
            f"Jina Reader gaf geen antwoord binnen {timeout:.0f} seconden."
        ) from None
    except httpx.HTTPError as exc:
        raise _WebReadError(
            f"Jina Reader is niet bereikbaar ({type(exc).__name__})."
        ) from None

    text = raw.decode("utf-8", errors="replace")
    if _is_antibot_page(text):
        raise _WebReadError(
            "Jina Reader kreeg een anti-bot- of verificatiepagina; "
            "de inhoud is niet opgehaald."
        )
    target_status = _jina_target_status(text)
    if target_status in (404, 410):
        raise _WebReadError(f"De pagina gaf HTTP {target_status}.")
    title, content = _parse_jina(text)
    if not content:
        raise _WebReadError("Jina Reader gaf geen inhoud terug.")
    return title, _truncate(content, max_chars)


@ToolRegistry.register("web_read")
class WebReadTool(BaseTool):
    """Read a public web page as clean text, with Jina Reader as fallback."""

    tool_id = "web_read"
    is_local = False

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="web_read",
            description=(
                "Lees de tekst van één openbare webpagina als schone tekst of "
                "markdown. Gebruik dit voor een link die de gebruiker noemt of "
                "die uit web_search komt, bijvoorbeeld een artikel, "
                "documentatie of blog. Eerst wordt de pagina lokaal opgehaald; "
                "als dat te weinig tekst geeft (JavaScript-pagina) valt de tool "
                "terug op Jina Reader. Werkt niet op interne of privé-URL's."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "url": {
                        "type": "string",
                        "description": "Openbare http(s)-URL van de pagina.",
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": (
                            "Maximale lengte van de teruggegeven tekst "
                            "(1000-50000, standaard 8000)."
                        ),
                        "default": _MAX_CHARS_DEFAULT,
                    },
                },
                "required": ["url"],
            },
            category="search",
            timeout_seconds=75.0,
            required_capabilities=["network:fetch"],
        )

    def execute(self, **params: Any) -> ToolResult:
        raw_url = str(params.get("url") or params.get("target") or "").strip()
        if not raw_url:
            return ToolResult(
                tool_name="web_read",
                content="Geef een URL op.",
                success=False,
            )
        try:
            url = _validate_public_url(raw_url)
        except _WebReadError as exc:
            return ToolResult(
                tool_name="web_read",
                content=str(exc),
                success=False,
            )

        max_chars = _clamp_int(
            params.get("max_chars"), _MAX_CHARS_DEFAULT, 1000, 50000
        )
        local_text, local_error = _local_extract(url, max_chars)
        if _local_is_useful(local_text):
            return ToolResult(
                tool_name="web_read",
                content=local_text.strip(),
                success=True,
                metadata={
                    "url": url,
                    "extractor": "local",
                    "chars": len(local_text.strip()),
                },
            )

        try:
            title, content = _jina_read(url, max_chars)
        except Exception as exc:
            jina_error = str(exc) or type(exc).__name__
            if local_text.strip() and _PDF_NOTE not in local_text:
                return ToolResult(
                    tool_name="web_read",
                    content=local_text.strip(),
                    success=True,
                    metadata={
                        "url": url,
                        "extractor": "local",
                        "chars": len(local_text.strip()),
                        "jina_error": jina_error,
                    },
                )
            reasons = []
            if local_error:
                reasons.append(f"lokale fetch: {local_error}")
            reasons.append(f"Jina Reader: {jina_error}")
            return ToolResult(
                tool_name="web_read",
                content="Kon de pagina niet lezen (" + "; ".join(reasons) + ").",
                success=False,
                metadata={"url": url, "extractor": "none"},
            )

        content = _truncate(content, max_chars)
        if title and not content.lstrip().startswith("# "):
            content = f"# {title}\n\n{content}"
        return ToolResult(
            tool_name="web_read",
            content=content,
            success=True,
            metadata={
                "url": url,
                "extractor": "jina",
                "title": title,
                "chars": len(content),
            },
        )


__all__ = ["WebReadTool"]
