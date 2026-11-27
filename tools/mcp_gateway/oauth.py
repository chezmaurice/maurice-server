"""OAuth 2.1 implementation for the Maurice MCP gateway.

Single-user-per-token, in-memory OAuth with PKCE support for Claude.ai remote MCP.
"""

from __future__ import annotations

import base64
import hashlib
import html as html_lib
import logging
import os
import secrets
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import quote, urlsplit

import httpx
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import HTMLResponse, JSONResponse, RedirectResponse
from starlette.routing import Route

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

MAURICE_SERVER_URL = os.environ.get("MAURICE_SERVER_URL", "http://127.0.0.1:3001")

AUTH_CODE_LIFETIME = 600  # 10 minutes (Claude.ai can be slow)
ACCESS_TOKEN_LIFETIME = 3600  # 1 hour
REFRESH_TOKEN_LIFETIME = 30 * 24 * 3600  # 30 days
MAX_REGISTERED_CLIENTS = 500

TEMPLATES_DIR = Path(__file__).parent / "templates"

# ---------------------------------------------------------------------------
# In-memory storage (cleared on restart — Claude.ai simply re-auths)
# ---------------------------------------------------------------------------


@dataclass
class AuthCode:
    code: str
    client_id: str
    redirect_uri: str
    code_challenge: str
    scope: str
    created_at: float = field(default_factory=time.time)
    used: bool = False
    member_id: str = ""
    # The member's own token, which authorised this: the grant lives as long
    # as it does (`_grant_alive`).
    member_token: str = ""


@dataclass
class TokenRecord:
    access_token: str
    refresh_token: str
    client_id: str
    scope: str
    issued_at: float = field(default_factory=time.time)
    expires_in: int = ACCESS_TOKEN_LIFETIME
    member_id: str = ""
    member_token: str = ""
    # When the member first authorised this client: a refresh renews the
    # tokens, not this date.
    granted_at: float = field(default_factory=time.time)


# code -> AuthCode
auth_codes: dict[str, AuthCode] = {}
# refresh_token -> TokenRecord
refresh_tokens: dict[str, TokenRecord] = {}
# client_id -> client metadata (from DCR)
registered_clients: dict[str, dict[str, Any]] = {}

# ---------------------------------------------------------------------------
# PKCE helpers
# ---------------------------------------------------------------------------


def _base64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def verify_pkce(code_verifier: str, code_challenge: str) -> bool:
    computed = _base64url_encode(hashlib.sha256(code_verifier.encode("ascii")).digest())
    return secrets.compare_digest(computed, code_challenge)


# ---------------------------------------------------------------------------
# Opaque access token storage
# ---------------------------------------------------------------------------

# access_token -> {client_id, scope, created_at, member_id}
access_tokens: dict[str, dict[str, Any]] = {}


def _issue_access_token(client_id: str, scope: str, member_id: str = "", member_token: str = "") -> str:
    _purge_expired()
    token = secrets.token_hex(32)
    access_tokens[token] = {
        "client_id": client_id,
        "scope": scope,
        "created_at": time.time(),
        "member_id": member_id,
        "member_token": member_token,
    }
    return token


def _purge_expired() -> None:
    """Forget what has lapsed: access tokens, refresh tokens, codes."""
    now = time.time()
    for tok in [k for k, v in access_tokens.items() if now - v["created_at"] > ACCESS_TOKEN_LIFETIME]:
        access_tokens.pop(tok, None)
    for tok in [k for k, v in refresh_tokens.items() if now - v.issued_at > REFRESH_TOKEN_LIFETIME]:
        refresh_tokens.pop(tok, None)
    for code in [k for k, v in auth_codes.items() if v.used or now - v.created_at > AUTH_CODE_LIFETIME]:
        auth_codes.pop(code, None)


