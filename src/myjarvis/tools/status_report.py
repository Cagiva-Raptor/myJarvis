"""status_report — operational status report (mail triage + Proxmox health).

Answers the recurring "geef me een statusrapport" request deterministically:
it catalogues unread mail (category, priority, whether an answer is still
expected) and checks every Proxmox node and guest.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, List

from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

_PENDING_REPLY_LIMIT = 8


def collect_mail() -> Dict[str, Any]:
    """Catalogue every mailbox (unread count, category, priority, replies).

    The background scanner keeps the catalogue warm, so a fresh one is reused
    and only a stale catalogue triggers a live IMAP scan.
    """
    from myjarvis import mail_intel

    cached = mail_intel.recent_summary()
    if cached is not None:
        return cached
    return mail_intel.scan_all(wait=True)


def format_mail(summary: Dict[str, Any]) -> str:
    """Format the mail section: unread per account plus what needs an answer."""
    accounts = summary.get("accounts") or []
    if not accounts:
        return "Mail: geen IMAP/Gmail-accounts geconfigureerd."

    total = sum(int(account.get("unread", 0)) for account in accounts)
    shown_accounts = [
        a for a in accounts
        if a.get("error") or int(a.get("unread", 0)) > 0
    ]
    lines = [f"Mail — {total} ongelezen over {len(accounts)} accounts:"]
    for account in sorted(
        shown_accounts, key=lambda a: (-int(a.get("unread", 0)), a["account"])
    ):
        label = account.get("email") or account["account"]
        if account.get("error"):
            lines.append(f"- {label}: controle mislukt ({account['error']})")
            continue
        items = account.get("items") or []
        counts: Dict[str, int] = {}
        for item in items:
            category = item.get("category") or "overig"
            counts[category] = counts.get(category, 0) + 1
        detail = ", ".join(f"{name} {count}" for name, count in sorted(counts.items()))
        line = f"- {label}: {account.get('unread', 0)} ongelezen"
        if detail:
            line += f" ({detail})"
        lines.append(line)

    # The per-mail type (category) and UID are stored in the local catalogue
    # (mail_items); Jarvis reads them there to act on a mail. They are not
    # shown in this user-facing overview.

    pending = [
        item
        for account in accounts
        for item in (account.get("items") or [])
        if item.get("reply_expected") and item.get("reply_state") != "replied"
    ]
    pending.sort(
        key=lambda item: (
            {"hoog": 0, "normaal": 1, "laag": 2}.get(item.get("priority", ""), 3),
            -(item.get("date_ts") or 0.0),
        )
    )
    if pending:
        lines.append(f"Nog te beantwoorden ({len(pending)}):")
        for item in pending[:_PENDING_REPLY_LIMIT]:
            sender = (item.get("sender") or "").split("<")[0].strip()
            line = (
                f"- [{item.get('priority', '?')}] "
                f"\"{item.get('subject') or '(geen onderwerp)'}\" "
                f"van {sender or item.get('sender_addr', '?')}"
            )
            if item.get("date"):
                line += f" ({item['date']})"
            lines.append(line)
    else:
        lines.append("Nog te beantwoorden: niets gevonden.")

    ads = [
        item
        for account in accounts
        for item in (account.get("items") or [])
        if item.get("category") == "reclame"
    ]
    if ads:
        lines.append(
            f"Reclame: {len(ads)} mails; uitschrijven kan alleen via een "
            "betrouwbare link in de mail."
        )
    return "\n".join(lines)


def _fmt_pct(value: Any) -> str:
    return f"{value:.0f}%" if isinstance(value, (int, float)) else "?"


def _fmt_load(loadavg: Any) -> str:
    """Proxmox returns loadavg as strings, so format defensively."""
    if not loadavg:
        return "?"
    try:
        return f"{float(loadavg[0]):.2f}"
    except (TypeError, ValueError):
        return str(loadavg[0])


def format_proxmox(snapshot: Dict[str, Any]) -> tuple[str, List[str]]:
    """Return the Proxmox section plus a list of attention points."""
    nodes = snapshot.get("nodes") or []
    guests = snapshot.get("guests") or []
    if not nodes:
        return "Proxmox: geen nodes gevonden.", ["Proxmox: geen nodes teruggekregen."]

    attention: List[str] = []
    lines = ["Proxmox:"]
    for node in nodes:
        name = node.get("node", "?")
        if node.get("status") != "online":
            lines.append(f"- {name}: {node.get('status', 'onbekend')}")
            attention.append(f"Node {name} is niet online ({node.get('status')}).")
            continue
        cpus = node.get("cpus")
        loadavg = node.get("loadavg") or []
        load_txt = _fmt_load(loadavg)
        parts = [
            f"CPU {_fmt_pct(node.get('cpu_pct'))}",
            f"RAM {_fmt_pct(node.get('mem_pct'))}",
            f"schijf {_fmt_pct(node.get('disk_pct'))}",
            f"load {load_txt}" + (f"/{cpus} cores" if cpus else ""),
        ]
        node_guests = [g for g in guests if g.get("node") == name]
        running = sum(1 for g in node_guests if g.get("status") == "running")
        lines.append(
            f"- {name}: online, "
            + ", ".join(parts)
            + f", {running}/{len(node_guests)} guests actief"
        )
        if isinstance(node.get("disk_pct"), (int, float)) and node["disk_pct"] >= 85:
            attention.append(
                f"Node {name}: schijf bijna vol ({_fmt_pct(node['disk_pct'])})."
            )
        if loadavg and cpus:
            try:
                if float(loadavg[0]) / float(cpus) > 1:
                    attention.append(
                        f"Node {name}: hoge load ({load_txt} op {cpus} cores)."
                    )
            except (TypeError, ValueError, ZeroDivisionError):
                pass

    stopped = [g for g in guests if g.get("status") != "running"]
    active = len(guests) - len(stopped)
    lines.append(f"Guests: {active}/{len(guests)} draaien.")
    for guest in sorted(
        stopped, key=lambda g: (g.get("node") or "", g.get("vmid") or 0)
    ):
        lines.append(
            f"- gestopt: {guest.get('type', 'vm')} {guest.get('vmid')} "
            f"({guest.get('name') or 'naamloos'}) op {guest.get('node')}"
        )
    return "\n".join(lines), attention


@ToolRegistry.register("status_report")
class StatusReportTool(BaseTool):
    """Operational status report: unread mail plus Proxmox node/guest health."""

    tool_id = "status_report"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="status_report",
            description=(
                "Genereer een operationeel statusrapport voor de gebruiker: "
                "catalogiseert de ongelezen e-mail per account (categorie, "
                "prioriteit, of er een antwoord verwacht wordt en of dat al "
                "verstuurd is) en controleert alle Proxmox-nodes met hun VM's "
                "en LXC-containers (online/gestopt, CPU, RAM, schijf, load). "
                "Gebruik deze tool zodra de gebruiker om een statusrapport, "
                "status rapport, statusupdate of dagelijkse check vraagt."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "include_email": {
                        "type": "boolean",
                        "description": "E-mailtriage meenemen (default true).",
                        "default": True,
                    },
                    "include_proxmox": {
                        "type": "boolean",
                        "description": "Proxmox-nodes en guests meenemen (default true).",
                        "default": True,
                    },
                },
            },
            category="operations",
            timeout_seconds=300.0,
        )

    def execute(self, **params: Any) -> ToolResult:
        include_email = bool(params.get("include_email", True))
        include_proxmox = bool(params.get("include_proxmox", True))

        sections: List[str] = [
            f"STATUSRAPPORT — {datetime.now().strftime('%a %d %b %Y %H:%M')}"
        ]
        attention: List[str] = []
        errors: List[str] = []

        if include_email:
            summary: Dict[str, Any] = {"accounts": []}
            try:
                summary = collect_mail()
            except Exception as exc:  # noqa: BLE001
                errors.append(f"mailcontrole mislukt: {exc}")
            sections.append(format_mail(summary))
            for account in summary.get("accounts", []):
                if account.get("error"):
                    attention.append(
                        f"Mail {account.get('email') or account['account']}: "
                        f"controle mislukt ({account['error']})."
                    )

        if include_proxmox:
            try:
                from myjarvis.connectors.proxmox import ProxmoxConnector

                connector = ProxmoxConnector()
                if not connector.is_connected():
                    raise RuntimeError("Proxmox is niet geconfigureerd.")
                proxmox_text, proxmox_attention = format_proxmox(
                    connector.health_snapshot()
                )
                sections.append(proxmox_text)
                attention.extend(proxmox_attention)
            except Exception as exc:  # noqa: BLE001
                sections.append(f"Proxmox: controle mislukt ({exc}).")
                attention.append(f"Proxmox-controle mislukt: {exc}")

        if attention:
            sections.append(
                "Aandachtspunten:\n" + "\n".join(f"- {a}" for a in attention)
            )
        else:
            sections.append("Aandachtspunten: geen.")

        content = "\n\n".join(sections)
        if errors:
            content += "\n\nFouten: " + "; ".join(errors)
        return ToolResult(
            tool_name=self.tool_id,
            content=content,
            success=not errors,
            metadata={"attention_count": len(attention)},
        )


__all__ = ["StatusReportTool", "collect_mail", "format_mail", "format_proxmox"]
