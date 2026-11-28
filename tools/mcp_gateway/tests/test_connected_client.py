"""A member's connected client, through the gateway's real HTTP stack.

INV-ISO-14 — it holds what the server says that member may hold, and nothing
when the server cannot be asked.
INV-ISO-04 — a session answers only the caller that opened it.
INV-AUTH-06 — a client connected by OAuth is disconnected when the member's
token that authorised it no longer opens their account.
"""

from __future__ import annotations

import base64
import hashlib
import json
from contextlib import asynccontextmanager
from urllib.parse import parse_qs, urlsplit

import mcp.types as types
import pytest
from mcp.server.lowlevel.server import Server as MCPServer
from starlette.testclient import TestClient

from tools.mcp_gateway import access, oauth
from tools.mcp_gateway import server as gw

STATIC = "static-key-of-the-server"
HEADERS = {"Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
INIT = {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test", "version": "0"}}
CLAUDE = "https://claude.ai/api/mcp/auth_callback"


def _fake(prefix, names, ran):
    sub = MCPServer(prefix)

    @sub.list_tools()
    async def list_tools():
        return [types.Tool(name=n, description=n, inputSchema={"type": "object"}) for n in names]

    @sub.call_tool()
    async def call_tool(name, arguments):
        from tools.shared.context import get_member_id

        ran.append((f"{prefix}__{name}", get_member_id()))
        return [types.TextContent(type="text", text=f"ran for {get_member_id()}")]

    @asynccontextmanager
    async def factory():
        yield sub

    return gw.ToolSpec(name=prefix, context_factory=factory, server_getter=lambda s: s)


class FakeServer:
    """Stands for the Maurice server's /api/users/me: which member tokens
    open which account, today."""

    def __init__(self):
        self.tokens = {"maur_anna": "m-anna", "maur_ben": "m-ben"}

    def member_of(self, raw):
        return self.tokens.get(raw)


@pytest.fixture()
def gateway(monkeypatch):
    ran: list = []
    specs = [_fake("garden", ["create_note", "deploy_site"], ran), _fake("corpus", ["search"], ran)]
    server = FakeServer()

    class FakeAsyncClient:  # what /authorize uses to check the pasted token
        def __init__(self, *a, **k): ...
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False

        async def get(self, url, headers=None):
            mid = server.member_of((headers or {}).get("Authorization", "")[7:])

            class R:
                status_code = 200 if mid else 401
                def json(self_inner): return {"id": mid}
            return R()

    monkeypatch.setenv("MAURICE_MCP_TOKEN", STATIC)
    monkeypatch.delenv("MAURICE_OAUTH_REDIRECT_HOSTS", raising=False)
    monkeypatch.setattr(gw, "discover_tool_specs", lambda: specs)
    monkeypatch.setattr(oauth, "_validate_maurice_token", server.member_of)  # no cache: the server's word, now
    monkeypatch.setattr(oauth.httpx, "AsyncClient", FakeAsyncClient)
    oauth.registered_clients.clear()
    with TestClient(gw.build_app("/mcp", oauth=True), follow_redirects=False) as client:
        yield client, ran, server


def _rpc(client, token, method, params=None, session=None, rid=1, member=None):
    headers = dict(HEADERS, Authorization=f"Bearer {token}")
    if session:
        headers["Mcp-Session-Id"] = session
    if member:
        headers["X-Maurice-Member-Id"] = member
    body = {"jsonrpc": "2.0", "method": method, "params": params or {}}
    if rid is not None:
        body["id"] = rid
    return client.post("/mcp/", headers=headers, json=body)


def _result(resp):
    text = resp.text
    if "data:" in text:
        text = next(line[5:] for line in text.splitlines() if line.startswith("data:"))
    return json.loads(text)["result"]


def _session(client, token, member=None):
    resp = _rpc(client, token, "initialize", INIT, member=member)
    assert resp.status_code == 200, resp.text
    session = resp.headers["mcp-session-id"]
    _rpc(client, token, "notifications/initialized", session=session, rid=None, member=member)
    return session


def _names(client, token, member=None):
    session = _session(client, token, member)
    return [t["name"] for t in _result(_rpc(client, token, "tools/list", session=session, rid=2, member=member))["tools"]]


def _call(client, token, name, session=None, member=None):
    session = session or _session(client, token, member)
    resp = _rpc(client, token, "tools/call", {"name": name, "arguments": {}}, session=session, rid=3, member=member)
    if resp.status_code != 200:
        return resp
    return "\n".join(c["text"] for c in _result(resp)["content"])


# ── INV-ISO-14 ───────────────────────────────────────────────────────────

EVERYDAY = {"garden__create_note", "corpus__search"}


def test_inv_iso_14_a_connected_client_lists_only_what_the_server_lets_its_member_hold(gateway, server_says):
    client, _, _ = gateway
    server_says.held = {"m-anna": EVERYDAY | {"garden__deploy_site"}, "m-ben": EVERYDAY}
    assert set(_names(client, "maur_anna")) == EVERYDAY | {"garden__deploy_site"}
    assert set(_names(client, "maur_ben")) == EVERYDAY


def test_inv_iso_14_a_connected_client_cannot_call_by_name_what_its_member_may_not_hold(gateway, server_says):
    client, ran, _ = gateway
    server_says.held = {"m-ben": EVERYDAY}
    assert "not available" in _call(client, "maur_ben", "garden__deploy_site")
    assert ran == []
    assert _call(client, "maur_ben", "garden__create_note") == "ran for m-ben"


def test_inv_iso_14_the_server_itself_is_not_asked_and_holds_everything(gateway, server_says):
    client, _, _ = gateway
    server_says.held = {}
    assert len(_names(client, STATIC, member="m-ben")) == 3
    assert _call(client, STATIC, "garden__deploy_site", member="m-ben") == "ran for m-ben"
    assert server_says.asked == []


def test_inv_iso_14_when_the_server_cannot_be_asked_a_connected_client_holds_nothing(gateway, server_says):
    client, ran, _ = gateway
    server_says.reachable = False
    assert _names(client, "maur_anna") == []
    assert "not available" in _call(client, "maur_anna", "garden__create_note")
    assert ran == []


def test_inv_iso_14_a_grant_taken_back_is_felt_once_the_minute_has_passed(gateway, server_says, monkeypatch):
    client, _, _ = gateway
    server_says.held = {"m-anna": EVERYDAY | {"garden__deploy_site"}}
    assert _call(client, "maur_anna", "garden__deploy_site") == "ran for m-anna"
    server_says.held = {"m-anna": EVERYDAY}
    # Within the minute the answer is remembered and the server not asked again…
    asked = len(server_says.asked)
    assert _call(client, "maur_anna", "garden__deploy_site") == "ran for m-anna"
    assert len(server_says.asked) == asked
    # …after it, it is.
    monkeypatch.setattr(access, "_TTL", 0.0)
    assert "not available" in _call(client, "maur_anna", "garden__deploy_site")


# ── INV-ISO-04: sessions ─────────────────────────────────────────────────


def test_inv_iso_04_a_session_answers_only_the_member_who_opened_it(gateway):
    client, ran, _ = gateway
    annas = _session(client, "maur_anna")
    assert _call(client, "maur_anna", "garden__create_note", session=annas) == "ran for m-anna"
    ran.clear()
    refused = _call(client, "maur_ben", "garden__create_note", session=annas)
    assert refused.status_code == 404
    assert ran == []


def test_inv_iso_04_the_servers_session_for_one_member_does_not_serve_another(gateway):
    client, ran, _ = gateway
    annas = _session(client, STATIC, member="m-anna")
    assert _call(client, STATIC, "garden__create_note", session=annas, member="m-anna") == "ran for m-anna"
    ran.clear()
    assert _call(client, STATIC, "garden__create_note", session=annas, member="m-ben").status_code == 404
    # nor a member's client presenting the server's session id
    assert _call(client, "maur_anna", "garden__create_note", session=annas).status_code == 404
    assert ran == []


def test_inv_iso_04_a_session_id_the_gateway_never_gave_is_refused(gateway):
    client, ran, _ = gateway
    assert _call(client, "maur_anna", "garden__create_note", session="0" * 32).status_code == 404
    assert ran == []


def test_inv_iso_04_a_closed_session_is_gone(gateway):
    client, _, _ = gateway
    session = _session(client, "maur_anna")
    headers = dict(HEADERS, Authorization="Bearer maur_anna", **{"Mcp-Session-Id": session})
    assert client.delete("/mcp/", headers=headers).status_code == 200
    assert _call(client, "maur_anna", "garden__create_note", session=session).status_code == 404


def test_inv_iso_04_a_connected_client_without_a_member_calls_nothing(monkeypatch):
    from tools.shared import context

    a = context.caller_var.set("member")
    b = context.member_id_var.set(None)
    try:
        assert "names none" in gw.refusal_for_external("garden__create_note", {})
    finally:
        context.member_id_var.reset(b)
        context.caller_var.reset(a)


# ── INV-AUTH-06: OAuth grants ────────────────────────────────────────────


def _connect(client, member_token):
    """The whole connector dance: register, consent with the member's token,
    exchange the code. Returns (client_id, client_secret, tokens)."""
    reg = client.post("/register", json={"redirect_uris": [CLAUDE], "client_name": "Claude"}).json()
    verifier = "v" * 64
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    form = {"token": member_token, "client_id": reg["client_id"], "redirect_uri": CLAUDE, "state": "s",
            "scope": "mcp", "code_challenge": challenge}
    resp = client.post("/authorize", data=form)
    assert resp.status_code == 302, resp.text
    code = parse_qs(urlsplit(resp.headers["location"]).query)["code"][0]
    tokens = client.post("/token", data={"grant_type": "authorization_code", "code": code, "code_verifier": verifier,
                                          "redirect_uri": CLAUDE, "client_id": reg["client_id"],
                                          "client_secret": reg["client_secret"]})
    assert tokens.status_code == 200, tokens.text
    return reg["client_id"], reg["client_secret"], tokens.json()


def _refresh(client, cid, secret, refresh_token):
    return client.post("/token", data={"grant_type": "refresh_token", "refresh_token": refresh_token,
                                       "client_id": cid, "client_secret": secret})


def test_inv_auth_06_a_connected_client_works_while_the_members_token_does(gateway):
    client, _, _ = gateway
    cid, secret, tokens = _connect(client, "maur_anna")
    assert _call(client, tokens["access_token"], "garden__create_note") == "ran for m-anna"
    renewed = _refresh(client, cid, secret, tokens["refresh_token"])
    assert renewed.status_code == 200
    assert _call(client, renewed.json()["access_token"], "garden__create_note") == "ran for m-anna"


def test_inv_auth_06_revoking_the_members_token_disconnects_the_client_it_authorised(gateway):
    client, ran, server = gateway
    cid, secret, tokens = _connect(client, "maur_anna")
    session = _session(client, tokens["access_token"])
    del server.tokens["maur_anna"]  # the member deleted or replaced their token — or the account is gone
    assert _rpc(client, tokens["access_token"], "initialize", INIT).status_code == 401
    assert _call(client, tokens["access_token"], "garden__create_note", session=session).status_code == 401
    refused = _refresh(client, cid, secret, tokens["refresh_token"])
    assert refused.status_code == 400 and refused.json()["error"] == "invalid_grant"
    assert ran == []


def test_inv_auth_06_a_token_that_now_opens_another_account_does_not_keep_the_grant(gateway):
    client, _, server = gateway
    _, _, tokens = _connect(client, "maur_anna")
    server.tokens["maur_anna"] = "m-ben"
    assert _rpc(client, tokens["access_token"], "initialize", INIT).status_code == 401


def test_inv_auth_06_a_client_connected_with_the_new_token_keeps_its_own_grant(gateway):
    client, _, server = gateway
    _, _, old = _connect(client, "maur_anna")
    server.tokens["maur_anna2"] = "m-anna"
    del server.tokens["maur_anna"]
    _, _, new = _connect(client, "maur_anna2")
    assert _rpc(client, old["access_token"], "initialize", INIT).status_code == 401
    assert _call(client, new["access_token"], "garden__create_note") == "ran for m-anna"


def test_inv_auth_06_a_refresh_does_not_outlive_the_day_the_member_signed_in(gateway, monkeypatch):
    client, _, _ = gateway
    cid, secret, tokens = _connect(client, "maur_anna")
    record = oauth.refresh_tokens[tokens["refresh_token"]]
    renewed = _refresh(client, cid, secret, tokens["refresh_token"]).json()
    assert oauth.refresh_tokens[renewed["refresh_token"]].granted_at == record.granted_at
    oauth.refresh_tokens[renewed["refresh_token"]].granted_at -= oauth.REFRESH_TOKEN_LIFETIME + 1
    assert _refresh(client, cid, secret, renewed["refresh_token"]).status_code == 400


def test_inv_auth_02_the_oauth_password_is_not_a_key(monkeypatch):
    monkeypatch.setenv("MAURICE_MCP_TOKEN", STATIC)
    monkeypatch.setenv("AKITA_OAUTH_PASSWORD", "the-password")
    monkeypatch.setenv("MAURICE_OAUTH_PASSWORD", "the-password")
    assert oauth._validate_access_token("the-password") is None
    assert oauth._validate_access_token(STATIC)["client_id"] == "_static"


def test_registration_is_bounded(gateway, monkeypatch):
    client, _, _ = gateway
    monkeypatch.setattr(oauth, "MAX_REGISTERED_CLIENTS", 20)
    cid, _, _ = _connect(client, "maur_anna")
    for _ in range(60):
        assert client.post("/register", json={"redirect_uris": [CLAUDE]}).status_code == 201
    assert len(oauth.registered_clients) <= 20
    assert cid in oauth.registered_clients  # a client that holds a grant is kept


# ── INV-AUTH-05: the authorization code is single-use and short-lived ────


def _authorize(client, member_token):
    """Register and consent, stopping before the exchange: (registration, code, verifier)."""
    reg = client.post("/register", json={"redirect_uris": [CLAUDE], "client_name": "Claude"}).json()
    verifier = "w" * 64
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    resp = client.post("/authorize", data={"token": member_token, "client_id": reg["client_id"], "redirect_uri": CLAUDE,
                                           "state": "s", "scope": "mcp", "code_challenge": challenge})
    assert resp.status_code == 302, resp.text
    return reg, parse_qs(urlsplit(resp.headers["location"]).query)["code"][0], verifier


def _exchange(client, reg, code, verifier):
    return client.post("/token", data={"grant_type": "authorization_code", "code": code, "code_verifier": verifier,
                                       "redirect_uri": CLAUDE, "client_id": reg["client_id"],
                                       "client_secret": reg["client_secret"]})


def test_inv_auth_05_an_authorization_code_is_exchanged_once(gateway):
    gateway, _, _ = gateway
    reg, code, verifier = _authorize(gateway, "maur_anna")
    assert _exchange(gateway, reg, code, verifier).status_code == 200
    again = _exchange(gateway, reg, code, verifier)
    assert again.status_code == 400
    assert again.json()["error"] == "invalid_grant"
    assert "access_token" not in again.json()


def test_inv_auth_05_an_authorization_code_past_its_ten_minutes_is_refused(gateway):
    gateway, _, _ = gateway
    reg, code, verifier = _authorize(gateway, "maur_anna")
    oauth.auth_codes[code].created_at -= oauth.AUTH_CODE_LIFETIME + 1
    late = _exchange(gateway, reg, code, verifier)
    assert late.status_code == 400
    assert "access_token" not in late.json()


def test_inv_auth_05_a_code_is_worth_nothing_without_the_verifier_or_to_another_client(gateway):
    gateway, _, _ = gateway
    reg, code, verifier = _authorize(gateway, "maur_anna")
    assert _exchange(gateway, reg, code, "x" * 64).status_code == 400
    other = gateway.post("/register", json={"redirect_uris": [CLAUDE], "client_name": "Other"}).json()
    assert _exchange(gateway, other, code, verifier).status_code == 400
    assert _exchange(gateway, reg, "never-issued", verifier).status_code == 400
    # The right client with the right verifier is still served, once.
    assert _exchange(gateway, reg, code, verifier).status_code == 200
    assert _exchange(gateway, reg, code, verifier).status_code == 400
