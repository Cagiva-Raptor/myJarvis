"""email_read_attachment — read the files attached to an email.

The mail sync stores only the text body. This tool fetches the raw message by
IMAP UID and turns each attachment into text, so Jarvis can summarise a
spreadsheet or read a document without the user saving it first.
"""

from __future__ import annotations

import io
import zipfile
from typing import Any, Dict, List
from xml.etree import ElementTree as ET

from myjarvis.core.registry import ConnectorRegistry, ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

MAX_CHARS_DEFAULT = 12000

_SPREADSHEET = {
    "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
}
_WORD = {"http://schemas.openxmlformats.org/wordprocessingml/2006/main"}


def _read_shared_strings(zf: zipfile.ZipFile) -> List[str]:
    if "xl/sharedStrings.xml" not in zf.namelist():
        return []
    root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
    out: List[str] = []
    for si in root.iter():
        if si.tag.endswith("}si"):
            out.append("".join(node.text or "" for node in si.iter() if node.tag.endswith("}t")))
    return out


def _xlsx_text(data: bytes, max_chars: int) -> str:
    zf = zipfile.ZipFile(io.BytesIO(data))
    shared = _read_shared_strings(zf)
    sheets = sorted(name for name in zf.namelist() if name.startswith("xl/worksheets/") and name.endswith(".xml"))
    lines: List[str] = []
    for index, name in enumerate(sheets, start=1):
        lines.append(f"--- Sheet {index} ({name.rsplit('/', 1)[-1]}) ---")
        root = ET.fromstring(zf.read(name))
        for row in root.iter():
            if not row.tag.endswith("}row"):
                continue
            cells: List[str] = []
            for cell in row:
                if not cell.tag.endswith("}c"):
                    continue
                kind = cell.get("t", "")
                value = ""
                for child in cell:
                    if child.tag.endswith("}v") and child.text is not None:
                        value = child.text
                    elif child.tag.endswith("}is"):
                        value = "".join(n.text or "" for n in child.iter() if n.tag.endswith("}t"))
                if kind == "s" and value.isdigit():
                    idx = int(value)
                    value = shared[idx] if 0 <= idx < len(shared) else ""
                cells.append(value.strip())
            if any(cells):
                lines.append(" | ".join(cells))
            if sum(len(line) + 1 for line in lines) >= max_chars:
                break
        if sum(len(line) + 1 for line in lines) >= max_chars:
            break
    return "\n".join(lines)


def _docx_text(data: bytes, max_chars: int) -> str:
    zf = zipfile.ZipFile(io.BytesIO(data))
    root = ET.fromstring(zf.read("word/document.xml"))
    chunks: List[str] = []
    for para in root.iter():
        if not para.tag.endswith("}p"):
            continue
        text = "".join(node.text or "" for node in para.iter() if node.tag.endswith("}t"))
        if text.strip():
            chunks.append(text.strip())
        if sum(len(c) + 1 for c in chunks) >= max_chars:
            break
    return "\n".join(chunks)


def _plain_text(data: bytes, max_chars: int) -> str:
    for encoding in ("utf-8", "latin-1"):
        try:
            return data.decode(encoding)[:max_chars]
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")[:max_chars]


def _pdf_text(data: bytes, max_chars: int) -> str:
    try:
        import pdfplumber  # type: ignore
    except ImportError as exc:  # pragma: no cover - optional extra
        raise ValueError("PDF text needs the 'pdf' extra (pdfplumber)") from exc
    parts: List[str] = []
    total = 0
    with pdfplumber.open(io.BytesIO(data)) as pdf:
        for page in pdf.pages:
            text = page.extract_text() or ""
            if text:
                parts.append(text)
                total += len(text)
            if total >= max_chars:
                break
    return "\n".join(parts)


def attachment_text(filename: str, data: bytes, max_chars: int) -> str:
    """Turn attachment bytes into text, or raise ValueError for this type."""
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    if ext in {"xlsx", "xlsm", "xltx"}:
        return _xlsx_text(data, max_chars)
    if ext == "docx":
        return _docx_text(data, max_chars)
    if ext == "pdf":
        return _pdf_text(data, max_chars)
    if ext in {
        "txt", "md", "csv", "tsv", "json", "yaml", "yml", "toml", "ini", "cfg",
        "log", "xml", "html", "htm", "tsv",
    }:
        return _plain_text(data, max_chars)
    raise ValueError(f"Unsupported file type: .{ext or '?'}")


