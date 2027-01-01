"""What changes a mailbox: move, archive, mark read, delete, send.

Everything else in this tool looks and leaves no trace (``imap.py``). These
five are kept apart, and are called by one caller only: an action of a
project, for a member who switched the function on there and has just pressed
a button (``server/src/services/actions/tools.ts``). They are in the lists of
what neither a conversation nor a connected client may hold
(``EMAIL_SERVER_ONLY`` in toolFamilies.ts, ``SERVER_ONLY_TOOLS`` in the
gateway).

* **Only the message that was meant.** A UID kept for a few days may by then
  be another message's, so each one is named with its ``message_id`` too, and
  one that no longer matches is left alone and reported.
* **Nothing is erased.** Deleting moves to the trash; what is in the trash
  already is refused. No ``EXPUNGE`` but of the very messages a server without
  ``MOVE`` has just copied elsewhere.
* **A message is sent from the member's own address**, through the server
  that goes with their mailbox, over the same guarded connection.
"""

from __future__ import annotations

import re
import smtplib
import ssl
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import format_datetime, make_msgid
from typing import Any, Callable

from . import providers
from .accounts import Account, CredentialError, password_for
from .imap import MailboxError, PrivatePeerError, Session, _ssl_context, guarded_connection, log
from .message import envelope_summary, parse_message

MOST = 200  # messages in one call
RECIPIENTS = 20
BODY = 200_000
# The servers that keep a copy of what goes through them.
KEEPS_SENT = {"gmail", "proton"}
_ADDRESS = re.compile(r"^[^@\s<>,;:\"()\[\]\\]+@[^@\s<>,;:\"()\[\]\\]+\.[^@\s<>,;:\"()\[\]\\]+$")


def _asked(messages: Any) -> dict[int, str | None]:
    if not isinstance(messages, list) or not messages:
        raise MailboxError("messages is a list of { uid, message_id }, as search gives them")
    if len(messages) > MOST:
        raise MailboxError(f"{MOST} messages at most in one call")
    out: dict[int, str | None] = {}
    for m in messages:
        if not isinstance(m, dict) or "message_id" not in m:
            raise MailboxError("each message is { uid, message_id }, as search gives them")
        try:
            uid = int(m["uid"])
        except (KeyError, TypeError, ValueError) as exc:
            raise MailboxError("each message is { uid, message_id }, as search gives them") from exc
        out[uid] = str(m["message_id"]).strip() if m["message_id"] else None
    return out


def _few(found: list[dict[str, Any]]) -> str:
    subjects = [" ".join(m["subject"].split())[:60] or "—" for m in found[:3]]
    return "; ".join(subjects) + (f" (+{len(found) - 3})" if len(found) > 3 else "")


def _change(session: Session, folder: str | None, messages: Any, do: Callable[[Any, str, list[int]], str | None]) -> dict[str, Any]:
    """Find the messages meant, open their folder for writing, and ``do``."""
    asked = _asked(messages)
    with session.lock:
        name = session.resolve_folder(folder)
        if session.left_out(name):
            raise MailboxError(f"{name!r} is a mailbox you left out")
        found = [m for m in session.envelopes(name, sorted(asked)) if (m["message_id"] or "").strip() == (asked[m["uid"]] or "")]
        target = None
        if found:
            client = session.client()
            # Read-write for this one command; the next look opens it read-only again.
            session._selected = None
            try:
                client.select_folder(name, readonly=False)
                target = do(client, name, [m["uid"] for m in found])
            except MailboxError:
                raise
            except Exception as exc:
                raise MailboxError(f"{session.account.address} refused the change in {name!r}: {exc}") from exc
    done = {m["uid"] for m in found}
    return {
        "account": session.account.name,
        "folder": name,
        **({"to": target} if target else {}),
        "done": [{"uid": m["uid"], "message_id": m["message_id"], "subject": m["subject"]} for m in found],
        "not_found": [uid for uid in asked if uid not in done],
        "summary": f"{len(found)}{f' → {target}' if target else ''}{': ' + _few(found) if found else ''}",
    }


def _by_role(session: Session, role: str) -> str | None:
    return next((f.name for f in session.folders() if f.role == role and f.selectable and not session.left_out(f.name)), None)


