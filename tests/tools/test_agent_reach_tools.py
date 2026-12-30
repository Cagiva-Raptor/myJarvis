"""Tests for the Agent-Reach based tools: YouTube, GitHub and web_read."""

from __future__ import annotations

import importlib
import json

import pytest

from myjarvis.tools import github_tool, web_read, youtube_tool
from myjarvis.tools.github_tool import GitHubReadTool, GitHubSearchTool, _parse_target
from myjarvis.tools.web_read import _MAX_JINA_BYTES, WebReadTool
from myjarvis.tools.youtube_tool import (
    YouTubeReadTool,
    YouTubeSearchTool,
    _pick_subtitle_track,
    _video_url,
    vtt_to_text,
)


class _Resp:
    def __init__(self, status_code=200, content=b"", headers=None):
        self.status_code = status_code
        self.content = content
        self.headers = headers or {}


class _StreamResp:
    """Minimal context manager for httpx.stream in web_read tests."""

    def __init__(self, status_code=200, chunks=()):
        self.status_code = status_code
        self._chunks = list(chunks)

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False

    def iter_bytes(self):
        yield from self._chunks


# ---------------------------------------------------------------------------
# YouTube
# ---------------------------------------------------------------------------


class TestYouTubeHelpers:
    def test_vtt_to_text_strips_headers_timings_tags_and_repeats(self):
        vtt = (
            "WEBVTT\n\n"
            "NOTE comment\n\n"
            "1\n"
            "00:00:00.000 --> 00:00:02.000\n"
            "<c>Hallo</c> wereld\n\n"
            "00:00:02.000 --> 00:00:04.000\n"
            "Hallo wereld\n\n"
            "00:00:04.000 --> 00:00:06.000\n"
            "Tweede zin &amp; meer\n"
        )
        assert vtt_to_text(vtt) == "Hallo wereld\nTweede zin & meer"

    def test_video_url_accepts_id_and_real_hosts_only(self):
        assert _video_url("dQw4w9WgXcQ") == (
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        )
        assert _video_url("https://youtu.be/dQw4w9WgXcQ") == (
            "https://youtu.be/dQw4w9WgXcQ"
        )
        assert _video_url("m.youtube.com/watch?v=dQw4w9WgXcQ").startswith(
            "https://m.youtube.com/"
        )
        for bad in (
            "https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ",
            "https://evil.test/youtube.com/watch?v=dQw4w9WgXcQ",
            "niet een video",
        ):
            with pytest.raises(youtube_tool._YouTubeError):
                _video_url(bad)

    def test_pick_subtitle_prefers_manual_then_spoken_then_any(self):
        info = {
            "subtitles": {"en": [{"url": "u"}]},
            "automatic_captions": {
                "nl-orig": [{"url": "u"}],
                "en": [{"url": "u"}],
                "de": [{"url": "https://x?tlang=de"}],
            },
        }
        wanted = ["nl", "en", "en-orig"]
        assert _pick_subtitle_track(info, wanted) == ("en", False)

        auto_only = {"automatic_captions": {"de-orig": [{"url": "u"}]}}
        assert _pick_subtitle_track(auto_only, wanted) == ("de-orig", True)
        assert _pick_subtitle_track(auto_only, ["fr"]) is None


