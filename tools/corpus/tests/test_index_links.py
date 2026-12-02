"""The index reads a member's garden, not what a link in it points at (INV-ISO-05).

A link placed in a member's garden — by anything that writes files without
going through the server — reads as inside the garden and leads out of it: to
another member's notes, or anywhere on the machine. Neither the walk over a
source nor a push of one path may index what such a link points at under the
member whose garden holds the link.
"""
from __future__ import annotations

import asyncio
import os

import test_indexing as h  # the harness: a throwaway gardens dir, a fake embedder

MARK = "ZQELSEWHERE"


def _plant() -> dict:
    other = h.write("ben/notes/fr/journal.md", f"---\ntitle: Journal\n---\n\n{MARK} ben's own words.\n")
    outside = h.TMP / "outside" / "secret.md"
    outside.parent.mkdir(parents=True, exist_ok=True)
    outside.write_text(f"---\ntitle: Secret\n---\n\n{MARK} not in any garden.\n", encoding="utf-8")
    h.write("anna/notes/fr/mine.md", "---\ntitle: Mine\n---\n\nAnna's own words.\n")
    notes = h.GARDENS / "anna" / "notes"
    (notes / "fr" / "to-ben.md").symlink_to(other)
    (notes / "fr" / "to-outside.md").symlink_to(outside)
    (notes / "en").symlink_to(other.parent, target_is_directory=True)
    return {"to-ben": notes / "fr" / "to-ben.md", "to-outside": notes / "fr" / "to-outside.md",
            "via-dir": notes / "en" / "journal.md"}


def _leaked(orch) -> list[str]:
    return sorted(
        p["file_path"] for p in h.payloads(orch)
        if MARK in (p.get("text") or "") and "/anna/" in p["file_path"]
    )


def test_links_in_a_garden_are_not_followed():
    orch = h.build()
    links = _plant()

    asyncio.run(orch.initial_index())
    assert _leaked(orch) == []

    for path in links.values():
        asyncio.run(orch.index_single("garden-notes", path))
    assert _leaked(orch) == []

    # Anna's own note and Ben's own note are indexed as usual.
    files = {p["file_path"] for p in h.payloads(orch)}
    assert any(f.endswith("anna/notes/fr/mine.md") for f in files)
    assert any(f.endswith("ben/notes/fr/journal.md") for f in files)
