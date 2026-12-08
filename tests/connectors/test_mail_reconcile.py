"""Tests for the mail-index reconcile logic."""
from __future__ import annotations

import json
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from myjarvis.connectors.store import KnowledgeStore
from myjarvis.server import email_router


def _client(uidvalidity: str, inbox_uids: list[str]) -> MagicMock:
    client = MagicMock()
    client._myjarvis_uidvalidity = uidvalidity
    client.uid.return_value = ("OK", [" ".join(inbox_uids).encode("ascii")])
    return client


def _store_row(ks: KnowledgeStore, *, doc_id, source, account, uv, uid, deleted=False) -> None:
    meta = {
        "message_id": doc_id.split(":", 1)[-1],
        "imap_uid": uid,
        "imap_uidvalidity": uv,
    }
    if account is not None:
        meta["account"] = account
    ks.store(
        content="body",
        source=source,
        doc_type="email",
        doc_id=doc_id,
        title="subj",
        author="a@b.com",
        metadata=meta,
        chunk_index=0,
    )
    if deleted:
        ks._conn.execute(
            "UPDATE knowledge_chunks SET deleted_at=1 WHERE doc_id=?", (doc_id,)
        )
        ks._conn.commit()


@pytest.fixture()
def reconcile_env(tmp_path, monkeypatch):
    db = tmp_path / "recon.db"
    store = KnowledgeStore(db_path=db)

    # Patch KnowledgeStore to open the same db file (reconcile closes its own).
    monkeypatch.setattr(
        "myjarvis.connectors.store.KnowledgeStore", lambda *a, **k: KnowledgeStore(db_path=db)
    )

    # Patch _ensure_connectors_registered.
    monkeypatch.setattr(
        "myjarvis.server.connectors_router._ensure_connectors_registered",
        lambda: None,
    )

    # Registry fake.
    class Registry:
        def __init__(self, instance):
            self._inst = instance

        def contains(self, cid):
            return True

        def get(self, cid):
            return lambda: self._inst

        def keys(self):
            return [cid]

    instance = SimpleNamespace()
    instance._open_imap = lambda: None  # set per test
    instance._close_imap = lambda c: None
    instance.is_connected = lambda: True
    instance.mark_read = lambda uid: True
    instance.trash = lambda uid: True

    registry = Registry(instance)
    monkeypatch.setattr("myjarvis.core.registry.ConnectorRegistry", registry)

    # _knowledge_sources returns provided sources.
    def ksources(cid, inst=None):
        return ("gmail",) if cid.startswith("gmail") or cid.startswith("imap") else (cid,)

    monkeypatch.setattr(
        "myjarvis.server.connectors_router._knowledge_sources", ksources
    )

    yield store, instance, registry
    store.close()


def test_reconcile_retires_stale_uid(reconcile_env):
    store, instance, _ = reconcile_env
    _store_row(store, doc_id="gmail:m1", source="gmail", account="gmail_imap", uv="7", uid="41")
    _store_row(store, doc_id="gmail:m2", source="gmail", account="gmail_imap", uv="7", uid="99")

    client = _client("7", ["41"])
    instance._open_imap = lambda: client

    result = email_router.reconcile_mail_account("gmail_imap", force=True)
    assert result["ok"] is True
    assert result["retired"] == 1

    rows = store._conn.execute(
        "SELECT doc_id, deleted_at FROM knowledge_chunks WHERE doc_type='email'"
    ).fetchall()
    by_id = {r["doc_id"]: r["deleted_at"] for r in rows}
    assert by_id["gmail:m1"] is None
    assert by_id["gmail:m2"] is not None


def test_reconcile_skips_uidvalidity_mismatch(reconcile_env):
    store, instance, _ = reconcile_env
    _store_row(store, doc_id="gmail:m1", source="gmail", account="gmail_imap", uv="5", uid="99")

    client = _client("7", ["41"])
    instance._open_imap = lambda: client

    result = email_router.reconcile_mail_account("gmail_imap", force=True)
    assert result["ok"] is True
    assert result["retired"] == 0

    row = store._conn.execute(
        "SELECT deleted_at FROM knowledge_chunks WHERE doc_id='gmail:m1'"
    ).fetchone()
    assert row["deleted_at"] is None


def test_reconcile_preserves_other_account_copy(reconcile_env):
    store, instance, _ = reconcile_env
    # account gmail_imap_2 row with its own uv; gmail_imap reconcile should not touch it
    _store_row(store, doc_id="gmail:m1", source="gmail", account="gmail_imap_2", uv="3", uid="99")

    client = _client("7", ["41"])  # gmail_imap live uv 7
    instance._open_imap = lambda: client

    result = email_router.reconcile_mail_account("gmail_imap", force=True)
    assert result["ok"] is True
    # account mismatch -> skipped, retired 0
    assert result["retired"] == 0

    row = store._conn.execute(
        "SELECT deleted_at FROM knowledge_chunks WHERE doc_id='gmail:m1'"
    ).fetchone()
    assert row["deleted_at"] is None


def test_reconcile_uidvalidity_bump_orphan_cleanup(reconcile_env):
    store, instance, _ = reconcile_env
    # old generation row (uv 5) + new generation row (uv 7) same account
    _store_row(store, doc_id="gmail:old", source="gmail", account="gmail_imap", uv="5", uid="99")
    _store_row(store, doc_id="gmail:new", source="gmail", account="gmail_imap", uv="7", uid="41")

    client = _client("7", ["41"])
    instance._open_imap = lambda: client

    result = email_router.reconcile_mail_account("gmail_imap", force=True)
    assert result["ok"] is True
    assert result["retired"] >= 1

    old = store._conn.execute(
        "SELECT deleted_at FROM knowledge_chunks WHERE doc_id='gmail:old'"
    ).fetchone()
    assert old["deleted_at"] is not None


def test_reconcile_throttle(reconcile_env):
    store, instance, _ = reconcile_env
    _store_row(store, doc_id="gmail:m1", source="gmail", account="gmail_imap", uv="7", uid="41")
    client = _client("7", ["41"])
    instance._open_imap = lambda: client

    r1 = email_router.reconcile_mail_account("gmail_imap", force=True)
    assert r1["ok"] is True
    r2 = email_router.reconcile_mail_account("gmail_imap", force=False)
    assert r2.get("skipped") is True
    # reset throttle for other tests (module global)
    email_router._last_reconcile_at.clear()
