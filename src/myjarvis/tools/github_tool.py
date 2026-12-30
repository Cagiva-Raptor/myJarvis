"""GitHub tools — search repositories and read repos, issues and pull requests.

Adapted from Agent-Reach (MIT, Copyright (c) 2025 Agent Eyes),
``agent_reach/channels/github.py``. Uses the public GitHub REST API and, when
available, the token from ``GITHUB_TOKEN``/``GH_TOKEN`` or the ``gh`` CLI.
"""

from __future__ import annotations

import json
import os
import re
import subprocess
from typing import Any
from urllib.parse import urlencode

import httpx

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

_API = "https://api.github.com"
_TARGET_RE = re.compile(
    r"^(?:https?://(?:www\.)?github\.com(?::\d+)?/)?([\w.-]+)/([\w.-]+?)(?:\.git)?"
    r"(?:/(?:issues|pull)/(\d+))?/?(?:[?#].*)?$"
)
_README_MAX_CHARS = 20000
_TEXT_MAX_CHARS = 20000
_GH_ENV = {
    "GH_TELEMETRY": "false",
    "DO_NOT_TRACK": "true",
    "GH_NO_UPDATE_NOTIFIER": "1",
    "GH_NO_EXTENSION_UPDATE_NOTIFIER": "1",
}


