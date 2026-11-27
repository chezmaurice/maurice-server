"""INV-ISO-04 — a client connected from outside acts for its own member, and
only with the tools that are not the server's alone.

The Maurice server chooses, turn by turn, what a model holds; a client that
comes in with a member's token does not pass through that choice. So the
gateway itself keeps back the tools that rebuild, import into or erase an
index, and the ones that stand for the member's yes to a reading of their
mail — and refuses a call that names another member.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import mcp.types as types
import pytest
from mcp.server.lowlevel.server import Server as MCPServer

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from tools.mcp_gateway import server as gw  # noqa: E402
from tools.shared import context  # noqa: E402


@pytest.fixture()
def caller():
    tokens = []

    def _set(kind, member=None):
        tokens.append((context.caller_var, context.caller_var.set(kind)))
        tokens.append((context.member_id_var, context.member_id_var.set(member)))

    yield _set
    for var, token in reversed(tokens):
        var.reset(token)


def _gateway():
    """A gateway over one fake `corpus` server that records what it runs."""
    ran: list[tuple[str, dict]] = []
    sub = MCPServer("corpus")

    @sub.list_tools()
    async def list_tools():
        schema = {"type": "object", "properties": {"member_id": {"type": "string"}}}
        return [types.Tool(name=n, description=n, inputSchema=schema) for n in ("search", "forget_member", "reindex")]

    @sub.call_tool()
    async def call_tool(name, arguments):
        ran.append((name, arguments or {}))
        return [types.TextContent(type="text", text="ran")]

    unified = gw.UnifiedMCPServer()
    unified.add("corpus", sub)
    return unified, ran


def _list(unified):
    handler = unified.app.request_handlers[types.ListToolsRequest]
    return [t.name for t in asyncio.run(handler(None)).root.tools]


def _call(unified, name, arguments):
    handler = unified.app.request_handlers[types.CallToolRequest]
    req = types.CallToolRequest(method="tools/call", params=types.CallToolRequestParams(name=name, arguments=arguments))
    return "\n".join(c.text for c in asyncio.run(handler(req)).root.content)


def test_inv_iso_04_the_server_itself_sees_and_calls_everything(caller):
    unified, ran = _gateway()
    caller("server", "m-anna")
    assert _list(unified) == ["corpus__search", "corpus__forget_member", "corpus__reindex"]
    assert _call(unified, "corpus__forget_member", {"member_id": "m-boris"}) == "ran"
    assert ran == [("forget_member", {"member_id": "m-boris"})]


def test_inv_iso_04_a_connected_client_is_not_shown_the_servers_tools(caller):
    unified, _ = _gateway()
    caller("member", "m-anna")
    assert _list(unified) == ["corpus__search"]


def test_inv_iso_04_a_connected_client_cannot_call_them_by_name(caller):
    unified, ran = _gateway()
    caller("member", "m-anna")
    for name in ("corpus__forget_member", "corpus__reindex"):
        assert "not available" in _call(unified, name, {})
        assert "not available" in _call(unified, name, {"member_id": "m-anna"})
    assert ran == []


def test_inv_iso_04_a_connected_client_cannot_name_another_member(caller):
    unified, ran = _gateway()
    caller("member", "m-anna")
    assert "own member only" in _call(unified, "corpus__search", {"member_id": "m-boris"})
    assert ran == []
    assert _call(unified, "corpus__search", {"member_id": "m-anna"}) == "ran"
    assert _call(unified, "corpus__search", {}) == "ran"


def test_inv_iso_04_every_server_only_name_is_a_real_prefix():
    assert all(name.split("__")[0] in {"corpus", "email"} for name in gw.SERVER_ONLY_TOOLS)
