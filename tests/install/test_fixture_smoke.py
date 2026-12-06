"""Smoke test that the tmp_myjarvis_home fixture works."""

from __future__ import annotations

from pathlib import Path

from myjarvis.core import config as config_mod


def test_fixture_redirects_default_config_dir(tmp_myjarvis_home: Path) -> None:
    assert config_mod.DEFAULT_CONFIG_DIR == tmp_myjarvis_home
    assert tmp_myjarvis_home.exists()
    assert (tmp_myjarvis_home / ".state").exists()
    assert (tmp_myjarvis_home / ".state" / "models").exists()


def test_fixture_redirects_config_path(tmp_myjarvis_home: Path) -> None:
    assert config_mod.DEFAULT_CONFIG_PATH == tmp_myjarvis_home / "config.toml"
