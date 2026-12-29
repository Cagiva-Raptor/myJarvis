"""Secret redaction for text that leaves myJarvis toward a model.

The pattern set is adapted from OpenUltron ``ultron_safety.py`` (Apache-2.0,
codeWithNitish01/OpenUltron). It hides API keys, tokens, private keys, card
numbers, OTP / verification codes, "password: ..." values, cookies, bearer
tokens, secret URL parameters, and the exact values of this machine's secret
environment variables and cloud-keys.env entries.
"""

from __future__ import annotations

import re
from typing import Any, List, Optional, Tuple

HIDDEN = "[hidden]"

_CREDENTIAL_PATTERNS: List[Tuple[str, re.Pattern[str]]] = [
    ("api_key", re.compile(r"sk-[a-zA-Z0-9_-]{20,}")),
    ("aws_key", re.compile(r"AKIA[0-9A-Z]{16}")),
    ("github_token", re.compile(r"ghp_[a-zA-Z0-9]{36}")),
    ("github_token", re.compile(r"gho_[a-zA-Z0-9]{36}")),
    ("slack_token", re.compile(r"xoxb-[0-9A-Za-z\-]+")),
    ("bearer_token", re.compile(r"Bearer\s+[a-zA-Z0-9_\-.]{20,}")),
]


class CredentialStripper:
    """Redacts credentials from text using compiled regex patterns."""

    def __init__(self) -> None:
        self._patterns = _CREDENTIAL_PATTERNS

    def strip(self, text: str) -> str:
        for label, pattern in self._patterns:
            text = pattern.sub(f"[REDACTED:{label}]", text)
        return text


def wrap_tool_output(tool_name: str, content: str, success: bool = True) -> str:
    status = "success" if success else "error"
    header = f'<tool_result name="{tool_name}" status="{status}">'
    return f"{header}\n{content}\n</tool_result>"


# -- Redaction of secrets before text reaches a model or a log --


_PATTERNS = [
    re.compile(
        r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?(-----END [A-Z ]*PRIVATE KEY-----|$)",
        re.S,
    ),
    re.compile(
        r"\b(?:sk|rk|pk)-[A-Za-z0-9_-]{16,}"
    ),  # OpenAI / OpenRouter / Stripe style
    re.compile(r"\bnvapi-[A-Za-z0-9_-]{20,}"),
    re.compile(r"\brm-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b"),
    re.compile(r"\bxox[abpr]-[A-Za-z0-9-]{10,}"),
    re.compile(r"\b\d{8,10}:AA[A-Za-z0-9_-]{30,}"),  # Telegram bot token
    re.compile(
        r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"
    ),  # JWT
]
_LABELLED = re.compile(
    r"(?i)\b(password|passcode|passwd|pwd|pin|cvv|cvc|secret|api[ _-]?key|"
    r"access[ _-]?token|auth[ _-]?token)"
    r"(\s*(?:is|:|=|-)\s*)([^\s&]+)"
)
_OTP = re.compile(
    r"(?i)\b(otp|one[- ]time|verification|security|login|sign[- ]?in|auth\w*|"
    r"confirmation)\b"
    r"([^.\n\d]{0,40}?)\b(\d{4,8})\b"
)
_CARD = re.compile(r"\b(?:\d[ -]?){12,18}\d\b")


def _luhn(digits: str) -> bool:
    total, alt = 0, False
    for ch in reversed(digits):
        d = int(ch)
        if alt:
            d = d * 2 - 9 if d > 4 else d * 2
        total, alt = total + d, not alt
    return total % 10 == 0


# Names that make a value secret, matched as whole parts only: "monkey",
# "author" and "keyboard" do not name a secret.
_STRONG_PARTS = frozenset(
    {
        "PASSWORD",
        "PASSWD",
        "PASSPHRASE",
        "PASSCODE",
        "SECRET",
        "SECRETS",
        "TOKEN",
        "CREDENTIAL",
        "CREDENTIALS",
        "AUTHORIZATION",
        "BEARER",
        "ICS",
        "APIKEY",
    }
)
_KEY_QUALIFIERS = frozenset(
    {
        "API",
        "SECRET",
        "PRIVATE",
        "ACCESS",
        "CLIENT",
        "SIGNING",
        "ENCRYPTION",
        "MASTER",
        "AUTH",
        "ACCOUNT",
    }
)
_NAME_SPLIT = re.compile(r"[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])")
_WIDE_WORDS = ("KEY", "TOKEN", "PASSWORD", "SECRET", "_ICS")


def _name_parts(name: str) -> list[str]:
    return [p.upper() for p in _NAME_SPLIT.split(name or "") if p]


def _name_is_secret(name: str) -> bool:
    parts = _name_parts(name)
    if any(p in _STRONG_PARTS for p in parts):
        return True
    for i, part in enumerate(parts):
        if part == "KEY" and i and parts[i - 1] in _KEY_QUALIFIERS:
            return True
        if part in ("ID", "COOKIE", "SESSION") and i and parts[i - 1] == "SESSION":
            return True
    return False


def _name_names_a_secret(name: str) -> bool:
    upper = (name or "").upper()
    return any(word in upper for word in _WIDE_WORDS)