def _grant_alive(member_id: str, member_token: str) -> bool:
    """Does the member token that authorised a grant still open that member's
    account? Asked of the server, remembered for a minute (`_MAUR_CACHE_TTL`):
    a token the member replaced or deleted, or an account that is gone, ends
    every client it had connected within that minute."""
    if not member_id or not member_token:
        return False
    return _validate_maurice_token(member_token) == member_id


def revoke_grants(member_token: str) -> None:
    """Forget every grant a member token authorised — and only those: a
    client the member connected since, with their new token, keeps its own."""
    for tok in [k for k, v in access_tokens.items() if v.get("member_token") == member_token]:
        access_tokens.pop(tok, None)
    for tok in [k for k, v in refresh_tokens.items() if v.member_token == member_token]:
        refresh_tokens.pop(tok, None)


# maur_* token -> (checked_at, member_id) cache, to avoid an HTTP round-trip
# to the Maurice server on every single MCP request.
_maur_cache: dict[str, tuple[float, str]] = {}
_MAUR_CACHE_TTL = 60  # seconds
_MAUR_CACHE_MAX = 2000  # entries; anyone can present a made-up token


def _validate_maurice_token(raw: str) -> str | None:
    """Validate a maur_* token against the Maurice server, returning member_id.

    Cached briefly. Lets the gateway accept member tokens directly (Bearer
    header clients) in addition to OAuth access tokens, so both Claude Desktop's
    custom-connector (OAuth) and raw-Bearer setups work.
    """
    now = time.time()
    hit = _maur_cache.get(raw)
    if hit and now - hit[0] < _MAUR_CACHE_TTL:
        return hit[1] or None
    try:
        # Loopback to the Maurice server, which serves TLS with a cert that may
        # be self-signed/expired behind the tunnel — verify=False is safe here.
        with httpx.Client(timeout=5.0, verify=False) as client:
            resp = client.get(
                f"{MAURICE_SERVER_URL}/api/users/me",
                headers={"Authorization": f"Bearer {raw}"},
            )
        mid = str(resp.json().get("id", "")) if resp.status_code == 200 else ""
    except Exception:
        logger.exception("maur token validation failed")
        return None
    if len(_maur_cache) >= _MAUR_CACHE_MAX:
        for key in [k for k, v in _maur_cache.items() if now - v[0] >= _MAUR_CACHE_TTL]:
            _maur_cache.pop(key, None)
        if len(_maur_cache) >= _MAUR_CACHE_MAX:
            _maur_cache.clear()
    _maur_cache[raw] = (now, mid)
    return mid or None


def _validate_access_token(token: str) -> dict | None:
    # Accept a static internal key for trusted loopback callers (the Maurice
    # server's own agentic tool loop). Such calls carry member scope in the
    # X-Maurice-Member-Id header (handled by MemberContextMiddleware), so the
    # static-key claims intentionally leave member_id empty.
    # MAURICE_OAUTH_PASSWORD only turns OAuth on (server.py): it is not a key.
    static_key = os.environ.get("MAURICE_MCP_TOKEN") or os.environ.get("AKITA_MCP_TOKEN")
    if static_key and secrets.compare_digest(token, static_key):
        return {"client_id": "_static", "scope": "mcp", "sub": "static-key", "member_id": ""}

    # Member token presented directly as a Bearer (not via OAuth): validate live.
    if token.startswith("maur_"):
        mid = _validate_maurice_token(token)
        if mid:
            return {"client_id": "_maurice", "scope": "mcp", "sub": mid, "member_id": mid}
        return None

    data = access_tokens.get(token)
    if not data:
        return None
    if time.time() - data["created_at"] > ACCESS_TOKEN_LIFETIME:
        access_tokens.pop(token, None)
        return None
    # The grant ends with the member token that made it.
    if not _grant_alive(data.get("member_id", ""), data.get("member_token", "")):
        revoke_grants(data.get("member_token", ""))
        access_tokens.pop(token, None)
        return None
    return {
        "client_id": data["client_id"],
        "scope": data["scope"],
        "created_at": data["created_at"],
        "member_id": data.get("member_id", ""),
    }