class TestYouTubeTools:
    def test_search_formats_results(self, monkeypatch):
        lines = "\n".join(
            json.dumps(item)
            for item in (
                {
                    "id": "aaaaaaaaaaa",
                    "title": "Eerste video",
                    "url": "https://www.youtube.com/watch?v=aaaaaaaaaaa",
                    "channel": "Kanaal A",
                    "duration": 125,
                },
                {
                    "id": "bbbbbbbbbbb",
                    "title": "Tweede video",
                    "url": "bbbbbbbbbbb",
                    "channel": "Kanaal B",
                },
            )
        )
        monkeypatch.setattr(youtube_tool, "_run_ytdlp", lambda *a, **k: lines)
        result = YouTubeSearchTool().execute(query="test", limit=2)
        assert result.success is True
        assert "Eerste video" in result.content
        assert "https://www.youtube.com/watch?v=bbbbbbbbbbb" in result.content
        assert "2:05" in result.content
        assert result.metadata["count"] == 2

    def test_read_without_transcript(self, monkeypatch):
        info = {
            "id": "dQw4w9WgXcQ",
            "title": "Mijn video",
            "webpage_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "uploader": "Kanaal",
            "upload_date": "20260102",
            "duration": 61,
            "view_count": 1234,
            "description": "Uitleg",
        }
        monkeypatch.setattr(
            youtube_tool, "_run_ytdlp", lambda *a, **k: json.dumps(info)
        )
        result = YouTubeReadTool().execute(
            target="dQw4w9WgXcQ", include_transcript=False
        )
        assert result.success is True
        assert "Mijn video" in result.content
        assert "Kanaal: Kanaal" in result.content
        assert "2026-01-02" in result.content
        assert "Uitleg" in result.content

    def test_read_includes_transcript(self, monkeypatch, tmp_path):
        info = {
            "id": "dQw4w9WgXcQ",
            "title": "Met ondertitels",
            "webpage_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "subtitles": {"en": [{"url": "u"}]},
        }
        calls = []

        def fake_run(args, timeout, cwd=None):
            calls.append(args)
            if cwd:
                with open(f"{cwd}/dQw4w9WgXcQ.en.vtt", "w", encoding="utf-8") as fh:
                    fh.write(
                        "WEBVTT\n\n00:00.000 --> 00:01.000\nHallo wereld\n"
                    )
                return ""
            return json.dumps(info)

        monkeypatch.setattr(youtube_tool, "_run_ytdlp", fake_run)
        result = YouTubeReadTool().execute(target="dQw4w9WgXcQ", lang="en")
        assert result.success is True
        assert "## Transcript (en)" in result.content
        assert "Hallo wereld" in result.content
        assert result.metadata["transcript"] == "ok"
        assert any("--load-info-json" in arg for arg in calls[1])

    def test_read_reports_missing_subtitles_but_keeps_info(self, monkeypatch):
        info = {
            "id": "dQw4w9WgXcQ",
            "title": "Zonder subs",
            "webpage_url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "subtitles": {},
            "automatic_captions": {},
        }
        monkeypatch.setattr(
            youtube_tool, "_run_ytdlp", lambda *a, **k: json.dumps(info)
        )
        result = YouTubeReadTool().execute(target="dQw4w9WgXcQ")
        assert result.success is True
        assert "Zonder subs" in result.content
        assert "Transcript niet opgehaald" in result.content
        assert result.metadata["transcript"] == "unavailable"

    def test_read_maps_ytdlp_errors(self, monkeypatch):
        def boom(*args, **kwargs):
            raise youtube_tool._YouTubeError("Video niet gevonden of niet openbaar.")

        monkeypatch.setattr(youtube_tool, "_run_ytdlp", boom)
        result = YouTubeReadTool().execute(target="dQw4w9WgXcQ")
        assert result.success is False
        assert "niet gevonden" in result.content

    def test_bad_target_is_rejected_before_calling_ytdlp(self, monkeypatch):
        def fail(*args, **kwargs):
            raise AssertionError("yt-dlp must not run")

        monkeypatch.setattr(youtube_tool, "_run_ytdlp", fail)
        result = YouTubeReadTool().execute(target="https://evil.test/video")
        assert result.success is False


# ---------------------------------------------------------------------------
# GitHub
# ---------------------------------------------------------------------------


class TestGitHubHelpers:
    @pytest.mark.parametrize(
        ("target", "expected"),
        [
            ("yt-dlp/yt-dlp", ("yt-dlp", "yt-dlp", None)),
            ("https://github.com/owner/repo", ("owner", "repo", None)),
            ("https://github.com/owner/repo.git", ("owner", "repo", None)),
            (
                "https://github.com/owner/repo/issues/12",
                ("owner", "repo", 12),
            ),
            (
                "https://github.com/owner/repo/pull/7?w=1",
                ("owner", "repo", 7),
            ),
        ],
    )
    def test_parse_target_accepts_repo_issue_and_pr(self, target, expected):
        assert _parse_target(target) == expected

    @pytest.mark.parametrize(
        "target",
        [
            "https://github.com.evil.test/owner/repo",
            "https://evil.test/github.com/owner/repo",
            "../zen",
            "./repo",
            "owner/repo/tree/main",
            "owner",
            "https://github.com/owner/repo/issues/abc",
        ],
    )
    def test_parse_target_rejects_lookalikes_and_paths(self, target):
        with pytest.raises(github_tool._GitHubError):
            _parse_target(target)

    def test_github_get_maps_404_and_rate_limit(self, monkeypatch):
        monkeypatch.setattr(github_tool, "_github_token", lambda: None)
        monkeypatch.setattr(
            github_tool.httpx, "get", lambda *a, **k: _Resp(404, b"{}")
        )
        with pytest.raises(github_tool._GitHubError) as exc:
            github_tool._github_get("/repos/a/b")
        assert exc.value.code == "not_found"

        monkeypatch.setattr(
            github_tool.httpx,
            "get",
            lambda *a, **k: _Resp(
                403,
                b"{}",
                {"X-RateLimit-Remaining": "0"},
            ),
        )
        with pytest.raises(github_tool._GitHubError) as exc:
            github_tool._github_get("/repos/a/b")
        assert exc.value.code == "rate_limited"

    def test_github_token_uses_env_first(self, monkeypatch):
        monkeypatch.setenv("GITHUB_TOKEN", "env-token")
        assert github_tool._github_token() == "env-token"