@ToolRegistry.register("email_read_attachment")
class EmailReadAttachmentTool(BaseTool):
    """Read and summarise the attachments of one email."""

    tool_id = "email_read_attachment"
    is_local = True

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="email_read_attachment",
            description=(
                "Read the files attached to an email (xlsx, csv, docx, pdf, txt "
                "and similar). Use this when the user asks what an attachment "
                "contains or wants a summary of it. Take the 'uid' and the "
                "'account' from mail_list, digest_collect or knowledge_search. "
                "The mail body itself is already indexed; this tool is only for "
                "the attached files."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "uid": {
                        "type": "string",
                        "description": "IMAP UID of the message that holds the attachment.",
                    },
                    "account": {
                        "type": "string",
                        "description": (
                            "Connector ID of the account: 'gmail_imap', "
                            "'gmail_imap_2', 'imap', 'imap_2' … 'outlook'. "
                            "Defaults to 'gmail_imap'."
                        ),
                        "default": "gmail_imap",
                    },
                    "filename": {
                        "type": "string",
                        "description": "Optional: only read the attachment with this name.",
                        "default": "",
                    },
                    "max_chars": {
                        "type": "integer",
                        "description": "Upper limit on the returned text length.",
                        "default": MAX_CHARS_DEFAULT,
                    },
                    "list_only": {
                        "type": "boolean",
                        "description": "Only list the attachments, do not extract text.",
                        "default": False,
                    },
                },
                "required": ["uid"],
            },
            category="communication",
            timeout_seconds=60.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        import myjarvis.connectors  # noqa: F401

        uid = str(params.get("uid", "")).strip()
        account = str(params.get("account", "")).strip() or "gmail_imap"
        wanted = str(params.get("filename", "")).strip().lower()
        list_only = bool(params.get("list_only", False))
        try:
            max_chars = int(params.get("max_chars", MAX_CHARS_DEFAULT))
        except (TypeError, ValueError):
            max_chars = MAX_CHARS_DEFAULT
        max_chars = max(500, min(max_chars, 60000))

        if not uid:
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content="An IMAP 'uid' is required. Get it from mail_list or a search result.",
            )
        if not ConnectorRegistry.contains(account):
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=f"Account '{account}' is not a registered connector.",
            )

        connector = ConnectorRegistry.get(account)()
        if not connector.is_connected():
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=f"Account '{account}' is not connected.",
            )
        if not hasattr(connector, "fetch_message"):
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=f"Account '{account}' cannot fetch raw mail.",
            )

        try:
            message = connector.fetch_message(uid)
        except Exception as exc:  # noqa: BLE001
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=f"Could not fetch message uid={uid} from '{account}': {exc}",
            )

        subject = str(message.get("Subject", "") or "").strip()
        attachments: List[tuple[str, bytes]] = []
        for part in message.walk():
            filename = part.get_filename()
            if not filename:
                continue
            payload = part.get_payload(decode=True)
            if not isinstance(payload, bytes) or not payload:
                continue
            attachments.append((filename, payload))

        if not attachments:
            return ToolResult(
                tool_name=self.spec.name,
                success=True,
                content=f'No attachments in the mail "{subject}" (uid={uid}).',
                metadata={"count": 0},
            )

        listing = ", ".join(f"{name} ({len(data)} bytes)" for name, data in attachments)
        if list_only:
            return ToolResult(
                tool_name=self.spec.name,
                success=True,
                content=f'Attachments of "{subject}": {listing}',
                metadata={"count": len(attachments), "attachments": [n for n, _ in attachments]},
            )

        sections: List[str] = []
        problems: List[str] = []
        for name, data in attachments:
            if wanted and name.lower() != wanted:
                continue
            try:
                text = attachment_text(name, data, max_chars)
            except ValueError as exc:
                problems.append(f"{name}: {exc}")
                continue
            except Exception as exc:  # noqa: BLE001 - a broken file must not fail the tool
                problems.append(f"{name}: could not read ({exc})")
                continue
            if not text.strip():
                problems.append(f"{name}: no readable text")
                continue
            if len(text) > max_chars:
                text = text[:max_chars] + "\n… (cut off)"
            sections.append(f"--- {name} ---\n{text}")

        if not sections:
            return ToolResult(
                tool_name=self.spec.name,
                success=False,
                content=(
                    f'Could not read the attachments of "{subject}". '
                    + ("; ".join(problems) if problems else "No matching file.")
                ),
                metadata={"count": 0},
            )

        body = "\n\n".join(sections)
        if problems:
            body += "\n\nSkipped: " + "; ".join(problems)
        return ToolResult(
            tool_name=self.spec.name,
            success=True,
            content=f'Attachments of "{subject}" (uid={uid}):\n\n{body}',
            metadata={
                "count": len(sections),
                "attachments": [n for n, _ in attachments],
            },
        )


__all__ = ["EmailReadAttachmentTool", "attachment_text"]