# ---------------------------------------------------------------------------
# Client credential helpers
# ---------------------------------------------------------------------------


def _verify_client(client_id: str, client_secret: str) -> bool:
    """Verify client credentials against registered clients."""
    client = registered_clients.get(client_id)
    if not client:
        return False
    stored_secret = client.get("client_secret", "")
    if not stored_secret:
        return False
    return secrets.compare_digest(str(client_secret), str(stored_secret))


def _extract_client_credentials(request: Request, body: dict) -> tuple[str, str]:
    """Extract client_id and client_secret from request (Basic auth or POST body)."""
    auth_header = request.headers.get("authorization", "")
    if auth_header.startswith("Basic "):
        try:
            decoded = base64.b64decode(auth_header[6:]).decode("utf-8")
            client_id, client_secret = decoded.split(":", 1)
            return client_id, client_secret
        except Exception:
            pass
    return str(body.get("client_id", "")), str(body.get("client_secret", ""))


# ---------------------------------------------------------------------------
# Endpoint handlers
# ---------------------------------------------------------------------------


def _external_base(request: Request) -> str:
    """Public base URL as seen by the client, honoring reverse-proxy headers.

    Behind the Maurice server / Cloudflare the gateway's own base_url is
    127.0.0.1:8710; the proxy forwards X-Forwarded-Proto/Host so OAuth metadata
    advertises the real https://foyer.example origin.
    """
    proto = request.headers.get("x-forwarded-proto") or request.url.scheme
    host = (
        request.headers.get("x-forwarded-host")
        or request.headers.get("host")
        or request.url.netloc
    )
    return f"{proto}://{host}".rstrip("/")


async def protected_resource_metadata(request: Request) -> JSONResponse:
    """GET /.well-known/oauth-protected-resource"""
    base = _external_base(request)
    # Extract the resource path suffix from the well-known URL if present
    # e.g. /.well-known/oauth-protected-resource/akita/corpus -> /akita/corpus
    path = request.url.path
    prefix = "/.well-known/oauth-protected-resource"
    resource_path = path[len(prefix):] if path.startswith(prefix) else ""
    resource = f"{base}{resource_path}" if resource_path else base

    return JSONResponse({
        "resource": resource,
        "authorization_servers": [base],
        "scopes_supported": ["mcp"],
        "bearer_methods_supported": ["header"],
    })


async def authorization_server_metadata(request: Request) -> JSONResponse:
    """GET /.well-known/oauth-authorization-server"""
    base = _external_base(request)
    return JSONResponse({
        "issuer": base,
        "authorization_endpoint": f"{base}/authorize",
        "token_endpoint": f"{base}/token",
        "registration_endpoint": f"{base}/register",
        "response_types_supported": ["code"],
        "grant_types_supported": ["authorization_code", "refresh_token"],
        "code_challenge_methods_supported": ["S256"],
        "scopes_supported": ["mcp"],
        "token_endpoint_auth_methods_supported": ["client_secret_post", "client_secret_basic"],
    })


# Where an authorization code may be sent. Registration is open (RFC 7591, as
# Claude's connector needs), so a client's own redirect_uris prove nothing — an
# attacker registers theirs. The code therefore only ever goes back to a known
# MCP client: Claude on the web, or a client on the member's own machine.
# MAURICE_OAUTH_REDIRECT_HOSTS adds hosts (comma-separated) for other clients.
_REDIRECT_HOSTS = {"claude.ai", "claude.com"}
_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "::1"}

_PAGE_HEADERS = {
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
}


def _redirect_allowed(client_id: str, redirect_uri: str) -> bool:
    client = registered_clients.get(client_id)
    if not client or redirect_uri not in (client.get("redirect_uris") or []):
        return False
    try:
        parts = urlsplit(redirect_uri)
        host = (parts.hostname or "").lower()
    except ValueError:
        return False
    if parts.scheme == "http":
        return host in _LOOPBACK_HOSTS
    extra = {
        h.strip().lower()
        for h in os.environ.get("MAURICE_OAUTH_REDIRECT_HOSTS", "").split(",")
        if h.strip()
    }
    return parts.scheme == "https" and host in (_REDIRECT_HOSTS | extra)


