"""Gmail mark-as-read tool — marks an IMAP email as read (\\Seen)."""

from __future__ import annotations

from typing import Any, List

from myjarvis.core.registry import ConnectorRegistry, ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


@ToolRegistry.register("gmail_mark_read")
class GmailMarkReadTool(BaseTool):
    """Mark a Gmail IMAP message as read."""

    tool_id = "gmail_mark_read"
    is_local = True

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="gmail_mark_read",
            description=(
                "Mark an email as read (\\Seen flag) via IMAP. Use the 'uid' and "
                "the account from a digest_collect or knowledge_search result "
                "(the 'uid=' field and the mail's source/account id). Works for "
                "every connected IMAP account, not just Gmail. Account defaults "
                "to 'gmail_imap'."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "uid": {
                        "type": "string",
                        "description": "IMAP UID of the message to mark as read. Omit when using 'category'.",
                    },
                    "account": {
                        "type": "string",
                        "description": (
                            "Connector ID of the account that holds the mail: "
                            "'gmail_imap', 'gmail_imap_2', 'imap', "
                            "'imap_2' … 'imap_5', or 'outlook'. Leeg laten om "
                            "alle accounts te dekken (bij gebruik van 'category')."
                        ),
                        "default": "",
                    },
                    "category": {
                        "type": "string",
                        "description": (
                            "Optioneel: markeer alle ongelezen mails van deze "
                            "categorie als gelezen (reclame, nieuwsbrief, "
                            "notificatie, factuur, persoonlijk). Dek alle "
                            "accounts tenzij 'account' is opgegeven."
                        ),
                    },
                    "dry_run": {
                        "type": "boolean",
                        "description": "Toon alleen welke mails zouden worden gemarkeerd, zonder actie.",
                        "default": False,
                    },
                },
                "required": [],
            },
            category="communication",
            timeout_seconds=30.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        import myjarvis.connectors  # noqa: F401

        uid = str(params.get("uid", "")).strip()
        account = str(params.get("account", "")).strip()
        category = str(params.get("category", "")).strip()
        dry_run = bool(params.get("dry_run", False))

        # Each target keeps the UID internally so the action can run, but the
        # output shows type + subject only: the user never sees UIDs.
        targets: List[tuple] = []
        if category:
            from myjarvis import mail_intel

            # Force a fresh scan so the catalogue is not stale.
            summary = mail_intel.scan_all(wait=True)
            for acc in summary.get("accounts", []):
                acc_id = acc.get("account", "")
                if account and acc_id != account:
                    continue
                for item in acc.get("items", []) or []:
                    if (item.get("category") or "") == category:
                        subject = (item.get("subject") or "")
                        # Strip line breaks: a wrapped subject must stay on one line.
                        subject = " ".join(subject.replace("\r", " ").split())
                        targets.append(
                            (acc_id, str(item.get("uid", "")), subject, category)
                        )
            if not targets:
                return ToolResult(
                    tool_name="gmail_mark_read",
                    content=f"Geen ongelezen mail van categorie '{category}' gevonden.",
                    success=True,
                    metadata={"count": 0},
                )
        elif uid:
            if not account:
                account = "gmail_imap"
            targets = [(account, uid, "", "")]
        else:
            return ToolResult(
                tool_name="gmail_mark_read",
                content="Geef een 'uid' of een 'category' op.",
                success=False,
            )

        def _label(subject: str, cat: str) -> str:
            return f"[{cat or 'mail'}] \"{subject or '(geen onderwerp)'}\""

        if dry_run:
            lines = [_label(subj, cat) for _, _, subj, cat in targets]
            return ToolResult(
                tool_name="gmail_mark_read",
                content=f"Dry run: {len(targets)} mails zouden worden gemarkeerd.\n" + "\n".join(lines),
                success=True,
                metadata={"count": 0, "total": len(targets), "dry_run": True},
            )

        results: List[str] = []
        ok_count = 0
        for acc, u, subj, cat in targets:
            label = _label(subj, cat)
            if not ConnectorRegistry.contains(acc):
                results.append(f"{label}: account niet verbonden")
                continue
            connector_cls = ConnectorRegistry.get(acc)
            connector = connector_cls()
            if not connector.is_connected():
                results.append(f"{label}: niet verbonden")
                continue
            if not hasattr(connector, "mark_read"):
                results.append(f"{label}: mark_read niet ondersteund")
                continue
            try:
                ok = connector.mark_read(u)
            except Exception as exc:  # noqa: BLE001
                results.append(f"{label}: fout {exc}")
                continue
            if ok:
                ok_count += 1
                results.append(f"{label}: als gelezen gemarkeerd")
            else:
                results.append(f"{label}: mislukt")

        from myjarvis import mail_intel

        mail_intel.invalidate_cache()

        return ToolResult(
            tool_name="gmail_mark_read",
            content=f"{ok_count}/{len(targets)} gemarkeerd als gelezen.\n" + "\n".join(results),
            success=ok_count > 0,
            metadata={"count": ok_count, "total": len(targets)},
        )
