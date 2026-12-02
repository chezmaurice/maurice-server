"""In a room, each author decides whether their words are embedded (INV-IA-01).

A conversation of several is embedded once and its vectors kept for each
participant. A message by someone who has not said yes to the embedding
provider is not embedded at all — not on the yes of another participant.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import sqlite3
from types import SimpleNamespace

import test_indexing as h  # a throwaway store and a fake embedder

BEN = "ZQBENROOM"


def _household(consent: dict) -> "object":
    data = h.TMP / "room-consent"
    data.mkdir(parents=True, exist_ok=True)
    os.environ["MAURICE_DATA_DIR"] = str(data)
    db = data / "maurice.db"
    if db.exists():
        db.unlink()
    con = sqlite3.connect(db)
    con.executescript(
        "CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT);"
        "CREATE TABLE messages (id TEXT PRIMARY KEY, conversation_id TEXT, role TEXT, content TEXT, author_id TEXT, created_at TEXT);"
        "CREATE TABLE conversation_participants (conversation_id TEXT, member_id TEXT);"
        "CREATE TABLE ai_consent (user_id TEXT PRIMARY KEY, status TEXT, providers TEXT);"
        "INSERT INTO conversations VALUES ('r1', 'Jardin');"
        "INSERT INTO conversation_participants VALUES ('r1', 'anna'), ('r1', 'ben');"
        "INSERT INTO messages VALUES ('a1', 'r1', 'user', 'Que planter en mars ?', 'anna', '2026-09-01T10:00:00');"
        f"INSERT INTO messages VALUES ('b1', 'r1', 'user', '{BEN} les tomates de Ben.', 'ben', '2026-09-01T10:00:02');"
        "INSERT INTO messages VALUES ('m1', 'r1', 'assistant', 'Des fèves.', NULL, '2026-09-01T10:00:05');"
    )
    for member, (status, providers) in consent.items():
        con.execute("INSERT INTO ai_consent VALUES (?, ?, ?)", (member, status, json.dumps(providers)))
    con.commit(); con.close()
    return db


def _embedded_texts(consent: dict) -> list[str]:
    from src.conversations import MauriceConversations

    db = _household(consent)
    # A store of its own each time: what an earlier case indexed is not "already there".
    for kept in ("vectors", "state"):
        shutil.rmtree(h.TMP / kept, ignore_errors=True)
    orch = h.build()
    orch.embedder.config = SimpleNamespace(provider="openai", base_url="https://api.scaleway.ai/v1")  # type: ignore[attr-defined]
    asyncio.run(MauriceConversations(db).reconcile_conversation("r1", store=orch.indexer, embedder=orch.embedder))
    return list(orch.embedder.seen)  # type: ignore[attr-defined]


def test_a_member_who_never_answered_is_not_embedded_on_another_members_yes():
    seen = _embedded_texts({"anna": ("accepted", ["scaleway"])})
    assert any("Que planter" in t for t in seen)
    assert not any(BEN in t for t in seen)


def test_nor_a_member_who_said_no():
    seen = _embedded_texts({"anna": ("accepted", ["scaleway"]), "ben": ("declined", [])})
    assert not any(BEN in t for t in seen)


def test_the_control_a_yes_embeds_their_words():
    seen = _embedded_texts({"anna": ("accepted", ["scaleway"]), "ben": ("accepted", ["scaleway"])})
    assert any(BEN in t for t in seen)
