"""INV-IA-01 — a garden tool that hands a member's note or dream to a model
names that member, so the server checks their answer about providers. A call
that names nobody is the household's own work and is not asked about.
"""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
os.environ.setdefault("MAURICE_GARDENS_DIR", tempfile.mkdtemp(prefix="garden-model-calls-test-"))

from tools.garden import server as g  # noqa: E402
from tools.shared import context  # noqa: E402


@pytest.fixture()
def calls(monkeypatch):
    seen: list[dict] = []

    def fake(invocation, prompt, **kw):
        seen.append({"invocation": invocation, **kw})
        return "[]"

    monkeypatch.setattr(g, "_complete", fake)
    return seen


@pytest.fixture()
def as_anna():
    token = context.member_id_var.set("m-anna")
    yield
    context.member_id_var.reset(token)


def test_dream_analysis_names_the_member(calls, as_anna):
    g._extract_names_from_text("I met Paul by the river.")
    assert [c["invocation"] for c in calls] == ["dream_analysis"]
    assert calls[0]["member_id"] == "m-anna"


def test_evocation_names_the_member(calls, as_anna):
    g._generate_evocation("n1", "en", {"title": "Oaks"}, "A note about oaks.")
    assert [c["invocation"] for c in calls] == ["moc_evocations"]
    assert calls[0]["member_id"] == "m-anna"