def _render_authorize(params: dict[str, str], error: str = "", status_code: int = 200) -> HTMLResponse:
    """The consent page, every value escaped: they all come from the URL."""
    page = (TEMPLATES_DIR / "authorize.html").read_text()
    for key in ("client_id", "redirect_uri", "state", "scope", "code_challenge", "code_challenge_method"):
        page = page.replace("{{" + key + "}}", html_lib.escape(params.get(key, ""), quote=True))
    client = registered_clients.get(params.get("client_id", ""), {})
    name = client.get("client_name") or params.get("client_id", "")
    page = page.replace("{{client_name}}", html_lib.escape(str(name), quote=True))
    page = page.replace(
        "{{redirect_host}}", html_lib.escape(urlsplit(params.get("redirect_uri", "")).hostname or "", quote=True)
    )
    if error:
        page = page.replace("<!-- ERROR -->", f'<p style="color:red">{html_lib.escape(error)}</p>')
    return HTMLResponse(page, status_code=status_code, headers=_PAGE_HEADERS)


def _refusal(message: str) -> HTMLResponse:
    body = f"<!doctype html><meta charset=utf-8><title>Refused</title><p>{html_lib.escape(message)}</p>"
    return HTMLResponse(body, status_code=400, headers=_PAGE_HEADERS)


async def authorize_get(request: Request) -> HTMLResponse:
    """GET /authorize — render consent page."""
    q = request.query_params
    params = {
        "client_id": q.get("client_id", ""),
        "redirect_uri": q.get("redirect_uri", ""),
        "state": q.get("state", ""),
        "scope": q.get("scope", "mcp"),
        "code_challenge": q.get("code_challenge", ""),
        "code_challenge_method": q.get("code_challenge_method", ""),
    }
    if not _redirect_allowed(params["client_id"], params["redirect_uri"]):
        logger.warning("Refused /authorize: client_id=%s", params["client_id"])
        return _refusal("This application is not allowed to connect to Maurice.")
    return _render_authorize(params)


async def authorize_post(request: Request) -> RedirectResponse | HTMLResponse:
    """POST /authorize — verify Maurice MCP token, issue auth code, redirect."""
    form = await request.form()
    submitted_token = str(form.get("token", ""))
    params = {
        "client_id": str(form.get("client_id", "")),
        "redirect_uri": str(form.get("redirect_uri", "")),
        "state": str(form.get("state", "")),
        "scope": str(form.get("scope", "mcp")),
        "code_challenge": str(form.get("code_challenge", "")),
        "code_challenge_method": "S256",
    }
    client_id = params["client_id"]
    redirect_uri = params["redirect_uri"]
    state = params["state"]
    scope = params["scope"]
    code_challenge = params["code_challenge"]

    if not _redirect_allowed(client_id, redirect_uri):
        logger.warning("Refused /authorize POST: client_id=%s", client_id)
        return _refusal("This application is not allowed to connect to Maurice.")

    def _render_error(message: str) -> HTMLResponse:
        return _render_authorize(params, error=message, status_code=403)

    if not submitted_token:
        return _render_error("Please enter your Maurice MCP token.")

    # Validate the token against the Maurice server
    member_id = ""
    try:
        async with httpx.AsyncClient(timeout=10.0, verify=False) as client:
            resp = await client.get(
                f"{MAURICE_SERVER_URL}/api/users/me",
                headers={"Authorization": f"Bearer {submitted_token}"},
            )
        if resp.status_code == 200:
            data = resp.json()
            member_id = str(data.get("id", ""))
        else:
            logger.warning("Token validation failed: HTTP %s", resp.status_code)
            return _render_error("Invalid token. Please check your Maurice MCP token.")
    except Exception:
        logger.exception("Error contacting Maurice server for token validation")
        return _render_error("Could not reach the Maurice server. Please try again.")

    if not member_id:
        return _render_error("Invalid token: could not identify member.")

    code = secrets.token_urlsafe(32)
    auth_codes[code] = AuthCode(
        code=code,
        client_id=str(client_id),
        redirect_uri=str(redirect_uri),
        code_challenge=str(code_challenge),
        scope=str(scope),
        member_id=member_id,
        member_token=submitted_token,
    )
    logger.info("Issued auth code for client_id=%s member_id=%s", client_id, member_id)

    sep = "&" if "?" in str(redirect_uri) else "?"
    location = f"{redirect_uri}{sep}code={quote(code, safe='')}"
    if state:
        location += f"&state={quote(state, safe='')}"
    return RedirectResponse(url=location, status_code=302)


