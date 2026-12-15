"""mail_list — list mail with UID, account, category, subject, sender.

Gives the agent (and the user) a reliable source of IMAP UIDs and the
catalogued category, so actions (archive / mark-read) can be based on the
real catalogue instead of hallucinated UIDs.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


@ToolRegistry.register("mail_list")
class MailListTool(BaseTool):
    """List mail with UID, account, category, subject and sender."""

    tool_id = "mail_list"
    is_local = True

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="mail_list",
            description=(
                "Haal de gecatalogiseerde mail op met UID, account, "
                "categorie, onderwerp, afzender en prioriteit. Standaard alleen "
                "ongelezen mail. Geef 'query' om in alle mail te zoeken (ook "
                "gelezen mail), bijv. op afzender of onderwerp; dat is de manier "
                "om de UID van een specifieke mail te vinden. Gebruik deze tool "
                "wanneer je UID's of het type (categorie) van mails nodig hebt, "
                "bijv. om 'alle nieuwsbrieven' te archiveren of als gelezen te "
                "markeren. Gebruik nooit verzonnen UID's."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": (
                            "Optioneel: zoektekst in onderwerp, afzender en "
                            "afzenderadres. Zoekt ook in gelezen mail."
                        ),
                        "default": "",
                    },
                    "include_read": {
                        "type": "boolean",
                        "description": (
                            "Optioneel: neem ook gelezen mail mee "
                            "(default false; met 'query' altijd aan)."
                        ),
                        "default": False,
                    },
                    "category": {
                        "type": "string",
                        "description": (
                            "Optioneel: filter op categorie "
                            "(reclame, nieuwsbrief, notificatie, factuur, persoonlijk)."
                        ),
                    },
                    "account": {
                        "type": "string",
                        "description": (
                            "Optioneel: filter op account-id "
                            "('gmail_imap', 'gmail_imap_2', 'imap', ...)."
                        ),
                    },
                    "refresh": {
                        "type": "boolean",
                        "description": "Forceer een verse scan van alle mailboxen (default false).",
                        "default": False,
                    },
                },
            },
            category="communication",
            timeout_seconds=60.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        from myjarvis import mail_intel

        category_filter: Optional[str] = (params.get("category") or "").strip() or None
        account_filter: Optional[str] = (params.get("account") or "").strip() or None
        query = (params.get("query") or "").strip()
        include_read = bool(params.get("include_read")) or bool(query)

        if params.get("refresh"):
            mail_intel.invalidate_cache()
        if params.get("refresh") or mail_intel.recent_summary() is None:
            mail_intel.scan_all(wait=True)
        snapshot = mail_intel.mailbox_snapshot(query=query, include_read=include_read)

        lines: List[str] = []
        total = 0
        for account in snapshot.get("accounts", []):
            acc_id = account.get("id", "")
            if account_filter and acc_id != account_filter:
                continue
            email = account.get("email") or acc_id
            for item in account.get("items", []) or []:
                cat = item.get("category") or "overig"
                if category_filter and cat != category_filter:
                    continue
                total += 1
                uid = item.get("uid", "")
                subject = (item.get("subject") or "(geen onderwerp)").replace("\n", " ").strip()
                sender = (item.get("sender_addr") or item.get("sender") or "?")
                prio = item.get("priority", "")
                lines.append(
                    f"[{acc_id}] uid={uid} | {cat} | {prio} | "
                    f"\"{subject}\" | {sender} | {email}"
                )

        if not lines:
            return ToolResult(
                tool_name="mail_list",
                content=(
                    "Geen mail gevonden voor de opgegeven filters."
                    + (f" (zoektekst: {query!r})" if query else "")
                ),
                success=True,
                metadata={"count": 0},
            )

        label = "Mail (incl. gelezen)" if include_read else "Ongelezen mail"
        header = f"{label} ({total}):"
        return ToolResult(
            tool_name="mail_list",
            content=header + "\n" + "\n".join(lines),
            success=True,
            metadata={"count": total},
        )


__all__ = ["MailListTool"]