def _carry(session: Session, client: Any, uids: list[int], target: str) -> None:
    caps = session.capabilities()
    if b"MOVE" in caps:
        client.move(uids, target)
    elif b"UIDPLUS" in caps:
        # The long way round: these UIDs alone are taken out of the folder.
        client.copy(uids, target)
        client.add_flags(uids, [b"\\Deleted"])
        client.uid_expunge(uids)
    else:
        raise MailboxError(f"{session.account.address} has a server that cannot move messages safely; nothing was changed")


def _everything(session: Session, name: str) -> bool:
    """Gmail's \\All folder: a message is not *in* it, it only carries labels."""
    return session.account.gmail and any(f.name == name and f.role == "all" for f in session.folders())


def move(session: Session, folder: str | None, messages: Any, to: str) -> dict[str, Any]:
    with session.lock:
        target = session.resolve_folder(str(to or "").strip() or "?")
        role = next((f.role for f in session.folders() if f.name == target), None)
        if session.left_out(target):
            raise MailboxError(f"{target!r} is a mailbox you left out")
    if role == "all":
        return archive(session, folder, messages)
    if role == "trash":
        return delete(session, folder, messages)

    def do(client: Any, name: str, uids: list[int]) -> str:
        if name == target:
            raise MailboxError("they are in that folder already")
        if _everything(session, name) and role is None:
            client.add_gmail_labels(uids, [target])
            client.remove_gmail_labels(uids, ["\\Inbox"])
        else:
            _carry(session, client, uids, target)
        return target

    return _change(session, folder, messages, do)


def archive(session: Session, folder: str | None, messages: Any) -> dict[str, Any]:
    with session.lock:
        target = _by_role(session, "all" if session.account.gmail else "archive") or _by_role(session, "archive")
    if not target:
        raise MailboxError(f"{session.account.address} has no archive folder: move the messages to a folder by its name instead")

    def do(client: Any, name: str, uids: list[int]) -> str:
        if _everything(session, name):
            client.remove_gmail_labels(uids, ["\\Inbox"])
        elif name == target:
            raise MailboxError("they are archived already")
        else:
            _carry(session, client, uids, target)
        return target

    return _change(session, folder, messages, do)


def delete(session: Session, folder: str | None, messages: Any) -> dict[str, Any]:
    with session.lock:
        target = _by_role(session, "trash")
    if not target:
        raise MailboxError(f"{session.account.address} has no trash folder, and nothing is erased from here")

    def do(client: Any, name: str, uids: list[int]) -> str:
        if name == target:
            raise MailboxError("they are in the trash already; only you can empty it, in your mail app")
        _carry(session, client, uids, target)
        return target

    return _change(session, folder, messages, do)


def mark_read(session: Session, folder: str | None, messages: Any, read: bool) -> dict[str, Any]:
    def do(client: Any, _name: str, uids: list[int]) -> None:
        (client.add_flags if read else client.remove_flags)(uids, [b"\\Seen"])

    return _change(session, folder, messages, do)


# ── sending ──────────────────────────────────────────────────────────────


class _Plain(smtplib.SMTP):
    def _get_socket(self, host: str, port: int, timeout: float) -> Any:
        return guarded_connection(host, port, timeout)


class _TLS(smtplib.SMTP_SSL):
    def _get_socket(self, host: str, port: int, timeout: float) -> Any:
        return self.context.wrap_socket(guarded_connection(host, port, timeout), server_hostname=host)


def outgoing_servers(account: Account) -> list[tuple[str, int, str]]:
    """Where this account's mail leaves from: the provider's, else by its
    IMAP host's name — ``imap.`` become ``smtp.``, then the host itself."""
    known = providers.PROVIDERS.get(account.provider or "")
    if known and known.host == account.host:
        return [known.smtp] if known.smtp else []
    names = [re.sub(r"^(imaps?|mail)\.", "smtp.", account.host), account.host]
    return [(host, port, how) for host in dict.fromkeys(names) for port, how in ((465, "tls"), (587, "starttls"))]


