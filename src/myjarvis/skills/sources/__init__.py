"""Skill source resolvers — Hermes, OpenClaw, generic GitHub."""

from myjarvis.skills.sources.base import ResolvedSkill, SourceResolver
from myjarvis.skills.sources.github import GitHubResolver
from myjarvis.skills.sources.hermes import HERMES_REPO_URL, HermesResolver
from myjarvis.skills.sources.openclaw import OPENCLAW_REPO_URL, OpenClawResolver

__all__ = [
    "GitHubResolver",
    "HERMES_REPO_URL",
    "HermesResolver",
    "OPENCLAW_REPO_URL",
    "OpenClawResolver",
    "ResolvedSkill",
    "SourceResolver",
]
