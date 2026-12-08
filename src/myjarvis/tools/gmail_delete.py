"""Gmail delete tool — moves an IMAP email to Trash (recoverable)."""

from __future__ import annotations

from typing import Any

from myjarvis.core.registry import ConnectorRegistry, ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec


@ToolRegistry.register("gmail_delete")
class GmailDeleteTool(BaseTool):
    """Move a Gmail IMAP message to Trash."""

    tool_id = "gmail_delete"
    is_local = True

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="gmail_delete",
            description=(
                "Move an email to Trash via IMAP (recoverable, not a permanent "
                "wipe). Use the 'uid' and the account from a digest_collect or "
                "knowledge_search result (the 'uid=' field and the mail's "
                "source/account id). Works for every connected IMAP account, "
                "not just Gmail. Account defaults to 'gmail_imap'."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "uid": {
                        "type": "string",
                        "description": "IMAP UID of the message to move to Trash.",
                    },
                    "account": {
                        "type": "string",
                        "description": (
                            "Connector ID of the account that holds the mail: "
                            "'gmail_imap' (default), 'gmail_imap_2', 'imap', "
                            "'imap_2' … 'imap_5', or 'outlook'. Use the source id "
                            "shown with the mail, never a guess."
                        ),
                        "default": "gmail_imap",
                    },
                },
                "required": ["uid"],
            },
            category="communication",
            timeout_seconds=30.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        import myjarvis.connectors  # noqa: F401

        uid = str(params.get("uid", "")).strip()
        account = str(params.get("account", "gmail_imap")).strip() or "gmail_imap"

        if not uid:
            return ToolResult(
                tool_name="gmail_delete",
                content="No UID provided.",
                success=False,
            )

        if not ConnectorRegistry.contains(account):
            return ToolResult(
                tool_name="gmail_delete",
                content=f"Connector '{account}' not available.",
                success=False,
            )

        connector_cls = ConnectorRegistry.get(account)
        connector = connector_cls()
        if not connector.is_connected():
            return ToolResult(
                tool_name="gmail_delete",
                content=f"Connector '{account}' not connected.",
                success=False,
            )

        try:
            ok = connector.trash(uid)
        except Exception as exc:
            return ToolResult(
                tool_name="gmail_delete",
                content=f"Error moving message to Trash: {exc}",
                success=False,
            )

        if ok:
            return ToolResult(
                tool_name="gmail_delete",
                content=f"Moved message uid={uid} to Trash.",
                success=True,
            )
        return ToolResult(
            tool_name="gmail_delete",
            content=f"Failed to move message uid={uid} to Trash.",
            success=False,
        )