class TestGitHubTools:
    def test_search_formats_repositories(self, monkeypatch):
        monkeypatch.setattr(
            github_tool,
            "_github_json",
            lambda *a, **k: {
                "items": [
                    {
                        "full_name": "yt-dlp/yt-dlp",
                        "html_url": "https://github.com/yt-dlp/yt-dlp",
                        "description": "Video downloader",
                        "stargazers_count": 100,
                        "language": "Python",
                        "pushed_at": "2026-12-01T10:00:00Z",
                    }
                ]
            },
        )
        result = GitHubSearchTool().execute(query="yt-dlp", limit=5)
        assert result.success is True
        assert "yt-dlp/yt-dlp" in result.content
        assert "Sterren: 100" in result.content
        assert result.metadata["count"] == 1

    def test_read_repository_with_readme(self, monkeypatch):
        repo = {
            "full_name": "owner/repo",
            "html_url": "https://github.com/owner/repo",
            "owner": {"login": "owner"},
            "description": "Een repo",
            "stargazers_count": 5,
            "forks_count": 1,
            "language": "Python",
            "license": {"spdx_id": "MIT"},
            "topics": ["ai"],
            "open_issues_count": 2,
            "created_at": "2025-01-02T00:00:00Z",
            "pushed_at": "2026-01-03T00:00:00Z",
        }
        monkeypatch.setattr(github_tool, "_github_json", lambda *a, **k: repo)
        monkeypatch.setattr(
            github_tool,
            "_github_get",
            lambda *a, **k: b"# Titel\n\nUitleg van de repo.",
        )
        result = GitHubReadTool().execute(target="owner/repo")
        assert result.success is True
        assert "Licentie: MIT" in result.content
        assert "## README" in result.content
        assert "Uitleg van de repo." in result.content
        assert result.metadata["has_readme"] is True

    def test_read_repository_without_readme_still_succeeds(self, monkeypatch):
        repo = {"full_name": "owner/repo", "html_url": "https://github.com/owner/repo"}
        monkeypatch.setattr(github_tool, "_github_json", lambda *a, **k: repo)

        def no_readme(*args, **kwargs):
            raise github_tool._GitHubError("not_found", "geen README")

        monkeypatch.setattr(github_tool, "_github_get", no_readme)
        result = GitHubReadTool().execute(target="owner/repo")
        assert result.success is True
        assert result.metadata["has_readme"] is False

    def test_read_issue_with_comments(self, monkeypatch):
        issue = {
            "title": "Bug",
            "html_url": "https://github.com/owner/repo/issues/3",
            "user": {"login": "alice"},
            "state": "open",
            "created_at": "2026-02-03T00:00:00Z",
            "labels": [{"name": "bug"}],
            "comments": 2,
            "body": "Het gaat mis.",
        }
        comments = [
            {"user": {"login": "bob"}, "body": "Ik zie het ook."},
            {"user": {"login": "carol"}, "body": "Fix onderweg."},
        ]
        monkeypatch.setattr(
            github_tool, "_github_json", lambda *a, **k: issue if a[0].endswith("/3") else comments
        )
        result = GitHubReadTool().execute(
            target="https://github.com/owner/repo/issues/3"
        )
        assert result.success is True
        assert "Type: issue | Status: open" in result.content
        assert "@bob: Ik zie het ook." in result.content
        assert result.metadata["number"] == 3

    def test_read_issue_error_is_reported(self, monkeypatch):
        def fail(*args, **kwargs):
            raise github_tool._GitHubError("rate_limited", "limiet bereikt")

        monkeypatch.setattr(github_tool, "_github_json", fail)
        result = GitHubReadTool().execute(target="owner/repo/issues/1")
        assert result.success is False
        assert "limiet" in result.content


# ---------------------------------------------------------------------------
# web_read
# ---------------------------------------------------------------------------