async def token_endpoint(request: Request) -> JSONResponse:
    """POST /token — exchange code or refresh token for access token."""
    # Support both form-encoded and JSON bodies
    content_type = request.headers.get("content-type", "")
    if "application/json" in content_type:
        body = await request.json()
    else:
        form = await request.form()
        body = dict(form)

    grant_type = body.get("grant_type", "")

    # Validate client credentials
    client_id, client_secret = _extract_client_credentials(request, body)
    if not _verify_client(client_id, client_secret):
        logger.warning("Token request with invalid client credentials: client_id=%s", client_id)
        return JSONResponse(
            {"error": "invalid_client", "error_description": "Invalid client credentials"},
            status_code=401,
        )

    if grant_type == "authorization_code":
        return _handle_authorization_code(body, client_id)
    elif grant_type == "refresh_token":
        return _handle_refresh_token(body, client_id)
    else:
        return JSONResponse({"error": "unsupported_grant_type"}, status_code=400)


def _handle_authorization_code(body: dict, client_id: str) -> JSONResponse:
    code_value = body.get("code", "")
    code_verifier = body.get("code_verifier", "")
    redirect_uri = body.get("redirect_uri", "")

    record = auth_codes.get(code_value)
    if not record:
        return JSONResponse({"error": "invalid_grant", "error_description": "Unknown code"}, status_code=400)

    if record.used:
        return JSONResponse({"error": "invalid_grant", "error_description": "Code already used"}, status_code=400)

    if time.time() - record.created_at > AUTH_CODE_LIFETIME:
        return JSONResponse({"error": "invalid_grant", "error_description": "Code expired"}, status_code=400)

    if record.client_id != client_id:
        return JSONResponse({"error": "invalid_grant", "error_description": "client_id mismatch"}, status_code=400)

    if redirect_uri and redirect_uri != record.redirect_uri:
        return JSONResponse({"error": "invalid_grant", "error_description": "redirect_uri mismatch"}, status_code=400)

    if not verify_pkce(code_verifier, record.code_challenge):
        return JSONResponse({"error": "invalid_grant", "error_description": "PKCE verification failed"}, status_code=400)

    record.used = True

    if not _grant_alive(record.member_id, record.member_token):
        return JSONResponse({"error": "invalid_grant", "error_description": "The member's token no longer opens their account"}, status_code=400)

    access_token = _issue_access_token(record.client_id, record.scope, record.member_id, record.member_token)
    refresh_tok = secrets.token_urlsafe(48)
    token_record = TokenRecord(
        access_token=access_token,
        refresh_token=refresh_tok,
        client_id=record.client_id,
        scope=record.scope,
        member_id=record.member_id,
        member_token=record.member_token,
    )
    refresh_tokens[refresh_tok] = token_record
    logger.info("Issued tokens for client_id=%s member_id=%s", record.client_id, record.member_id)

    resp = {
        "access_token": access_token,
        "token_type": "Bearer",
        "expires_in": ACCESS_TOKEN_LIFETIME,
        "refresh_token": refresh_tok,
        "scope": record.scope,
    }
    return JSONResponse(resp, headers={"Cache-Control": "no-store"})


