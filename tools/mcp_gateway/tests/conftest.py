"""No test here talks to a real Maurice server.

The gateway asks the server what a member's connected client may hold
(tools/mcp_gateway/access.py). In these tests the server is `server_says`: a
table of member → tool names held, or — by default — "everything", so that a
test about something else is not also about that rule.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from tools.mcp_gateway import access, oauth  # noqa: E402


class ServerSays:
    def __init__(self) -> None:
        self.held: dict[str, set[str]] | None = None  # None: everything
        self.reachable = True
        self.asked: list[tuple[str, list[str]]] = []

    async def __call__(self, member_id: str, names: list[str]):
        self.asked.append((member_id, list(names)))
        if not self.reachable:
            return None
        if self.held is None:
            return set(names)
        return set(names) & self.held.get(member_id, set())


@pytest.fixture(autouse=True)
def server_says(monkeypatch):
    says = ServerSays()
    monkeypatch.setattr(access, "_ask_server", says)
    access.forget()
    for store in (oauth.access_tokens, oauth.refresh_tokens, oauth.auth_codes, oauth._maur_cache):
        store.clear()
    yield says
    access.forget()