class TestWebRead:
    def test_private_url_is_blocked(self, monkeypatch):
        monkeypatch.setattr(
            web_read, "check_ssrf", lambda url: "URL resolves to private IP: 10.0.0.1"
        )
        result = WebReadTool().execute(url="http://10.0.0.1/admin")
        assert result.success is False
        assert "SSRF" in result.content

    def test_non_http_scheme_is_blocked(self, monkeypatch):
        monkeypatch.setattr(web_read, "check_ssrf", lambda url: None)
        result = WebReadTool().execute(url="file:///etc/passwd")
        assert result.success is False
        assert "http(s)" in result.content

    def test_local_result_is_used_without_jina(self, monkeypatch):
        monkeypatch.setattr(web_read, "check_ssrf", lambda url: None)
        monkeypatch.setattr(web_read, "_local_extract", lambda url, n: ("x" * 400, ""))

        def fail(*args, **kwargs):
            raise AssertionError("Jina must not be called")

        monkeypatch.setattr(web_read, "_jina_read", fail)
        result = WebReadTool().execute(url="https://example.com")
        assert result.success is True
        assert result.metadata["extractor"] == "local"

    def test_short_local_result_falls_back_to_jina(self, monkeypatch):
        monkeypatch.setattr(web_read, "check_ssrf", lambda url: None)
        monkeypatch.setattr(web_read, "_local_extract", lambda url, n: ("kort", ""))
        monkeypatch.setattr(
            web_read, "_jina_read", lambda url, n: ("Titel", "Lange inhoud " * 20)
        )
        result = WebReadTool().execute(url="example.com")
        assert result.success is True
        assert result.metadata["extractor"] == "jina"
        assert result.content.startswith("# Titel")

    def test_both_extractors_fail_gives_clear_error(self, monkeypatch):
        monkeypatch.setattr(web_read, "check_ssrf", lambda url: None)
        monkeypatch.setattr(
            web_read, "_local_extract", lambda url, n: ("", "timeout")
        )

        def fail(*args, **kwargs):
            raise web_read._WebReadError("Jina Reader gaf HTTP 429.")

        monkeypatch.setattr(web_read, "_jina_read", fail)
        result = WebReadTool().execute(url="https://example.com")
        assert result.success is False
        assert "lokale fetch: timeout" in result.content
        assert "HTTP 429" in result.content

    def test_jina_rejects_target_404(self, monkeypatch):
        chunk = (
            b"Title: X\nWarning: Target URL returned error 404: Not Found\n\n"
            b"Markdown Content:\nNot found"
        )
        monkeypatch.setattr(
            web_read.httpx,
            "stream",
            lambda *a, **k: _StreamResp(200, [chunk]),
        )
        with pytest.raises(web_read._WebReadError) as exc:
            web_read._jina_read("https://example.com/missing", 1000)
        assert "404" in str(exc.value)

    def test_jina_rejects_antibot_page(self, monkeypatch):
        chunk = (
            b"Title: Just a moment...\n\nWarning: this page is requiring captcha\n\n"
            b"## Performing security verification\n"
        )
        monkeypatch.setattr(
            web_read.httpx,
            "stream",
            lambda *a, **k: _StreamResp(200, [chunk]),
        )
        with pytest.raises(web_read._WebReadError) as exc:
            web_read._jina_read("https://example.com", 1000)
        assert "anti-bot" in str(exc.value)

    def test_jina_rate_limit_message(self, monkeypatch):
        monkeypatch.setattr(
            web_read.httpx,
            "stream",
            lambda *a, **k: _StreamResp(429),
        )
        with pytest.raises(web_read._WebReadError) as exc:
            web_read._jina_read("https://example.com", 1000)
        assert "429" in str(exc.value)

    def test_jina_stops_reading_when_response_is_too_large(self, monkeypatch):
        chunk = b"x" * (_MAX_JINA_BYTES // 2 + 1)
        monkeypatch.setattr(
            web_read.httpx,
            "stream",
            lambda *a, **k: _StreamResp(200, [chunk, chunk]),
        )
        with pytest.raises(web_read._WebReadError) as exc:
            web_read._jina_read("https://example.com", 1000)
        assert "te groot" in str(exc.value)


# ---------------------------------------------------------------------------
# Registration and capability floor
# ---------------------------------------------------------------------------


def test_new_tools_register_and_have_network_capability():
    from myjarvis.core.registry import ToolRegistry
    from myjarvis.security.capabilities import DEFAULT_TOOL_CAPABILITIES

    import myjarvis.tools  # noqa: F401

    for mod in (youtube_tool, github_tool, web_read):
        importlib.reload(mod)

    names = {
        "youtube_search",
        "youtube_read",
        "github_search",
        "github_read",
        "web_read",
    }
    assert names <= set(ToolRegistry.keys())
    for name in names:
        assert "network:fetch" in DEFAULT_TOOL_CAPABILITIES[name]