def default_smtp_factory(account: Account) -> Any:
    password = password_for(account)
    last: Exception | None = None
    for host, port, how in outgoing_servers(account):
        context = _ssl_context(account)
        try:
            # The machine's own name is not told to the server.
            if how == "tls":
                client: Any = _TLS(host, port, local_hostname="[127.0.0.1]", timeout=account.timeout_seconds, context=context)
            else:
                client = _Plain(host, port, local_hostname="[127.0.0.1]", timeout=account.timeout_seconds)
                client.starttls(context=context)
        except (PrivatePeerError, OSError, ssl.SSLError, smtplib.SMTPException) as exc:
            last = exc
            continue
        client.login(account.username, password)
        return client
    log.warning("no outgoing server for %s of %s: %s", account.name, account.member, last)
    raise MailboxError(f"the server that sends the mail of {account.address} could not be reached")


def _people(value: Any, what: str) -> list[str]:
    given = [value] if isinstance(value, str) else value or []
    if not isinstance(given, list):
        raise MailboxError(f"{what} is a list of addresses")
    out = [str(a).strip() for a in given]
    for a in out:
        if not _ADDRESS.match(a) or not a.isprintable():
            raise MailboxError(f"{what}: {a[:80]!r} is not an address alone, as name@example.org")
    return out


def send(
    session: Session,
    *,
    to: Any,
    cc: Any = None,
    subject: str = "",
    text: str = "",
    reply_to: Any = None,
    smtp_factory: Callable[[Account], Any] = default_smtp_factory,
) -> dict[str, Any]:
    account = session.account
    people, copies = _people(to, "to"), _people(cc, "cc")
    if not people:
        raise MailboxError("to is empty: say who the message goes to")
    if len(people) + len(copies) > RECIPIENTS:
        raise MailboxError(f"{RECIPIENTS} recipients at most")
    subject, text = " ".join(str(subject or "").split()), str(text or "")
    if not text.strip():
        raise MailboxError("the message is empty")
    if len(text) > BODY or len(subject) > 500:
        raise MailboxError("the message is too long")
    msg = EmailMessage()
    msg["From"], msg["To"] = account.address, ", ".join(people)
    if copies:
        msg["Cc"] = ", ".join(copies)
    if reply_to is not None:
        if not isinstance(reply_to, dict):
            raise MailboxError("reply_to is { folder, uid, message_id }")
        ((uid, meant),) = _asked([reply_to]).items()
        with session.lock:
            name = session.resolve_folder(reply_to.get("folder"))
            if session.left_out(name):
                raise MailboxError(f"{name!r} is a mailbox you left out")
            first = parse_message(session.header_and_text(name, uid, 1))
        was = envelope_summary(first)
        if not was["message_id"] or was["message_id"].strip() != meant:
            raise MailboxError("the message to answer is no longer there; nothing was sent")
        msg["In-Reply-To"] = was["message_id"]
        msg["References"] = " ".join(f"{first.get('References') or ''} {was['message_id']}".split())
        title = " ".join(was["subject"].split())
        subject = subject or (title if re.match(r"(?i)re\s*:", title) else f"Re: {title}")
    msg["Subject"] = subject
    msg["Date"] = format_datetime(datetime.now(timezone.utc))
    msg["Message-ID"] = make_msgid(domain=account.address.rpartition("@")[2])
    msg.set_content(text)
    try:
        client = smtp_factory(account)
    except CredentialError as exc:
        raise MailboxError(str(exc)) from exc
    except smtplib.SMTPException as exc:
        raise MailboxError(f"the server that sends the mail of {account.address} refused the login: {exc}") from exc
    try:
        refused = client.send_message(msg, from_addr=account.address, to_addrs=people + copies)
    except smtplib.SMTPException as exc:
        raise MailboxError(f"the message was refused: {exc}") from exc
    finally:
        try:
            client.quit()
        except Exception:  # sent or refused already
            pass
    # It has left: whatever happens from here on is no failure to send.
    kept = account.provider in KEEPS_SENT
    if not kept:
        try:
            with session.lock:
                sent = _by_role(session, "sent")
                if sent:
                    session.client().append(sent, msg.as_bytes(), [b"\\Seen"])
                    kept = True
        except Exception as exc:  # noqa: BLE001
            log.warning("mailbox %s: the sent message was not kept: %s", account.name, type(exc).__name__)
    return {
        "account": account.name,
        "sent": True,
        "to": people,
        "cc": copies,
        "subject": subject,
        "message_id": str(msg["Message-ID"]),
        "kept_in_sent": kept,
        "refused": sorted(refused or {}),
        "summary": f"→ {', '.join((people + copies)[:3])}: {subject[:80]}",
    }
