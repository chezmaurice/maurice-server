"""Who a person is, on their fiche (5 December 2026): `open_fiche` keeps, from
their Wikidata item, when they were born and died, what they do, where they
are from and a portrait — in the fiche's language — and brings a fiche written
before those facts up to date the next time it is opened.

No network: Wikidata is stubbed.
"""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
os.environ.setdefault("MAURICE_GARDENS_DIR", tempfile.mkdtemp(prefix="garden-person-test-"))

from tools.garden import server as g  # noqa: E402


def _item(qid: str) -> dict:
    return {"mainsnak": {"datavalue": {"value": {"id": qid}}}, "rank": "normal"}


def _time(time: str, precision: int, rank: str = "normal") -> dict:
    return {"mainsnak": {"datavalue": {"value": {"time": time, "precision": precision}}}, "rank": rank}


def _form(text: str, language: str) -> dict:
    return {"mainsnak": {"datavalue": {"value": {"text": text, "language": language}}}, "rank": "normal"}


WRITER = {
    "labels": {"en": {"value": "Ada Example"}, "fr": {"value": "Ada Exemple"}},
    "descriptions": {"en": {"value": "French writer"}, "fr": {"value": "écrivaine française"}},
    "claims": {
        "P18": [{"mainsnak": {"datavalue": {"value": "Ada Example.jpg"}}, "rank": "normal"}],
        "P21": [_item("Q6581072")],
        "P569": [_time("+1901-00-00T00:00:00Z", 9, "deprecated"), _time("+1902-03-04T00:00:00Z", 11)],
        "P570": [_time("+1980-00-00T00:00:00Z", 9)],
        "P106": [_item("Q36180"), _item("Q169470"), _item("Q1"), _item("Q2")],
        "P27": [_item("Q142")],
    },
    "sitelinks": {"enwiki": {"title": "Ada Example"}, "frwiki": {"title": "Ada Exemple (écrivaine)"}},
}
RELATED = {
    "Q36180": {"labels": {"fr": {"value": "écrivain"}}, "claims": {"P2521": [_form("writer", "en"), _form("écrivaine", "fr")]}},
    "Q169470": {"labels": {"fr": {"value": "physicien ou physicienne"}}, "claims": {}},
    "Q1": {"labels": {"en": {"value": "explorer"}}, "claims": {}},
    "Q142": {"labels": {"fr": {"value": "France"}}, "claims": {}},
}


@pytest.fixture
def wikidata(monkeypatch):
    asked: list[tuple] = []

    def entity(entity_id):
        asked.append(("entity", entity_id))
        return WRITER if entity_id == "Q42000" else {}

    def entities(ids, languages):
        asked.append(("entities", tuple(ids), languages))
        return {i: RELATED[i] for i in ids if i in RELATED}

    def search(name):
        asked.append(("search", name))
        return [{"id": "Q99999"}]

    monkeypatch.setattr(g, "_wikidata_entity", entity)
    monkeypatch.setattr(g, "_wikidata_entities", entities)
    monkeypatch.setattr(g, "_wikidata_search", search)
    monkeypatch.setattr(g, "_download_image", lambda url, dest: (dest.parent.mkdir(parents=True, exist_ok=True), dest.write_bytes(b"jpg")))
    monkeypatch.setattr(g, "_auto_commit", lambda *a, **k: None)
    return asked


def test_the_facts_are_read_in_the_fiches_language(wikidata):
    meta = g._person_meta_from_entity("Q42000", "fr")
    assert meta["name"] == "Ada Exemple"
    assert meta["description"] == "écrivaine française"
    # The deprecated statement is passed over; a year stays a year.
    assert meta["born"] == "1902-03-04"
    assert meta["died"] == "1980"
    # Three at most; a woman's form where there is one; English when French is missing.
    assert meta["occupations"] == ["écrivaine", "physicienne", "explorer"]
    assert meta["country"] == "France"
    assert meta["wikipedia"] == "https://fr.wikipedia.org/wiki/Ada_Exemple_%28%C3%A9crivaine%29"
    assert meta["image"].startswith("https://commons.wikimedia.org/wiki/Special:FilePath/Ada%20Example.jpg")
    assert meta["facts"] == g._PERSON_FACTS


def test_the_person_picked_is_the_one_filed(wikidata):
    card = g._handle_open_fiche({"resource_collection": "people", "title": "Ada", "locale": "fr", "wikidata_id": "Q42000"})
    assert "error" not in card, card
    # Never searched by name: the pick is the person.
    assert ("search", "Ada") not in wikidata
    assert card["resource_id"] == "ada-exemple"
    fm, _ = g._parse_note(g._resolve_fiche_path("people", "ada-exemple", "fr"))
    assert fm["meta"]["wikidata_id"] == "Q42000"
    assert fm["meta"]["born"] == "1902-03-04"
    # The portrait is where the garden keeps an entry's cover.
    assert (g.member_root() / "images" / "resources" / "people" / "fr-ada-exemple.jpg").exists()


def test_a_fiche_written_before_the_facts_gets_them_when_opened(wikidata):
    path = g._resolve_fiche_path("people", "old-ada", "fr")
    path.parent.mkdir(parents=True, exist_ok=True)
    g._write_note(path, {
        "title": "Old Ada", "resource_collection": "people", "resource_id": "old-ada", "locale": "fr",
        "meta": {"wikidata_id": "Q42000", "name": "Old Ada", "description": "French writer"}, "status": "confirmed",
    }, "## Commentaire\n\n2026-11-27 — Une note.\n")

    card = g._handle_open_fiche({"resource_collection": "people", "resource_id": "old-ada", "locale": "fr"})
    assert card["fiche_created"] is False
    fm, body = g._parse_note(path)
    assert fm["meta"]["born"] == "1902-03-04"
    assert fm["meta"]["occupations"][0] == "écrivaine"
    # The name it is filed under, and what was written on it, do not move.
    assert fm["meta"]["name"] == "Old Ada"
    assert fm["title"] == "Old Ada"
    assert fm["status"] == "confirmed"
    assert "Une note." in body

    # Once is enough.
    before = len(wikidata)
    g._handle_open_fiche({"resource_collection": "people", "resource_id": "old-ada", "locale": "fr"})
    assert len(wikidata) == before


def test_someone_wikidata_does_not_know_keeps_a_plain_fiche(wikidata):
    path = g._resolve_fiche_path("people", "a-friend", "fr")
    path.parent.mkdir(parents=True, exist_ok=True)
    g._write_note(path, {"title": "A Friend", "resource_collection": "people", "resource_id": "a-friend", "locale": "fr", "meta": {}}, "")
    g._handle_open_fiche({"resource_collection": "people", "resource_id": "a-friend", "locale": "fr"})
    assert wikidata == []
    fm, _ = g._parse_note(path)
    assert not fm.get("meta")
