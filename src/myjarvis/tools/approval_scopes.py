"""Derive approval scopes ("approve always") from a queued tool call.

A queued tool call carries the tool name and its arguments. From those we can
offer the user a durable permission: this URL, this file, this folder, all
URLs, all folders, this tool, or everything. Grants are stored in the existing
``permission_memory`` table of the approval store under keys built by
:func:`scope_key`, so a later identical call can run without asking again.

Only *allowed* rules are consulted; a denial never blocks a future attempt, it
just means the user has to decide again.
"""

from __future__ import annotations

import os
import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

URL_RE = re.compile(r"https?://[^\s'\"<>()\[\],;]+")
PATH_HINT_KEYS = ("path", "file", "filename", "dir", "directory", "folder", "working_dir", "cwd")
SCOPE_KINDS = ("once", "url", "urls", "file", "folder", "folders", "tool", "all")

LABELS = {
    "once": "Only this time",
    "url": "Always for this URL",
    "urls": "Always for all URLs",
    "file": "Always for this file",
    "folder": "Always for this folder",
    "folders": "Always for all folders",
    "tool": "Always for this tool",
    "all": "Always for everything",
}


def scope_key(tool: str, kind: str, value: str = "*") -> str:
    """Stable key in ``permission_memory`` for a scope grant."""
    return "tool:%s:%s:%s" % (tool or "*", kind, value or "*")


def _strings(value: Any) -> Iterable[str]:
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _strings(item)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from _strings(item)


def find_urls(params: Dict[str, Any]) -> List[str]:
    seen: List[str] = []
    for text in _strings(params):
        for match in URL_RE.findall(text):
            url = match.rstrip(".,;:!?\\")
            if url not in seen:
                seen.append(url)
    return seen


def _path_candidates(params: Dict[str, Any]) -> List[str]:
    raw: List[str] = []
    if isinstance(params, dict):
        for key in PATH_HINT_KEYS:
            value = params.get(key)
            if isinstance(value, str) and value.strip():
                raw.append(value.strip())
    for text in _strings(params):
        for token in text.split():
            token = token.strip("'\"`")
            if token.startswith(("/", "~/", "./", "../")) and len(token) > 1:
                raw.append(token)
    return raw


def find_paths(params: Dict[str, Any]) -> Tuple[List[str], List[str]]:
    """Return (existing files, existing folders) as absolute real paths."""
    files: List[str] = []
    folders: List[str] = []
    for candidate in _path_candidates(params):
        try:
            path = os.path.realpath(os.path.expanduser(candidate))
        except (OSError, ValueError):
            continue
        if os.path.isfile(path):
            if path not in files:
                files.append(path)
            parent = os.path.dirname(path)
            if parent and parent not in folders:
                folders.append(parent)
        elif os.path.isdir(path) and path not in folders:
            folders.append(path)
    return files, folders


def available_scopes(tool: str, params: Dict[str, Any]) -> List[Dict[str, str]]:
    """Scopes to offer the user for this specific call, in display order."""
    scopes: List[Dict[str, str]] = [{"kind": "once", "value": "*", "label": LABELS["once"]}]
    for url in find_urls(params):
        scopes.append({"kind": "url", "value": url, "label": "%s (%s)" % (LABELS["url"], url)})
    files, folders = find_paths(params)
    for path in files:
        scopes.append({"kind": "file", "value": path,
                       "label": "%s (%s)" % (LABELS["file"], os.path.basename(path))})
    for path in folders:
        scopes.append({"kind": "folder", "value": path,
                       "label": "%s (%s)" % (LABELS["folder"], path)})
    if find_urls(params):
        scopes.append({"kind": "urls", "value": "*", "label": LABELS["urls"]})
    if folders:
        scopes.append({"kind": "folders", "value": "*", "label": LABELS["folders"]})
    if tool:
        scopes.append({"kind": "tool", "value": "*", "label": "%s (%s)" % (LABELS["tool"], tool)})
    scopes.append({"kind": "all", "value": "*", "label": LABELS["all"]})
    return scopes


def find_match_folders(params: Dict[str, Any]) -> List[str]:
    """Existing folders relevant for matching, including parents of new files.

    ``find_paths`` only reports paths that exist. When a command writes a file
    that does not exist yet, its parent folder is still a valid "approve always
    for this folder" target, so matching must include it.
    """
    folders = list(find_paths(params)[1])
    for candidate in _path_candidates(params):
        try:
            parent = os.path.dirname(os.path.realpath(os.path.expanduser(candidate)))
        except (OSError, ValueError):
            continue
        if parent and os.path.isdir(parent) and parent not in folders:
            folders.append(parent)
    return folders


def _selectors(tool: str, params: Dict[str, Any]) -> List[str]:
    """Keys that would satisfy this call, most specific first."""
    keys: List[str] = []
    for url in find_urls(params):
        keys.append(scope_key(tool, "url", url))
    files, folders = find_paths(params)
    for path in files:
        keys.append(scope_key(tool, "file", path))
    for path in find_match_folders(params):
        keys.append(scope_key(tool, "folder", path))
    if find_urls(params):
        keys.append(scope_key(tool, "urls"))
    if files or folders:
        keys.append(scope_key(tool, "folders"))
    keys.append(scope_key(tool, "tool"))
    keys.append(scope_key(tool, "all"))
    return keys


def allowed_now(store, tool: str, params: Dict[str, Any]) -> Optional[str]:
    """Return the matching permission key when this call is pre-approved."""
    for key in _selectors(tool, params):
        rule = store.get_permission(key)
        if rule is not None and rule.decision == "allow":
            return key
    return None


def remember(store, tool: str, params: Dict[str, Any], kind: str) -> Optional[str]:
    """Store an "always" grant for *kind*. Returns the key, or None for 'once'."""
    if kind in (None, "", "once"):
        return None
    if kind not in SCOPE_KINDS:
        raise ValueError("unknown approval scope: %s" % kind)
    value = "*"
    if kind == "url":
        urls = find_urls(params)
        if not urls:
            raise ValueError("no URL found for this scope")
        value = urls[0]
    elif kind == "file":
        files, _ = find_paths(params)
        if not files:
            raise ValueError("no file found for this scope")
        value = files[0]
    elif kind == "folder":
        _, folders = find_paths(params)
        if not folders:
            raise ValueError("no folder found for this scope")
        value = folders[0]
    key = scope_key(tool, kind, value)
    store.set_permission(key, "allow", approved=True, notes="approve always (%s)" % kind)
    return key


def describe(key: str) -> str:
    """Human-readable description of a stored permission key."""
    parts = key.split(":", 3)
    if len(parts) != 4 or parts[0] != "tool":
        return key
    _, tool, kind, value = parts
    label = LABELS.get(kind, kind)
    if value and value != "*":
        return "%s — %s" % (label, value)
    return "%s — %s" % (label, tool)


__all__ = [
    "allowed_now",
    "available_scopes",
    "describe",
    "find_paths",
    "find_urls",
    "remember",
    "scope_key",
]
