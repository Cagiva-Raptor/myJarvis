"""Gmail archive tool — moves an IMAP email to the Archive mailbox."""

from __future__ import annotations

from typing import Any, List

from myjarvis.core.registry import ConnectorRegistry, ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


@ToolRegistry.register("gmail_archive")
class GmailArchiveTool(BaseTool):
    """Move a Gmail IMAP message to the Archive mailbox."""

    tool_id = "gmail_archive"
    is_local = True

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="gmail_archive",
            description=(
                "Archive an email via IMAP (move it out of INBOX into the "
                "Archive/All Mail mailbox, recoverable). Use the 'uid' and the "
                "account from a digest_collect or knowledge_search result (the "
                "'uid=' field and the mail's source/account id). Works for every "
                "connected IMAP account, not just Gmail (incl. one.com, imap_2, "
                "...). Account defaults to 'gmail_imap' only when the UID cannot "
                "be found in the catalogue. "
                "Om alle mails van een categorie te archiveren (bijv. "
                "testflight), roep deze tool direct aan met category='...' "
                "(en optioneel account='...'); de tool haalt de lijst zelf op. "
                "Meld pas na een succesvol tool-resultaat dat de mails "
                "gearchiveerd zijn."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "uid": {
                        "type": "string",
                        "description": "IMAP UID of the message to archive. Omit when using 'category'.",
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
                            "Optioneel: archiveer alle ongelezen mails van deze "
                            "categorie (reclame, nieuwsbrief, notificatie, "
                            "factuur, persoonlijk). Dek alle accounts tenzij "
                            "'account' is opgegeven."
                        ),
                    },
                    "dry_run": {
                        "type": "boolean",
                        "description": "Toon alleen welke mails zouden worden gearchiveerd, zonder actie.",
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

        # Resolve a bare UID to its account from the catalogue so a one.com
        # (or any other IMAP) message is never archived against the wrong
        # mailbox just because the tool is historically called gmail_archive.
        if uid and not account:
            try:
                from myjarvis import mail_intel

                for candidate, _ in mail_intel.mail_accounts():
                    if mail_intel.get_item(candidate, uid) is not None:
                        account = candidate
                        break
            except Exception:  # noqa: BLE001 - fall back to legacy default below
                pass
        if uid and not account:
            account = "gmail_imap"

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
                    tool_name="gmail_archive",
                    content=f"Geen ongelezen mail van categorie '{category}' gevonden.",
                    success=True,
                    metadata={"count": 0},
                )
        elif uid:
            if not account:
                account = "gmail_imap"
            subject = ""
            cat = ""
            try:
                from myjarvis import mail_intel

                item = mail_intel.get_item(account, uid)
                if item:
                    subject = item.get("subject") or ""
                    cat = item.get("category") or ""
            except Exception:  # noqa: BLE001 - best effort only
                pass
            targets = [(account, uid, subject, cat)]
        else:
            return ToolResult(
                tool_name="gmail_archive",
                content="Geef een 'uid' of een 'category' op.",
                success=False,
            )

        def _label(subject: str, cat: str) -> str:
            return f"[{cat or 'mail'}] \"{subject or '(geen onderwerp)'}\""

        if dry_run:
            lines = [_label(subj, cat) for _, _, subj, cat in targets]
            return ToolResult(
                tool_name="gmail_archive",
                content=(
                    f"Dry run: {len(targets)} mails zouden worden gearchiveerd.\n"
                    + "\n".join(lines)
                ),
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
            if not hasattr(connector, "archive"):
                results.append(f"{label}: archiveren niet ondersteund")
                continue

            # Mark as read first so the message does not stay unread in the archive.
            if hasattr(connector, "mark_read"):
                try:
                    connector.mark_read(u)
                except Exception:  # noqa: BLE001 - best effort
                    pass

            try:
                ok = connector.archive(u)
            except Exception as exc:  # noqa: BLE001
                results.append(f"{label}: fout {exc}")
                continue
            if ok:
                ok_count += 1
                results.append(f"{label}: gearchiveerd")
                # Keep the catalogue in step so archived mail stops showing
                # up in mail_list / mailbox_snapshot.
                try:
                    from myjarvis import mail_intel

                    mail_intel._mark_state(acc, u, "archived")
                except Exception:  # noqa: BLE001 - best effort
                    pass
            else:
                results.append(f"{label}: mislukt")

        from myjarvis import mail_intel

        mail_intel.invalidate_cache()

        return ToolResult(
            tool_name="gmail_archive",
            content=f"{ok_count}/{len(targets)} gearchiveerd.\n" + "\n".join(results),
            success=ok_count > 0,
            metadata={"count": ok_count, "total": len(targets)},
        )
