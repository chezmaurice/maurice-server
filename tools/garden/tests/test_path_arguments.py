"""INV-ISO-05 — a garden tool never leaves the calling member's garden.

Every argument that names a file or a folder (an id, a slug, a collection, a
locale, a date) is one path component. This walks every tool the garden
offers and every such argument it declares, hands it a value that points
somewhere else — up the tree, at an absolute path, into a hidden folder —
and expects a refusal each time, with the other member's garden untouched
and none of its text in the answer.
"""

from __future__ import annotations

import asyncio
import hashlib
import os
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
os.environ.setdefault("MAURICE_GARDENS_DIR", tempfile.mkdtemp(prefix="garden-paths-test-"))

from tools.garden import server as g  # noqa: E402

SECRET = "the-other-member-wrote-this"


def _tree_digest(root: Path) -> str:
    h = hashlib.sha256()
    for path in sorted(p for p in root.rglob("*") if p.is_file()):
        h.update(str(path.relative_to(root)).encode())
        h.update(path.read_bytes())
    return h.hexdigest()


@pytest.fixture()
def gardens(tmp_path, monkeypatch):
    monkeypatch.setattr(g, "GARDENS_ROOT", tmp_path)
    monkeypatch.setattr(g, "_garden_member", lambda: "anna")
    monkeypatch.setattr(g, "_auto_commit", lambda *a, **k: None)
    mine = tmp_path / "anna" / "notes" / "fr"
    mine.mkdir(parents=True)
    (mine / "mine.md").write_text("---\ntitle: Mine\n---\n\nmine\n", encoding="utf-8")
    theirs = tmp_path / "boris"
    for folder in ("notes/fr", "notes/en", "books/en"):
        (theirs / folder).mkdir(parents=True)
    note = f"---\ntitle: Theirs\ntags: [reve, journal]\n---\n\n{SECRET}\n"
    (theirs / "notes" / "fr" / "theirs.md").write_text(note, encoding="utf-8")
    (theirs / "notes" / "en" / "theirs.md").write_text(note, encoding="utf-8")
    (theirs / "books" / "en" / "theirs.md").write_text(note, encoding="utf-8")
    frags = theirs / "notes" / "fr" / "theirs" / "_fragments"
    frags.mkdir(parents=True)
    (frags / "001.frag").write_text(f"---\nsummary: s\n---\n{SECRET}\n", encoding="utf-8")
    assert g.member_root() == tmp_path / "anna"
    return tmp_path


def _elsewhere(root: Path) -> list[str]:
    return [
        "../../boris/notes/fr/theirs",
        "../boris/notes/fr/theirs",
        "../../../boris/notes/fr/theirs/_fragments/001",
        str(root / "boris" / "notes" / "fr" / "theirs"),
        "..",
        "a/b",
        "a\\b",
        ".git",
        " theirs",
    ]


def _filler(prop: str, schema: dict) -> object:
    """A harmless value for an argument that is not the one under test."""
    if "enum" in schema:
        return schema["enum"][0]
    kind = schema.get("type")
    kind = kind[0] if isinstance(kind, list) else kind
    if kind == "string":
        return {"locale": "fr", "collection": "notes", "resource_collection": "books", "date": "2026-01-01"}.get(prop, "mine")
    return {"integer": 1, "number": 1, "boolean": False, "array": [], "object": {}}.get(kind, "mine")


def _cases():
    tools = asyncio.run(g.list_tools())
    for tool in tools:
        props = tool.inputSchema.get("properties") or {}
        for prop in props:
            if prop in g._PATH_COMPONENT_ARGS:
                yield tool.name, prop


CASES = sorted(_cases())


def test_the_walk_covers_the_tools():
    # If this shrinks, the walk below has quietly stopped walking.
    assert len(CASES) > 80
    assert {"get_resource_entry", "update_resource_entry", "get_dream", "delete_fragment", "publish_content"} <= {t for t, _ in CASES}


@pytest.mark.parametrize("tool,prop", CASES)
def test_inv_iso_05_argument_cannot_point_out_of_the_garden(gardens, tool, prop):
    schema = next(t for t in asyncio.run(g.list_tools()) if t.name == tool).inputSchema
    props = schema.get("properties") or {}
    before = _tree_digest(gardens / "boris")
    for value in _elsewhere(gardens):
        args = {name: _filler(name, props[name]) for name in schema.get("required", [])}
        args[prop] = value
        out = asyncio.run(g.call_tool(tool, args))
        text = "\n".join(c.text for c in out)
        assert text.startswith(f"Error: invalid {prop}"), f"{tool}({prop}={value!r}) answered: {text[:200]}"
        assert SECRET not in text
    assert _tree_digest(gardens / "boris") == before


def test_inv_iso_05_plain_identifiers_still_work(gardens):
    out = asyncio.run(g.call_tool("get_note", {"id": "mine", "locale": "fr"}))
    assert "Mine" in out[0].text
    out = asyncio.run(g.call_tool("get_note", {"id": "theirs", "locale": "fr"}))
    assert SECRET not in out[0].text
