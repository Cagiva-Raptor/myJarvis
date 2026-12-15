"""Archive falls back to a folder under INBOX on servers like one.com."""

from __future__ import annotations

from myjarvis.connectors.gmail_imap import GmailIMAPConnector as IMAPConnector


class _FakeIMAP:
    """Minimal IMAP stub: one.com-style folders and a strict CREATE."""

    def __init__(self) -> None:
        self.created: list[str] = []
        self.copied: list[str] = []

    def list(self):
        rows = [
            b'(\\HasChildren) "." "INBOX"',
            b'(\\HasNoChildren \\UnMarked) "." "INBOX.Trash"',
            b'(\\HasNoChildren \\UnMarked) "." "INBOX.Sent"',
            b'(\\HasNoChildren \\Junk) "." "INBOX.Spam"',
        ]
        return "OK", rows

    def create(self, name: str):
        # The server only accepts folders below INBOX.
        if name == '"INBOX.Archive"':
            self.created.append(name)
            return "OK", [b"Create completed"]
        return "NO", [b"Mailbox name not allowed"]

    def uid(self, command, *args):
        if command == "COPY":
            self.copied.append(args[0].decode())
        return "OK", [b"OK"]


def _connector(imap: _FakeIMAP) -> IMAPConnector:
    connector = object.__new__(IMAPConnector)
    connector._open_imap_rw = lambda: imap  # type: ignore[method-assign]
    return connector


def test_archive_creates_child_of_inbox_when_top_level_is_refused():
    imap = _FakeIMAP()
    connector = _connector(imap)

    assert connector.archive("42") is True
    assert imap.created == ['"INBOX.Archive"']
    assert imap.copied == ["42"]
