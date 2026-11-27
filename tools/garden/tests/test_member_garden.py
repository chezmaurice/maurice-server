"""INV-ISO-04 — a call made for a member lands in that member's garden or
nowhere. An id the household does not know, or a database that cannot be read
at that moment, is a refusal: not the default garden, and not remembered for
the calls that follow.
"""

from __future__ import annotations

import os
import sqlite3
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
os.environ.setdefault("MAURICE_GARDENS_DIR", tempfile.mkdtemp(prefix="garden-member-test-"))

from tools.garden import server as g  # noqa: E402
from tools.shared import context  # noqa: E402


@pytest.fixture()
def household(tmp_path, monkeypatch):
    db = tmp_path / "maurice.db"
    con = sqlite3.connect(db)
    con.execute("CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT)")
    con.execute("INSERT INTO users VALUES ('m-anna', 'anna')")
    con.commit()
    con.close()
    monkeypatch.setattr(g, "_MAURICE_DB", db)
    monkeypatch.setattr(g, "_member_slug_cache", {})
    return db


@pytest.fixture()
def as_member():
    tokens = []

    def _as(member_id):
        tokens.append(context.member_id_var.set(member_id))

    yield _as
    for token in reversed(tokens):
        context.member_id_var.reset(token)


def test_inv_iso_04_a_known_member_gets_their_own_garden(household, as_member):
    as_member("m-anna")
    assert g._garden_member() == "anna"


def test_inv_iso_04_an_unknown_member_gets_no_garden(household, as_member):
    as_member("m-gone")
    with pytest.raises(RuntimeError):
        g._garden_member()
    assert "m-gone" not in g._member_slug_cache


def test_inv_iso_04_an_unreadable_database_is_a_refusal_and_is_not_remembered(household, monkeypatch, as_member):
    as_member("m-anna")
    monkeypatch.setattr(g, "_MAURICE_DB", household.parent / "absent.db")
    with pytest.raises(RuntimeError):
        g._garden_member()
    monkeypatch.setattr(g, "_MAURICE_DB", household)
    assert g._garden_member() == "anna"
