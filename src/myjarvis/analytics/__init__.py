"""External anonymous usage analytics.

Sends anonymized events to PostHog so the myJarvis team can measure
setup success, retention, feature usage, and churn — without ever
collecting chat content, prompts, file paths, emails, IPs, or hardware
identifiers.

Distinct from :mod:`myjarvis.telemetry`, which stores local FLOPs and
energy metrics in a SQLite DB and never leaves the machine.

Disable: set ``[analytics] enabled = false`` in ``~/.myjarvis/config.toml``.
"""

from myjarvis.analytics.aggregator import SessionAggregator
from myjarvis.analytics.bridge import EventBridge
from myjarvis.analytics.client import AnalyticsClient
from myjarvis.analytics.identity import (
    get_or_create_anon_id,
    is_analytics_enabled,
    reset_anon_id,
)
from myjarvis.analytics.redaction import hash_id, redact

__all__ = [
    "AnalyticsClient",
    "EventBridge",
    "SessionAggregator",
    "get_or_create_anon_id",
    "is_analytics_enabled",
    "reset_anon_id",
    "redact",
    "hash_id",
]