def _handle_refresh_token(body: dict, client_id: str) -> JSONResponse:
    old_refresh = body.get("refresh_token", "")
    record = refresh_tokens.pop(old_refresh, None)

    if not record:
        return JSONResponse({"error": "invalid_grant", "error_description": "Unknown refresh token"}, status_code=400)

    if record.client_id != client_id:
        return JSONResponse({"error": "invalid_grant", "error_description": "client_id mismatch"}, status_code=400)

    if time.time() - record.issued_at > REFRESH_TOKEN_LIFETIME:
        return JSONResponse({"error": "invalid_grant", "error_description": "Refresh token expired"}, status_code=400)

    # A refresh renews a grant that still stands: the member token behind it
    # must still open the account, and the member authorised this client at
    # most REFRESH_TOKEN_LIFETIME ago — after that they sign in again.
    if time.time() - record.granted_at > REFRESH_TOKEN_LIFETIME:
        return JSONResponse({"error": "invalid_grant", "error_description": "Refresh token expired"}, status_code=400)
    if not _grant_alive(record.member_id, record.member_token):
        revoke_grants(record.member_token)
        return JSONResponse({"error": "invalid_grant", "error_description": "The member's token no longer opens their account"}, status_code=400)

    access_token = _issue_access_token(record.client_id, record.scope, record.member_id, record.member_token)
    new_refresh = secrets.token_urlsafe(48)
    new_record = TokenRecord(
        access_token=access_token,
        refresh_token=new_refresh,
        client_id=record.client_id,
        scope=record.scope,
        member_id=record.member_id,
        member_token=record.member_token,
        granted_at=record.granted_at,
    )
    refresh_tokens[new_refresh] = new_record
    logger.info("Refreshed tokens for client_id=%s member_id=%s", record.client_id, record.member_id)

    return JSONResponse(
        {
            "access_token": access_token,
            "token_type": "Bearer",
            "expires_in": ACCESS_TOKEN_LIFETIME,
            "refresh_token": new_refresh,
            "scope": record.scope,
        },
        headers={"Cache-Control": "no-store"},
    )


