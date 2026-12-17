"""Shared fixtures and the import path the vendored semantic layer needs.

`vendor/` is source, not an installed package, so it goes on `sys.path` here rather
than being declared in `pyproject.toml`. Doing it in `conftest.py` means the tests
import exactly what the service imports at startup.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
VENDOR_DIR = REPO_ROOT / "agent" / "vendor"

if str(VENDOR_DIR) not in sys.path:
    sys.path.insert(0, str(VENDOR_DIR))


@pytest.fixture(scope="session")
def model_path() -> Path:
    """The committed semantic model, which is the artifact under test."""
    return REPO_ROOT / "semantic" / "crowd.yaml"


@pytest.fixture(scope="session")
def model(model_path: Path):
    """The validated Apache Ossie model, loaded once."""
    from ossie_to_sql import load_model

    return load_model(model_path)
