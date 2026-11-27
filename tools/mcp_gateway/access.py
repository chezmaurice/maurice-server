"""What a member's connected client may hold — asked of the Maurice server.

The server decides, turn by turn, which tools a conversation holds
(server/src/services/toolFamilies.ts). A client that connects to the gateway
from outside with a member's token never passes through that, so the gateway
asks the server the same question for it: of these tool names, which may this
member hold? The rule stays in one place — the server — and the answer is
remembered for a minute, so that a grant taken back is felt within one.

When the server cannot be asked, the answer is "none": a connected client
then lists and calls nothing until it can.
"""

from __future__ import annotations

import logging
import os
import time
import urllib.parse
from typing import Iterable

import httpx

logger = logging.getLogger(__name__)

_TTL = 60.0  # seconds a verdict is kept
_MAX_MEMBERS = 2000

# member_id -> {tool name -> (asked_at, held)}
_verdicts: dict[str, dict[str, tuple[float, bool]]] = {}
_server_base: str | None = None


def _server_bases() -> list[str]:
    """Where this household's server listens: TLS on the Mac (its own
    certificate), plain HTTP in the container — try both on loopback, as the
    email tool does (tools/email/accounts.py). ``MAURICE_API_BASE`` settles it."""
    base = os.environ.get("MAURICE_API_BASE")
    if base:
        return [base.rstrip("/")]
    port = os.environ.get("PORT") or "3001"
    return [f"https://127.0.0.1:{port}", f"http://127.0.0.1:{port}"]


async def _ask_server(member_id: str, names: list[str]) -> set[str] | None:
    """The names the server lets this member hold, or None when it could not
    be asked."""
    global _server_base
    token = os.environ.get("MAURICE_MCP_TOKEN") or os.environ.get("AKITA_MCP_TOKEN")
    if not token:
        logger.warning("no MAURICE_MCP_TOKEN: the server cannot be asked what a connected client may hold")
        return None
    path = f"/api/local/tool-access/{urllib.parse.quote(member_id, safe='')}"
    headers = {"Host": "localhost", "X-Maurice-Tool-Token": token}
    for base in [_server_base] if _server_base else _server_bases():
        try:
            # Loopback, to a certificate that is this machine's own.
            async with httpx.AsyncClient(timeout=5.0, verify=False) as client:
                resp = await client.post(base + path, json={"names": names}, headers=headers)
            if resp.status_code != 200:
                logger.warning("tool-access: the server answered %s", resp.status_code)
                return None
            held = resp.json().get("held")
            if not isinstance(held, list):
                return None
            _server_base = base
            return {str(n) for n in held}
        except (httpx.HTTPError, OSError, ValueError) as exc:
            logger.debug("tool-access: %s unreachable (%s)", base, exc)
    _server_base = None
    logger.warning("tool-access: the server could not be reached")
    return None


async def held_by(member_id: str | None, names: Iterable[str]) -> set[str]:
    """Of `names`, those this member's connected client may hold. Empty for no
    member, and for a server that cannot be asked."""
    names = list(dict.fromkeys(names))
    if not member_id or not names:
        return set()
    now = time.time()
    known = _verdicts.get(member_id, {})
    stale = [n for n in names if n not in known or now - known[n][0] >= _TTL]
    if stale:
        answer = await _ask_server(member_id, stale)
        if answer is None:
            # Not remembered: the next call asks again.
            return {n for n in names if n not in stale and known[n][1]}
        if member_id not in _verdicts and len(_verdicts) >= _MAX_MEMBERS:
            _verdicts.clear()
        known = _verdicts.setdefault(member_id, {})
        for n in stale:
            known[n] = (now, n in answer)
    return {n for n in names if known[n][1]}


def forget() -> None:
    """Drop every remembered verdict (tests)."""
    _verdicts.clear()
