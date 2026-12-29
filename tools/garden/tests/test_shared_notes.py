"""A note someone else lets the member write in: found, read and changed for
them, in a conversation they hold alone, and nothing else of that garden."""

from __future__ import annotations

import asyncio
import json
import os
import sqlite3
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
os.environ.setdefault("MAURICE_GARDENS_DIR", tempfile.mkdtemp(prefix="garden-shared-test-"))

from tools.garden import server as g  # noqa: E402
from tools.shared import context  # noqa: E402


@pytest.fixture()
def house(tmp_path, monkeypatch):
    db = tmp_path / "maurice.db"
    con = sqlite3.connect(db)
    con.executescript("""
      CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT, display_name TEXT, role TEXT);
      CREATE TABLE note_shares (owner_id TEXT, slug TEXT, member_id TEXT, created_at TEXT DEFAULT '', can_write INTEGER NOT NULL DEFAULT 0);
      INSERT INTO users VALUES ('m-anna','anna','Anna','standard'),('m-ben','ben','Ben','standard'),('m-guest','gus','Gus','guest');
      INSERT INTO note_shares (owner_id, slug, member_id, can_write) VALUES
        ('m-anna','courses','m-ben',1),('m-anna','lecture','m-ben',0),('m-anna','coffre','m-ben',1),('m-anna','courses','m-guest',1);
    """)
    con.commit()
    con.close()
    monkeypatch.setattr(g, "_MAURICE_DB", db)
    monkeypatch.setattr(g, "_member_slug_cache", {})
    monkeypatch.setattr(g, "GARDENS_ROOT", tmp_path / "gardens")
    monkeypatch.setattr(g, "_push_note_to_corpus", lambda *a, **k: None)
    monkeypatch.setattr(g, "_mark_activity", lambda *a: None)
    commits: list = []
    monkeypatch.setattr(g, "_auto_commit", lambda paths, message: commits.append((g._garden_member(), message)))
    notes = tmp_path / "gardens" / "anna" / "notes" / "fr"
    notes.mkdir(parents=True)
    (tmp_path / "gardens" / "ben" / "notes" / "fr").mkdir(parents=True)
    for slug, flags in (("courses", ""), ("lecture", ""), ("prive", ""), ("coffre", "flags: [encrypted]\n")):
        (notes / f"{slug}.md").write_text(f"---\ntitle: {slug.title()}\nlocale: fr\n{flags}---\n\n- lait\n")
    house.notes, house.commits, house.db = notes, commits, db  # type: ignore[attr-defined]
    return house


def call(name, args, member="m-ben", caller="server"):
    a, b = context.member_id_var.set(member), context.caller_var.set(caller)
    try:
        text = asyncio.run(g.call_tool(name, args))[0].text
    finally:
        context.member_id_var.reset(a)
        context.caller_var.reset(b)
    return text if text.startswith("Error") else json.loads(text)


HERS = {"id": "courses", "locale": "fr", "owner": "anna", "alone": True}


def test_the_list_gives_only_what_may_be_written(house):
    got = call("list_notes", {"locale": "fr", "alone": True})
    assert [(n["id"], n["owner"], n["owner_name"]) for n in got["shared_with_you"]] == [("courses", "anna", "Anna")]
    assert got["notes"] == []


def test_not_in_a_room_nor_from_outside_nor_for_a_guest(house):
    assert "shared_with_you" not in call("list_notes", {"locale": "fr"})
    assert "shared_with_you" not in call("list_notes", {"locale": "fr", "alone": True}, caller="member")
    assert "shared_with_you" not in call("list_notes", {"locale": "fr", "alone": True}, member="m-guest")
    room = {k: v for k, v in HERS.items() if k != "alone"}
    for name in ("get_note", "update_note"):
        assert call(name, room).startswith("Error")
        assert call(name, HERS, caller="member").startswith("Error")
        assert call(name, HERS, member="m-guest").startswith("Error")


def test_read_then_changed_in_its_owners_garden(house):
    seen = call("get_note", HERS)
    assert seen["body"] == "- lait"
    assert seen["frontmatter"] == {"title": "Courses"}
    done = call("update_note", {**HERS, "body": "- lait\n- pain", "version": seen["version"]})
    assert done["owner"] == "anna"
    assert "- pain" in (house.notes / "courses.md").read_text()
    assert house.commits == [("anna", "Update note: courses (by ben)")]
    assert context.member_id_var.get() is None


def test_an_older_reading_writes_nothing_and_gives_the_text_as_it_is(house):
    seen = call("get_note", HERS)
    (house.notes / "courses.md").write_text("---\ntitle: Courses\nlocale: fr\n---\n\n- lait\n- riz\n")
    for version in ({"version": seen["version"]}, {}):
        said = call("update_note", {**HERS, "body": "- lait\n- pain", **version})
        assert said.startswith("Error") and "- riz" in said
    assert "- pain" not in (house.notes / "courses.md").read_text()


def test_the_owner_is_held_to_it_too_once_others_write(house):
    mine = {"id": "courses", "locale": "fr", "body": "- rien"}
    assert call("update_note", mine, member="m-anna").startswith("Error")
    version = call("get_note", {"id": "courses", "locale": "fr"}, member="m-anna")["version"]
    assert call("update_note", {**mine, "version": version}, member="m-anna")["updated"] == ["body"]
    # Read by others, written by its owner alone: as before.
    assert call("update_note", {**mine, "id": "lecture"}, member="m-anna")["updated"] == ["body"]


@pytest.mark.parametrize("slug", ["lecture", "prive", "coffre", "absent"])
def test_nothing_else_of_that_garden(house, slug):
    before = {p.name: p.read_text() for p in house.notes.iterdir()}
    for name, more in (("get_note", {}), ("update_note", {"body": "x"})):
        said = call(name, {**HERS, "id": slug, **more})
        assert said.startswith("Error") and "lait" not in said
    assert {p.name: p.read_text() for p in house.notes.iterdir()} == before


@pytest.mark.parametrize("field", [{"flags": ["public"]}, {"tags": ["x"]}, {"extra_frontmatter": {"a": 1}}, {"image": "/x.jpg"}])
def test_who_sees_it_and_how_it_is_filed_stay_with_the_owner(house, field):
    assert call("update_note", {**HERS, **field}).startswith("Error")
    assert house.commits == []


def test_a_link_out_of_the_garden_is_not_followed(house, tmp_path):
    secret = tmp_path / "secret.md"
    secret.write_text("---\ntitle: S\n---\nSECRET\n")
    (house.notes / "courses.md").unlink()
    (house.notes / "courses.md").symlink_to(secret)
    assert "SECRET" not in str(call("get_note", HERS))


def test_the_right_taken_back_is_gone_at_the_next_call(house):
    con = sqlite3.connect(house.db)
    con.execute("UPDATE note_shares SET can_write = 0")
    con.commit()
    con.close()
    assert call("get_note", HERS).startswith("Error")