class _GitHubError(Exception):
    """A GitHub request failed; ``code`` is a short machine-readable reason."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _parse_target(target: str) -> tuple[str, str, int | None]:
    """Parse owner/repo, a repo link, or an issue/PR link."""
    match = _TARGET_RE.match(str(target or "").strip())
    if not match:
        raise _GitHubError(
            "bad_input",
            "Geef owner/repo of een github.com-link naar een repo, issue of pull request op.",
        )
    owner, repo, number = match.groups()
    # Dot-only segments are never valid names; "../zen" would normalise to "/zen".
    if not owner.strip(".") or not repo.strip("."):
        raise _GitHubError(
            "bad_input", "De owner en repo-naam mogen niet alleen uit punten bestaan."
        )
    return owner, repo, int(number) if number else None


def _github_token() -> str | None:
    """Use a token from the environment, else ask an authenticated gh CLI."""
    token = (
        os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN") or ""
    ).strip()
    if token:
        return token
    try:
        proc = subprocess.run(
            ["gh", "auth", "token"],
            capture_output=True,
            text=True,
            timeout=3,
            env={**os.environ, **_GH_ENV},
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if proc.returncode == 0:
        return proc.stdout.strip() or None
    return None


def _github_get(
    path: str,
    timeout: float = 20.0,
    accept: str = "application/vnd.github+json",
) -> bytes:
    """GET a GitHub API path and map HTTP failures to _GitHubError."""
    headers = {
        "Accept": accept,
        "User-Agent": "myjarvis",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    token = _github_token()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    try:
        response = httpx.get(
            f"{_API}{path}",
            headers=headers,
            timeout=timeout,
            follow_redirects=False,
        )
    except httpx.TimeoutException:
        raise _GitHubError("timeout", "GitHub gaf geen antwoord binnen de tijd.") from None
    except httpx.HTTPError as exc:
        raise _GitHubError(
            "network", f"GitHub is niet bereikbaar ({type(exc).__name__})."
        ) from None

    status = response.status_code
    if status == 404:
        raise _GitHubError("not_found", "GitHub: niet gevonden (HTTP 404).")
    if status == 429 or (
        status == 403
        and (
            response.headers.get("X-RateLimit-Remaining") == "0"
            or response.headers.get("Retry-After")
        )
    ):
        raise _GitHubError(
            "rate_limited",
            "GitHub API-limiet bereikt (60 verzoeken per uur zonder token). "
            "Stel GITHUB_TOKEN in of log in met 'gh auth login'.",
        )
    if status == 403:
        raise _GitHubError(
            "denied", "GitHub weigerde dit verzoek (HTTP 403)."
        )
    if status >= 400:
        raise _GitHubError("upstream", f"GitHub API gaf HTTP {status}.")
    return response.content


def _github_json(path: str, timeout: float = 20.0) -> Any:
    raw = _github_get(path, timeout)
    try:
        return json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise _GitHubError(
            "upstream", "GitHub gaf een onleesbaar antwoord terug."
        ) from None


def _truncate(text: str, limit: int, label: str) -> str:
    text = text.strip()
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + f"\n\n[{label} afgekapt na {limit} tekens]"


def _format_date(value: Any) -> str:
    text = str(value or "")
    return text[:10] if len(text) >= 10 else text


def _repo_line(repo: dict) -> str:
    parts: list[str] = []
    stars = repo.get("stargazers_count")
    if stars is not None:
        parts.append(f"Sterren: {stars}")
    language = repo.get("language")
    if language:
        parts.append(f"Taal: {language}")
    pushed = _format_date(repo.get("pushed_at"))
    if pushed:
        parts.append(f"Bijgewerkt: {pushed}")
    return " | ".join(parts)


def _format_repo(repo: dict, readme: str | None) -> str:
    full_name = repo.get("full_name") or "GitHub-repository"
    lines = [f"# {full_name}"]
    if repo.get("html_url"):
        lines.append(f"URL: {repo['html_url']}")
    owner = (repo.get("owner") or {}).get("login")
    if owner:
        lines.append(f"Auteur: {owner}")
    description = str(repo.get("description") or "").strip()
    if description:
        lines.append(f"Beschrijving: {description}")
    line = _repo_line(repo)
    if line:
        lines.append(line)
    license_info = (repo.get("license") or {}).get("spdx_id")
    if license_info:
        lines.append(f"Licentie: {license_info}")
    topics = repo.get("topics") or []
    if topics:
        lines.append("Onderwerpen: " + ", ".join(str(t) for t in topics))
    facts: list[str] = []
    if repo.get("forks_count") is not None:
        facts.append(f"Forks: {repo['forks_count']}")
    if repo.get("open_issues_count") is not None:
        facts.append(f"Open issues: {repo['open_issues_count']}")
    if repo.get("archived"):
        facts.append("Gearchiveerd: ja")
    created = _format_date(repo.get("created_at"))
    if created:
        facts.append(f"Gemaakt: {created}")
    if facts:
        lines.append(" | ".join(facts))
    if readme:
        lines.append("")
        lines.append("## README")
        lines.append(_truncate(readme, _README_MAX_CHARS, "README"))
    return "\n".join(lines)


def _format_issue(issue: dict, comments: list[dict]) -> str:
    kind = "pull request" if "pull_request" in issue else "issue"
    lines = [f"# {issue.get('title') or 'Zonder titel'}"]
    lines.append(f"Type: {kind} | Status: {issue.get('state') or 'onbekend'}")
    if issue.get("html_url"):
        lines.append(f"URL: {issue['html_url']}")
    author = (issue.get("user") or {}).get("login")
    if author:
        lines.append(f"Auteur: {author}")
    created = _format_date(issue.get("created_at"))
    if created:
        lines.append(f"Datum: {created}")
    labels = [lb.get("name") for lb in issue.get("labels", []) if lb.get("name")]
    if labels:
        lines.append("Labels: " + ", ".join(labels))
    if issue.get("comments") is not None:
        lines.append(f"Reacties: {issue['comments']}")
    parts = [str(issue.get("body") or "").strip()]
    for comment in comments or []:
        who = (comment.get("user") or {}).get("login", "")
        parts.append(f"\n@{who}: {comment.get('body') or ''}")
    body = "\n".join(parts).strip()
    if body:
        lines.append("")
        lines.append(_truncate(body, _TEXT_MAX_CHARS, "Tekst"))
    return "\n".join(lines)


def _error_result(tool_name: str, exc: _GitHubError) -> ToolResult:
    return ToolResult(tool_name=tool_name, content=str(exc), success=False)


@ToolRegistry.register("github_search")
class GitHubSearchTool(BaseTool):
    """Search GitHub repositories via the REST API."""

    tool_id = "github_search"
    is_local = False

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="github_search",
            description=(
                "Zoek repositories op GitHub en geef naam, link, beschrijving, "
                "sterren en taal terug. Gebruik github_read om een repository "
                "of issue echt te lezen."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Zoekopdracht voor GitHub-repositories.",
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
            timeout_seconds=30.0,
            required_capabilities=["network:fetch"],
        )

    def execute(self, **params: Any) -> ToolResult:
        query = str(params.get("query") or "").strip()
        if not query:
            return ToolResult(
                tool_name="github_search",
                content="Geef een zoekopdracht op.",
                success=False,
            )
        try:
            limit = int(params.get("limit", 5))
        except (TypeError, ValueError):
            limit = 5
        limit = max(1, min(limit, 20))
        try:
            data = _github_json(
                "/search/repositories?" + urlencode({"q": query, "per_page": limit}),
                20.0,
            )
        except _GitHubError as exc:
            return _error_result("github_search", exc)

        items = (data.get("items") or [])[:limit] if isinstance(data, dict) else []
        if not items:
            return ToolResult(
                tool_name="github_search",
                content=f"Geen repositories gevonden voor '{query}'.",
                success=True,
                metadata={"count": 0, "query": query},
            )
        blocks: list[str] = []
        for repo in items:
            lines = [f"### {repo.get('full_name') or 'Zonder naam'}"]
            if repo.get("html_url"):
                lines.append(f"URL: {repo['html_url']}")
            description = str(repo.get("description") or "").strip()
            if description:
                lines.append(f"Beschrijving: {description}")
            line = _repo_line(repo)
            if line:
                lines.append(line)
            blocks.append("\n".join(lines))
        return ToolResult(
            tool_name="github_search",
            content=(
                f"GitHub-repositories voor '{query}' ({len(blocks)}):\n\n"
                + "\n\n".join(blocks)
            ),
            success=True,
            metadata={"count": len(blocks), "query": query},
        )


@ToolRegistry.register("github_read")
class GitHubReadTool(BaseTool):
    """Read a GitHub repository with README, or an issue/PR with comments."""

    tool_id = "github_read"
    is_local = False

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="github_read",
            description=(
                "Lees een GitHub-repository (naam, beschrijving, sterren en "
                "README) of een issue/pull request met reacties. Gebruik "
                "owner/repo of een github.com-link naar de repo, het issue of "
                "de pull request. Handig om te controleren wat een project "
                "doet, welke licentie het heeft en wat er in een issue speelt."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "target": {
                        "type": "string",
                        "description": (
                            "owner/repo, of een link naar de repo, een issue "
                            "of een pull request."
                        ),
                    },
                    "include_readme": {
                        "type": "boolean",
                        "description": (
                            "Neem de README mee bij een repository "
                            "(standaard true)."
                        ),
                        "default": True,
                    },
                },
                "required": ["target"],
            },
            category="search",
            timeout_seconds=45.0,
            required_capabilities=["network:fetch"],
        )

    def execute(self, **params: Any) -> ToolResult:
        target = str(params.get("target") or params.get("url") or "").strip()
        if not target:
            return ToolResult(
                tool_name="github_read",
                content="Geef owner/repo of een GitHub-link op.",
                success=False,
            )
        try:
            owner, repo, number = _parse_target(target)
        except _GitHubError as exc:
            return _error_result("github_read", exc)

        include_readme = params.get("include_readme", True)
        if isinstance(include_readme, str):
            include_readme = include_readme.strip().lower() not in (
                "false",
                "0",
                "nee",
                "no",
            )

        try:
            if number is None:
                info = _github_json(f"/repos/{owner}/{repo}", 20.0)
                if not isinstance(info, dict):
                    raise _GitHubError("upstream", "GitHub gaf een onverwacht antwoord.")
                readme_text: str | None = None
                if include_readme:
                    try:
                        raw = _github_get(
                            f"/repos/{owner}/{repo}/readme",
                            20.0,
                            "application/vnd.github.raw",
                        )
                    except _GitHubError as exc:
                        if exc.code != "not_found":
                            raise
                    else:
                        readme_text = raw.decode("utf-8", errors="replace")
                content = _format_repo(info, readme_text)
                metadata = {
                    "full_name": info.get("full_name"),
                    "url": info.get("html_url"),
                    "has_readme": bool(readme_text),
                }
            else:
                issue = _github_json(
                    f"/repos/{owner}/{repo}/issues/{number}", 20.0
                )
                comments = _github_json(
                    f"/repos/{owner}/{repo}/issues/{number}/comments?per_page=50",
                    20.0,
                )
                if not isinstance(issue, dict):
                    raise _GitHubError("upstream", "GitHub gaf een onverwacht antwoord.")
                if not isinstance(comments, list):
                    comments = []
                content = _format_issue(issue, comments)
                metadata = {
                    "number": number,
                    "url": issue.get("html_url"),
                    "is_pull_request": "pull_request" in issue,
                }
        except _GitHubError as exc:
            return _error_result("github_read", exc)

        return ToolResult(
            tool_name="github_read",
            content=content,
            success=True,
            metadata=metadata,
        )


__all__ = ["GitHubReadTool", "GitHubSearchTool"]
