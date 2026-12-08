"""Data source connectors for Deep Research."""

from myjarvis.connectors._stubs import (
    Attachment,
    BaseConnector,
    Document,
    SyncStatus,
)
from myjarvis.connectors.store import KnowledgeStore

__all__ = ["Attachment", "BaseConnector", "Document", "KnowledgeStore", "SyncStatus"]

# Auto-register built-in connectors
import myjarvis.connectors.obsidian  # noqa: F401

try:
    import myjarvis.connectors.gmail  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.gmail_imap  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.gdrive  # noqa: F401
except ImportError:
    pass  # httpx may not be installed

try:
    import myjarvis.connectors.notion  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.granola  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.gcontacts  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.imessage  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.apple_notes  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.apple_music  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.apple_contacts  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.apple_calendar  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.slack_connector  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.outlook  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.imap  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.gcalendar  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.dropbox  # noqa: F401
except ImportError:
    pass  # httpx may not be installed

try:
    import myjarvis.connectors.whatsapp  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.oura  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.apple_health  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.strava  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.spotify  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.google_tasks  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.weather  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.github_notifications  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.hackernews  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.news_rss  # noqa: F401
except ImportError:
    pass

try:
    import myjarvis.connectors.proxmox  # noqa: F401
except ImportError:
    pass
