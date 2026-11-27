"""The question the gateway puts to the server (INV-ISO-14): where, with what
key, about whom — the shape server/test/tool-access-local.test.ts answers.
"""

from __future__ import annotations

import asyncio
import json

import httpx

from tools.mcp_gateway import access

_ask_server = access._ask_server  # the real one: conftest replaces it in every test
_AsyncClient = httpx.AsyncClient


def _with_server(monkeypatch, handler):
    def client(*args, **kwargs):
        kwargs.pop("verify", None)
        return _AsyncClient(*args, transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(access.httpx, "AsyncClient", client)
    monkeypatch.setattr(access, "_server_base", None)
    monkeypatch.setenv("MAURICE_MCP_TOKEN", "gateway-key")
    monkeypatch.setenv("MAURICE_API_BASE", "http://127.0.0.1:3001")


def test_inv_iso_14_the_gateway_asks_on_loopback_with_its_own_key_for_the_member_it_serves(monkeypatch):
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen.update(url=str(request.url), host=request.headers["host"], key=request.headers.get("x-maurice-tool-token"),
                    auth=request.headers.get("authorization"), body=json.loads(request.content))
        return httpx.Response(200, json={"held": ["garden__create_note"]})

    _with_server(monkeypatch, handler)
    held = asyncio.run(_ask_server("m anna/..", ["garden__create_note", "garden__deploy_site"]))
    assert held == {"garden__create_note"}
    assert seen["url"] == "http://127.0.0.1:3001/api/local/tool-access/m%20anna%2F.."
    assert seen["host"] == "localhost" and seen["key"] == "gateway-key" and seen["auth"] is None
    assert seen["body"] == {"names": ["garden__create_note", "garden__deploy_site"]}


def test_inv_iso_14_a_refusal_an_odd_answer_or_no_key_is_no_answer(monkeypatch):
    _with_server(monkeypatch, lambda request: httpx.Response(403, json={"error": "local-only"}))
    assert asyncio.run(_ask_server("m-anna", ["garden__create_note"])) is None
    _with_server(monkeypatch, lambda request: httpx.Response(200, json={"held": "all"}))
    assert asyncio.run(_ask_server("m-anna", ["garden__create_note"])) is None
    monkeypatch.delenv("MAURICE_MCP_TOKEN")
    monkeypatch.delenv("AKITA_MCP_TOKEN", raising=False)
    assert asyncio.run(_ask_server("m-anna", ["garden__create_note"])) is None


def test_inv_iso_14_no_answer_is_not_remembered_and_means_nothing_held(monkeypatch):
    calls = []

    async def down(member_id, names):
        calls.append(names)
        return None

    monkeypatch.setattr(access, "_ask_server", down)
    assert asyncio.run(access.held_by("m-anna", ["garden__create_note"])) == set()
    assert asyncio.run(access.held_by("m-anna", ["garden__create_note"])) == set()
    assert len(calls) == 2
    assert asyncio.run(access.held_by(None, ["garden__create_note"])) == set()
