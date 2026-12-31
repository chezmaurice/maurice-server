"""What a note is: its `type`, else what its folder says; and posts reached by an id that says where they are."""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
os.environ.setdefault("MAURICE_GARDENS_DIR", tempfile.mkdtemp(prefix="garden-types-test-"))

from tools.garden import server as g  # noqa: E402


@pytest.fixture()
def root(tmp_path, monkeypatch):
    monkeypatch.setattr(g, "member_root", lambda: tmp_path)
    monkeypatch.setattr(g, "_push_note_to_corpus", lambda *a, **k: None)
    monkeypatch.setattr(g, "_mark_activity", lambda *a: None)
    monkeypatch.setattr(g, "_auto_commit", lambda *a: None)
    monkeypatch.setattr(g, "_others_write", lambda slug: False)
    monkeypatch.setattr(g, "_alone_with_maurice", lambda args: False)
    for rel, front in {"notes/fr/trip.md": "", "notes/fr/soup.md": "type: Recette\n", "blog/fr/trip.md": "date: 2026-08-19\ncanonical: https://example.org/x\n", "mail/fr/bill.md": "type: blog\n"}.items():
        (tmp_path / rel).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / rel).write_text(f"---\ntitle: {rel}\n{front}---\n\nText\n")
    return tmp_path


def test_a_post_is_changed_where_it_is(root):
    g._handle_update_note({"id": "blog.fr.trip", "locale": "en", "body": "New"})
    post = (root / "blog/fr/trip.md").read_text()
    assert "New" in post and "canonical: https://example.org/x" in post and "date: 2026-08-19" in post
    assert "New" not in (root / "notes/fr/trip.md").read_text()


def test_a_new_post_goes_to_the_blog_and_another_type_among_the_notes(root):
    assert g._handle_create_note({"id": "draft", "title": "D", "locale": "fr", "type": "Blog"})["created"] == "blog.fr.draft"
    assert "type:" not in (root / "blog/fr/draft.md").read_text()
    g._handle_create_note({"id": "pie", "title": "Pie", "locale": "fr", "type": " recette "})
    assert "type: recette" in (root / "notes/fr/pie.md").read_text()
    with pytest.raises(ValueError):
        g._handle_create_note({"id": "draft", "title": "D", "locale": "fr", "type": "blog"})


def test_the_type_is_set_removed_and_not_written_twice(root):
    g._handle_update_note({"id": "trip", "locale": "fr", "type": "idée"})
    assert "type: idée" in (root / "notes/fr/trip.md").read_text()
    g._handle_update_note({"id": "trip", "locale": "fr", "type": None})
    g._handle_update_note({"id": "blog.fr.trip", "type": "blog"})
    assert "type:" not in (root / "notes/fr/trip.md").read_text() + (root / "blog/fr/trip.md").read_text()
    for bad in ("", "a" * 61, ["a"], "{x}"):
        with pytest.raises(ValueError):
            g._handle_update_note({"id": "trip", "locale": "fr", "type": bad})


def test_a_broken_note_does_not_hide_the_others(root):
    (root / "notes/fr/broken.md").write_text("---\ntitle: a: b: c\n---\n")
    assert g._handle_list_notes({"locale": "fr"})["count"] == 2


def test_listing(root):
    plain = g._handle_list_notes({"locale": "fr"})
    assert [n["id"] for n in plain["notes"]] == ["soup", "trip"] and plain["types"] == {"recette": 1, "blog": 1}
    assert [n["id"] for n in g._handle_list_notes({"locale": "fr", "type": "Blog"})["notes"]] == ["blog.fr.trip"]


@pytest.mark.parametrize("bad", ["mail.fr.bill", "blog.fr...", "blog.fr.../../x", "pages.fr.home"])
def test_no_other_folder_is_reached(root, bad):
    try:
        assert not g._resolve_note_path(bad, "fr").exists()
    except ValueError:
        pass
