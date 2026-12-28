"""Encrypted secret store (ITACHI / JARVIS_Desktop_AI-inspired).

Secrets are stored in the Fernet-encrypted vault (``~/.myjarvis/vault.enc``),
the same store used by ``jarvis vault``.  The model never receives the
plaintext value back after it is stored; only a confirmation is returned.

Two tools are registered:

* ``secret_store`` — save a secret under a name.
* ``secret_list`` — list stored secret names (never values).

A helper ``intercept_secret`` is provided for pre-model interception of
phrases like "remember my Wi-Fi password is ...".  It returns a short
confirmation string when it handled the input, or ``None`` when the input
did not look like a secret statement.
"""

from __future__ import annotations

import json
from typing import Any

from cryptography.fernet import Fernet

from myjarvis.core.config import DEFAULT_CONFIG_DIR
from myjarvis.core.registry import ToolRegistry
from myjarvis.core.types import ToolResult
from myjarvis.tools._stubs import BaseTool, ToolSpec

_VAULT_FILE = DEFAULT_CONFIG_DIR / "vault.enc"
_VAULT_KEY_FILE = DEFAULT_CONFIG_DIR / ".vault_key"


def _get_or_create_key() -> bytes:
    DEFAULT_CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    if _VAULT_KEY_FILE.exists():
        return _VAULT_KEY_FILE.read_bytes().strip()
    key = Fernet.generate_key()
    _VAULT_KEY_FILE.write_bytes(key)
    try:
        _VAULT_KEY_FILE.chmod(0o600)
    except OSError:
        pass
    return key


def _load_vault() -> dict:
    if not _VAULT_FILE.exists():
        return {}
    try:
        key = _get_or_create_key()
        f = Fernet(key)
        decrypted = f.decrypt(_VAULT_FILE.read_bytes())
        data = json.loads(decrypted.decode())
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_vault(data: dict) -> None:
    key = _get_or_create_key()
    f = Fernet(key)
    plaintext = json.dumps(data).encode()
    encrypted = f.encrypt(plaintext)
    DEFAULT_CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    _VAULT_FILE.write_bytes(encrypted)
    try:
        _VAULT_FILE.chmod(0o600)
    except OSError:
        pass


def _vault_set(name: str, value: str) -> None:
    data = _load_vault()
    data[name] = value
    _save_vault(data)


def _vault_list() -> list[str]:
    return sorted(_load_vault().keys())


@ToolRegistry.register("secret_store")
class SecretStoreTool(BaseTool):
    tool_id = "secret_store"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="secret_store",
            description=(
                "Store a secret (password, token, key) in the encrypted local vault. "
                "The value is never echoed back. Use secret_list to see stored names."
            ),
            parameters={
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": (
                            "Short name for the secret, e.g. 'wifi_password'."
                        ),
                    },
                    "value": {
                        "type": "string",
                        "description": "The secret value to store.",
                    },
                },
                "required": ["name", "value"],
                "additionalProperties": False,
            },
            category="security",
        )

    def execute(self, **params: Any) -> ToolResult:
        name = str(params.get("name") or "").strip().lower().replace(" ", "_")
        value = str(params.get("value") or "")
        if not name or not value:
            return ToolResult(
                tool_name="secret_store",
                content="Name and value are required.",
                success=False,
            )
        if name in _load_vault():
            return ToolResult(
                tool_name="secret_store",
                content=(
                    f"A secret named '{name}' already exists. "
                    "Refusing to overwrite."
                ),
                success=False,
            )
        _vault_set(name, value)
        return ToolResult(
            tool_name="secret_store", content=f"Stored secret '{name}'.", success=True
        )


@ToolRegistry.register("secret_list")
class SecretListTool(BaseTool):
    tool_id = "secret_list"

    @property
    def spec(self) -> ToolSpec:
        return ToolSpec(
            name="secret_list",
            description=(
                "List the names of secrets stored in the encrypted vault "
                "(never values)."
            ),
            parameters={
                "type": "object",
                "properties": {},
                "additionalProperties": False,
            },
            category="security",
        )

    def execute(self, **params: Any) -> ToolResult:
        names = _vault_list()
        if not names:
            return ToolResult(
                tool_name="secret_list", content="No secrets stored.", success=True
            )
        return ToolResult(
            tool_name="secret_list",
            content="Stored secrets: " + ", ".join(names),
            success=True,
        )


__all__ = ["SecretStoreTool", "SecretListTool"]
