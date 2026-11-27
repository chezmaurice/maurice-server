"""INV-ISO-04, through the gateway's real HTTP stack: who is calling — the
server with its own key, or a client with a member's token — reaches the
tools, session after session, and decides what they may list and call.
"""

from __future__ import annotations

import json
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import mcp.types as types
import pytest
from mcp.server.lowlevel.server import Server as MCPServer
from starlette.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from tools.mcp_gateway import oauth  # noqa: E402
from tools.mcp_gateway import server as gw  # noqa: E402

STATIC = "static-key-of-the-server"
HEADERS = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}


def _fake_corpus(ran):
    sub = MCPServer("corpus")

    @sub.list_tools()
    async def list_tools():
        schema = {"type": "object", "properties": {"member_id": {"type": "string"}}}
        return [types.Tool(name=n, description=n, inputSchema=schema) for n in ("search", "forget_member")]

    @sub.call_tool()
    async def call_tool(name, arguments):
        ran.append((name, arguments or {}))
        return [types.TextContent(type="text", text="ran")]

    return sub


@pytest.fixture()
def gateway(monkeypatch):
    ran: list = []
    sub = _fake_corpus(ran)

    @asynccontextmanager
    async def factory():
        yield sub

    monkeypatch.setenv("MAURICE_MCP_TOKEN", STATIC)
    monkeypatch.setattr(gw, "discover_tool_specs", lambda: [gw.ToolSpec(name="corpus", context_factory=factory, server_getter=lambda s: s)])
    monkeypatch.setattr(oauth, "_validate_maurice_token", lambda raw: {"maur_anna": "m-anna"}.get(raw))
    with TestClient(gw.build_app("/mcp", oauth=True)) as client:
        yield client, ran


def _rpc(client, token, method, params=None, session=None, path="/mcp/", rid=1):
    headers = dict(HEADERS, Authorization=f"Bearer {token}")
    if session:
        headers["Mcp-Session-Id"] = session
    body = {"jsonrpc": "2.0", "method": method, "params": params or {}}
    if rid is not None:
        body["id"] = rid
    return client.post(path, headers=headers, json=body)


def _result(resp):
    text = resp.text
    if "data:" in text:
        text = next(line[5:] for line in text.splitlines() if line.startswith("data:"))
    return json.loads(text)["result"]


def _session(client, token, path="/mcp/"):
    init = {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}
    resp = _rpc(client, token, "initialize", init, path=path)
    assert resp.status_code == 200, resp.text
    session = resp.headers["mcp-session-id"]
    _rpc(client, token, "notifications/initialized", session=session, path=path, rid=None)
    return session


def _names(client, token):
    session = _session(client, token)
    return [t["name"] for t in _result(_rpc(client, token, "tools/list", session=session, rid=2))["tools"]]


def _call(client, token, name, arguments):
    session = _session(client, token)
    out = _result(_rpc(client, token, "tools/call", {"name": name, "arguments": arguments}, session=session, rid=3))
    return "\n".join(c["text"] for c in out["content"])


def test_inv_iso_04_the_servers_key_lists_and_calls_everything(gateway):
    client, ran = gateway
    assert _names(client, STATIC) == ["corpus__search", "corpus__forget_member"]
    assert _call(client, STATIC, "corpus__forget_member", {"member_id": "m-boris"}) == "ran"
    assert ran == [("forget_member", {"member_id": "m-boris"})]


def test_inv_iso_04_a_members_token_lists_and_calls_only_what_is_a_clients(gateway):
    client, ran = gateway
    assert _names(client, "maur_anna") == ["corpus__search"]
    assert "not available" in _call(client, "maur_anna", "corpus__forget_member", {"member_id": "m-boris"})
    assert "own member only" in _call(client, "maur_anna", "corpus__search", {"member_id": "m-boris"})
    assert ran == []
    assert _call(client, "maur_anna", "corpus__search", {}) == "ran"


def test_inv_iso_04_one_tools_own_endpoint_is_closed_to_a_client(gateway):
    client, ran = gateway
    init = {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}
    assert _rpc(client, "maur_anna", "initialize", init, path="/mcp/corpus/").status_code == 403
    assert _rpc(client, STATIC, "initialize", init, path="/mcp/corpus/").status_code == 200
    assert ran == []


def test_inv_iso_04_no_token_no_gateway(gateway):
    client, _ = gateway
    assert client.post("/mcp/", headers=HEADERS, json={"jsonrpc": "2.0", "id": 1, "method": "tools/list"}).status_code == 401
    assert _rpc(client, "maur_unknown", "tools/list").status_code == 401