_JSON_SECRET = re.compile(
    r'(?i)("[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|'
    r"auth[_-]?token|id[_-]?token|launch[_-]?token|session[_-]?id|sessionid|"
    r"session[_-]?token|secret|password|passwd|cookie|set-cookie|bearer|token|"
    r'authorization)"\s*:\s*")((?:\\.|[^"\\]){4,})(")'
)
_ENV_LINE = re.compile(r"^([ \t]*(?:export[ \t]+)?)([A-Za-z0-9_.-]+)([ \t]*=)(.*)$")
_COOKIE_HEADER = re.compile(r"(?im)^([ \t]*(?:set-)?cookie[ \t]*:[ \t]*).*$")
_COOKIE_PAIR = re.compile(
    r"(?i)\b(sessionid|session_id|sid|hsid|ssid|apisid|sapisid|__secure-[a-z0-9_-]+|"
    r"xs|s|nid|launch_token|connect\.sid|csrf_token|csrftoken|_gh_sess|"
    r"__requestverificationtoken)(\s*=\s*)([^;&\s\"']+)"
)
_COOKIE_TOKEN = re.compile(r"^[A-Za-z0-9._~+/=-]+$")
_BEARER = re.compile(r"(?i)\b(bearer[ \t]+)([A-Za-z0-9._~+/=-]{8,})")
_AUTH_HEADER = re.compile(r"(?im)^([ \t]*authorization[ \t]*:[ \t]*)(.+)$")
_QUERY_PARAM = re.compile(
    r"(?i)([?&](?:access_token|refresh_token|id_token|api_key|apikey|key|token|"
    r"password|passwd|secret|session|sessionid|auth|authorization|cookie)=)([^&#\s]+)"
)


def _env_secrets() -> list[str]:
    import os

    return sorted(
        {
            v.strip()
            for k, v in os.environ.items()
            if _name_names_a_secret(k) and len(v.strip()) >= 8
        },
        key=len,
        reverse=True,
    )


_FILE_SECRETS_CACHE: dict[str, Any] = {"path": None, "stamp": None, "values": []}


def _file_secrets() -> list[str]:
    """Secret values stored in myJarvis' cloud-keys.env."""
    try:
        from myjarvis.core.paths import get_config_dir

        path = get_config_dir() / "cloud-keys.env"
        try:
            mtime = path.stat().st_mtime
        except OSError:
            return []
        if (
            _FILE_SECRETS_CACHE["path"] == path
            and _FILE_SECRETS_CACHE["stamp"] == mtime
        ):
            return list(_FILE_SECRETS_CACHE["values"])
        values: list[str] = []
        try:
            text = path.read_text(encoding="utf-8-sig")
        except OSError:
            text = ""
        for raw in text.splitlines():
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            value = value.strip().strip("\"'")
            if _name_names_a_secret(key) and len(value) >= 8:
                values.append(value)
        values = sorted(set(values), key=len, reverse=True)
        _FILE_SECRETS_CACHE.update(path=path, stamp=mtime, values=values)
        return list(values)
    except Exception:
        return []


def _redact_lines(text: str) -> str:
    """Per-line KEY=value redaction: keep the key, hide the value."""
    if "=" not in text:
        return text
    out: list[str] = []
    for line in text.split("\n"):
        m = _ENV_LINE.match(line)
        if m and _name_is_secret(m.group(2)):
            out.append(f"{m.group(1)}{m.group(2)}{m.group(3)}{HIDDEN}")
        else:
            out.append(line)
    return "\n".join(out)


def _looks_like_credential(value: str) -> bool:
    """A token, not a word: has a digit, mixed case, or is long enough."""
    if any(ch.isdigit() for ch in value):
        return True
    if value != value.lower() and value != value.upper():
        return True
    return len(value) >= 32


def _is_cookie_value(value: str) -> bool:
    if not _COOKIE_TOKEN.match(value):
        return False
    has_digit = any(ch.isdigit() for ch in value)
    has_alpha = any(ch.isalpha() for ch in value)
    return (has_digit and has_alpha) or len(value) >= 16


def redact(text: Optional[str]) -> str:
    """Hide secrets in text. Safe text is returned unchanged."""
    if not text:
        return text or ""
    text = str(text)
    for value in (*_env_secrets(), *_file_secrets()):
        text = text.replace(value, HIDDEN)
    for pat in _PATTERNS:
        text = pat.sub(HIDDEN, text)
    text = _JSON_SECRET.sub(lambda m: f"{m.group(1)}{HIDDEN}{m.group(3)}", text)
    text = _redact_lines(text)
    text = _COOKIE_HEADER.sub(lambda m: f"{m.group(1)}{HIDDEN}", text)
    text = _COOKIE_PAIR.sub(
        lambda m: (
            f"{m.group(1)}{m.group(2)}{HIDDEN}"
            if _is_cookie_value(m.group(3))
            else m.group(0)
        ),
        text,
    )
    text = _BEARER.sub(
        lambda m: (
            f"{m.group(1)}{HIDDEN}"
            if _looks_like_credential(m.group(2))
            else m.group(0)
        ),
        text,
    )
    text = _LABELLED.sub(lambda m: f"{m.group(1)}{m.group(2)}{HIDDEN}", text)
    text = _OTP.sub(lambda m: f"{m.group(1)}{m.group(2)}{HIDDEN}", text)
    # Authorization headers and URL query params run last: the labelled pattern
    # would otherwise eat "access_token=[hidden]" and everything after it.
    text = _AUTH_HEADER.sub(lambda m: f"{m.group(1)}{HIDDEN}", text)
    text = _QUERY_PARAM.sub(lambda m: f"{m.group(1)}{HIDDEN}", text)

    def card(m: re.Match[str]) -> str:
        digits = re.sub(r"\D", "", m.group(0))
        return HIDDEN if 13 <= len(digits) <= 19 and _luhn(digits) else m.group(0)

    return _CARD.sub(card, text)


def looks_secret(text: Optional[str]) -> bool:
    """True when redact() would change this text."""
    if not text:
        return False
    return redact(text) != text


__all__ = ["HIDDEN", "CredentialStripper", "wrap_tool_output", "redact", "looks_secret"]
