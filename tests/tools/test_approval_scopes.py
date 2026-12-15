"""Tests for deriving and remembering approval scopes ("approve always")."""

from __future__ import annotations

import pytest

from myjarvis.tools.approval_scopes import (
    allowed_now,
    available_scopes,
    find_paths,
    find_urls,
    remember,
    scope_key,
)
from myjarvis.tools.approval_store import ApprovalStore

URL = "https://85ke6wyd3iq3flh5v7fcbmzitpifserv.ui.nabu.casa"


@pytest.fixture
def store(tmp_path):
    return ApprovalStore(db_path=str(tmp_path / "approvals.db"))


def test_find_urls_in_shell_command():
    params = {"command": 'open "%s" && echo done' % URL}
    assert find_urls(params) == [URL]


def test_available_scopes_offers_url_and_all_urls():
    params = {"command": "open %s" % URL}
    kinds = [scope["kind"] for scope in available_scopes("shell_exec", params)]
    assert kinds[0] == "once"
    assert "url" in kinds and "urls" in kinds
    assert "tool" in kinds and "all" in kinds


def test_available_scopes_offers_file_and_folder(tmp_path):
    target = tmp_path / "notes.txt"
    target.write_text("x")
    params = {"command": "cat %s" % target}
    scopes = available_scopes("shell_exec", params)
    kinds = [scope["kind"] for scope in scopes]
    assert "file" in kinds and "folder" in kinds and "folders" in kinds
    labels = {scope["kind"]: scope["label"] for scope in scopes}
    assert "notes.txt" in labels["file"]
    assert str(tmp_path) in labels["folder"]


def test_find_paths_ignores_nonexistent(tmp_path):
    files, folders = find_paths({"command": "cat /no/such/file-%s" % tmp_path.name})
    assert files == [] and folders == []


def test_remember_url_then_auto_allow(store):
    params = {"command": "open %s" % URL}
    key = remember(store, "shell_exec", params, "url")
    assert key == scope_key("shell_exec", "url", URL)
    assert allowed_now(store, "shell_exec", params) == key
    # A different URL is not covered by this scope.
    assert allowed_now(store, "shell_exec", {"command": "open https://example.com"}) is None


def test_remember_urls_covers_any_url(store):
    remember(store, "shell_exec", {"command": "open %s" % URL}, "urls")
    other = {"command": "open https://example.com/x"}
    assert allowed_now(store, "shell_exec", other) == scope_key("shell_exec", "urls")


def test_remember_folder_covers_file_in_folder(store, tmp_path):
    target = tmp_path / "a.txt"
    target.write_text("x")
    remember(store, "shell_exec", {"command": "cat %s" % target}, "folder")
    again = {"command": "cat %s" % (tmp_path / "b.txt")}
    # Only the folder grant can match here (b.txt does not exist as a file).
    assert allowed_now(store, "shell_exec", again) == scope_key("shell_exec", "folder", str(tmp_path))


def test_once_never_remembers(store):
    assert remember(store, "shell_exec", {"command": "open %s" % URL}, "once") is None
    assert allowed_now(store, "shell_exec", {"command": "open %s" % URL}) is None


def test_tool_scope_covers_calls_without_target(store):
    remember(store, "shell_exec", {"command": "date"}, "tool")
    assert allowed_now(store, "shell_exec", {"command": "uptime"}) == scope_key("shell_exec", "tool")


def test_deny_rule_does_not_auto_approve(store):
    store.set_permission(scope_key("shell_exec", "tool"), "deny")
    assert allowed_now(store, "shell_exec", {"command": "date"}) is None


def test_unknown_scope_rejected(store):
    with pytest.raises(ValueError):
        remember(store, "shell_exec", {"command": "date"}, "everything-forever")
