"""Several mailboxes behind one login (30 December 2026).

A mail account can open more than its owner's mailbox: a support address a
team shares, a colleague's box delegated to them. IMAP serves those as
folders, among the member's own, and the walk took everything: tens of
thousands of a support desk's tickets became the member's correspondence.

A *box* is one of those mailboxes. It is told by the root of its folders:

* what the server declares in ``NAMESPACE`` as other people's or shared
  (RFC 2342): the prefix and the name after it is one box;
* a root folder named ``~someone@example.org`` — ContactOffice and Mailfence
  serve shared mailboxes so, and declare nothing.

Everything else is the member's own box, whose key is the empty string. A
folder named like an address without the ``~`` is taken for the member's own
filing.

The member's choice travels with the account: ``read`` names the shared boxes
to read, ``skip`` what is left out — a box, or one of their own folders with
all it holds. A shared box in neither is left out: it is never read without a
yes. An account with no choice at all (added before this existed, or from the
TOML file) is read whole, as it always was.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Iterable

OWN = ""
_TILDE = re.compile(r"^~[^\s@/]+@[^\s@/]+$")


@dataclass(frozen=True)
class Choice:
    read: tuple[str, ...] = ()
    skip: tuple[str, ...] = ()
    delimiter: str = "/"

    @classmethod
    def of(cls, raw: Any) -> "Choice | None":
        if not isinstance(raw, dict):
            return None
        def strings(v: Any) -> tuple[str, ...]:
            return tuple(str(x) for x in v if isinstance(x, str)) if isinstance(v, list) else ()
        return cls(strings(raw.get("read")), strings(raw.get("skip")), str(raw.get("delimiter") or "/"))


def under(folder: str, key: str, delimiter: str = "/") -> bool:
    """Whether a folder is this one, or inside it. Never for the own box, and
    the inbox alone for the inbox: many servers file every folder under it."""
    if key.upper() == "INBOX":
        return folder.upper() == "INBOX"
    return bool(key) and (folder == key or folder.startswith(key + delimiter))


def shared_box(folder: str, delimiter: str = "/", prefixes: Iterable[str] = ()) -> str | None:
    """The key of the shared box a folder belongs to; None for the member's own."""
    for prefix in prefixes:
        if prefix and folder.startswith(prefix):
            name = folder[len(prefix):].split(delimiter, 1)[0]
            return prefix + name if name else None
    root = folder.split(delimiter, 1)[0]
    return root if _TILDE.match(root) else None


def left_out(folder: str, choice: Choice | None, prefixes: Iterable[str] = ()) -> bool:
    """Whether the member's choice leaves this folder out."""
    if choice is None:
        return False
    if any(under(folder, key, choice.delimiter) for key in choice.skip):
        return True
    box = shared_box(folder, choice.delimiter, prefixes)
    if box is None:
        # A shared box kept by the choice is not "own", whatever the server
        # stopped declaring since.
        if any(under(folder, key, choice.delimiter) for key in choice.read):
            return False
        return OWN in choice.skip
    return box not in choice.read


def own_root(folder: str, delimiter: str = "/") -> str:
    """The folder of the member's that this one is filed under."""
    parts = folder.split(delimiter)
    return delimiter.join(parts[:2]) if parts[0].upper() == "INBOX" else parts[0]


def display_name(key: str, prefixes: Iterable[str] = ()) -> str:
    for prefix in prefixes:
        if prefix and key.startswith(prefix):
            return key[len(prefix):]
    return key[1:] if key.startswith("~") else key