async def register_endpoint(request: Request) -> JSONResponse:
    """POST /register — Dynamic Client Registration."""
    try:
        body = await request.json()
    except Exception:
        body = {}

    client_id = secrets.token_urlsafe(16)
    client_secret = secrets.token_urlsafe(32)

    # Build response — no null values (Claude.ai silently fails on nulls)
    client_meta: dict[str, Any] = {
        "client_id": client_id,
        "client_secret": client_secret,
        "client_id_issued_at": int(time.time()),
        "client_secret_expires_at": 0,  # never expires (required by RFC 7591)
        "redirect_uris": body.get("redirect_uris", []),
        "grant_types": body.get("grant_types", ["authorization_code", "refresh_token"]),
        "response_types": body.get("response_types", ["code"]),
        "token_endpoint_auth_method": "client_secret_post",
        "scope": body.get("scope", "mcp"),
    }

    # Only include client_name if provided
    if body.get("client_name"):
        client_meta["client_name"] = body["client_name"]

    # Registration is open, so it is bounded: past the limit the oldest
    # clients that hold no grant are forgotten (they register again).
    if len(registered_clients) >= MAX_REGISTERED_CLIENTS:
        live = {v["client_id"] for v in access_tokens.values()} | {v.client_id for v in refresh_tokens.values()}
        for old in [k for k in registered_clients if k not in live][: max(1, MAX_REGISTERED_CLIENTS // 10)]:
            registered_clients.pop(old, None)
    if len(registered_clients) >= MAX_REGISTERED_CLIENTS:
        return JSONResponse({"error": "temporarily_unavailable"}, status_code=503, headers={"Cache-Control": "no-store"})
    registered_clients[client_id] = client_meta
    logger.info("Registered client: %s (name=%s)", client_id, client_meta.get("client_name", ""))

    return JSONResponse(
        client_meta,
        status_code=201,
        headers={"Cache-Control": "no-store"},
    )


# ---------------------------------------------------------------------------
# Route builder
# ---------------------------------------------------------------------------


def build_oauth_routes() -> list[Route]:
    return [
        Route("/.well-known/oauth-protected-resource", protected_resource_metadata, methods=["GET"]),
        # RFC 9728: path-aware well-known — /.well-known/oauth-protected-resource/akita/corpus
        Route("/.well-known/oauth-protected-resource/{path:path}", protected_resource_metadata, methods=["GET"]),
        Route("/.well-known/oauth-authorization-server", authorization_server_metadata, methods=["GET"]),
        Route("/.well-known/oauth-authorization-server/{path:path}", authorization_server_metadata, methods=["GET"]),
        Route("/authorize", authorize_get, methods=["GET"]),
        Route("/authorize", authorize_post, methods=["POST"]),
        Route("/token", token_endpoint, methods=["POST"]),
        Route("/register", register_endpoint, methods=["POST"]),
    ]


# ---------------------------------------------------------------------------
# OAuth middleware (replaces BearerAuthMiddleware)
# ---------------------------------------------------------------------------

# Paths that don't require authentication
OPEN_PATHS = frozenset({
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-authorization-server",
    "/authorize",
    "/token",
    "/register",
    "/healthz",
})


class OAuthMiddleware(BaseHTTPMiddleware):
    """Validate JWT access tokens on MCP routes."""

    def __init__(self, app, open_paths: frozenset[str] | None = None) -> None:
        super().__init__(app)
        self.open_paths = open_paths or OPEN_PATHS

    async def dispatch(self, request: Request, call_next):
        from tools.shared.context import caller_var, member_id_var

        path = request.url.path

        # Allow open paths, root index, and path-aware well-known URLs (RFC 9728)
        if (
            path in self.open_paths
            or path == "/"
            or path.rstrip("/") == ""
            or path.startswith("/.well-known/oauth-")
        ):
            return await call_next(request)

        # Extract Bearer token
        auth_header = request.headers.get("authorization", "")
        if not auth_header.startswith("Bearer "):
            logger.warning("No Bearer token for %s %s", request.method, path)
            return self._unauthorized(request)

        token = auth_header[7:]
        claims = _validate_access_token(token)
        if claims is None:
            logger.warning("Refused token for %s %s", request.method, path)
            return self._unauthorized(request)

        logger.info("Authenticated %s %s (sub=%s member_id=%s)", request.method, path, claims.get("sub"), claims.get("member_id"))
        # Attach claims to request state for downstream use
        request.state.oauth_claims = claims

        # Who this is, for the tools: the server itself (its static key) or a
        # client from outside. What the server may call and a member's client
        # may not is decided on this (tools/mcp_gateway/server.py).
        caller_ctx = caller_var.set("server" if claims.get("client_id") == "_static" else "member")
        try:
            # Set member_id contextvar directly from token claims (bypasses X-Maurice-Member-Id header)
            mid = claims.get("member_id", "")
            if mid:
                token_ctx = member_id_var.set(mid)
                try:
                    response = await call_next(request)
                finally:
                    member_id_var.reset(token_ctx)
                return response

            return await call_next(request)
        finally:
            caller_var.reset(caller_ctx)

    def _unauthorized(self, request: Request) -> JSONResponse:
        base = _external_base(request)
        # Use path-aware well-known URL (RFC 9728) so the resource field
        # matches the actual MCP endpoint Claude.ai is trying to access
        path = request.url.path.rstrip("/")
        resource_url = f"{base}/.well-known/oauth-protected-resource{path}"
        return JSONResponse(
            {"error": "unauthorized"},
            status_code=401,
            headers={
                "WWW-Authenticate": f'Bearer resource_metadata="{resource_url}"',
            },
        )
