"""mail_read — read the full text body of one catalogued email.

Pairs with mail_list: mail_list gives UID + account + category; mail_read
fetches the actual message body (and headers) so Jarvis can answer questions
about a specific mail instead of only listing metadata.
"""

from __future__ import annotations

from typing import Any

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

MAX_CHARS_DEFAULT = 12000


@ToolRegistry.register("mail_read")
class MailReadTool(BaseTool):
    """Read the full text body of one catalogued email."""

    tool_id = "mail_read"
    is_local = True

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="mail_read",
            description=(
                "Lees de volledige tekst van één mail (headers + body) op basis "
                "van 'uid' en 'account' uit mail_list, digest_collect of "
                "knowledge_search. Gebruik dit wanneer de gebruiker vraagt wat "
                "een mail inhoudt, of wanneer je details (bedrag, datum, link, "
                "code) uit een mail nodig hebt. De mail-body is niet altijd "
                "volledig in de kennisbank geïndexeerd; met deze tool haal je "
                "hem live op."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "uid": {
                        "type": "string",
                        "description": "IMAP UID van de mail (uit mail_list).",
                    },
                    "account": {
                        "type": "string",
                        "description": (
                            "Connector-id van het account: 'gmail_imap', "
                            "'gmail_imap_2', 'imap', 'imap_2' … "
                            "Defaults to 'gmail_imap'."
                        ),
                        "default": "gmail_imap",
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Maximale lengte van de teruggegeven tekst.",
                        "default": MAX_CHARS_DEFAULT,
                    },
                },
                "required": ["uid"],
            },
            category="communication",
            timeout_seconds=60.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        from myjarvis import mail_intel

        uid = str(params.get("uid", "")).strip()
        account = str(params.get("account", "")).strip() or "gmail_imap"
        try:
            max_chars = int(params.get("max_chars", MAX_CHARS_DEFAULT))
        except (TypeError, ValueError):
            max_chars = MAX_CHARS_DEFAULT
        max_chars = max(500, min(max_chars, 60000))

        if not uid:
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content="Een IMAP 'uid' is vereist. Haal hem op via mail_list.",
            )

        result = mail_intel.read_message(account, uid)
        if not result.get("ok"):
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=result.get("detail", "Kon de mail niet openen."),
            )

        message = result.get("message") or {}
        subject = str(message.get("subject", "") or "").strip()
        sender = str(message.get("from", "") or "").strip()
        to = str(message.get("to", "") or "").strip()
        date = str(message.get("date", "") or "").strip()
        body = str(message.get("body", "") or "").strip()

        if len(body) > max_chars:
            body = body[:max_chars] + "\n… (afgekapt)"

        lines = []
        if subject:
            lines.append(f"Onderwerp: {subject}")
        if sender:
            lines.append(f"Van: {sender}")
        if to:
            lines.append(f"Aan: {to}")
        if date:
            lines.append(f"Datum: {date}")
        lines.append("")
        lines.append(body or "(geen leesbare tekst)")

        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content="\n".join(lines),
            metadata={"uid": uid, "account": account},
        )


__all__ = ["MailReadTool"]