"""What changes a mailbox, against a server that keeps what it is told."""

from __future__ import annotations

import pytest

from tools.email import acting
from tools.email.accounts import load_config
from tools.email.boxes import Choice
from tools.email.imap import MailboxError
from tools.email.server import ACTING, dispatch
from tools.email.service import EmailService

from .conftest import *  # noqa: F401,F403
from .fakes import FakeIMAPClient, build_raw


class Keeps(FakeIMAPClient):
    """As the other fake, and it may be written to."""

    def select_folder(self, folder, readonly=False):
        info = super().select_folder(folder, readonly=True)
        self.writable = not readonly
        return info

    def _write(self, *what):
        assert self.writable, "changed in a folder opened read-only"
        self.calls.append(what)

    def _carry(self, uids, target):
        for u in uids:
            self.folders[target][max(self.folders[target], default=0) + 1] = self.folders[self.selected].pop(u)

    def move(self, uids, target):
        self._write("move", self.selected, tuple(uids), target)
        self._carry(uids, target)

    def copy(self, uids, target):
        self._write("copy", tuple(uids), target)

    def uid_expunge(self, uids):
        self._write("uid_expunge", tuple(uids))

    def add_flags(self, uids, flags):
        self._write("add_flags", tuple(uids), tuple(flags))

    def remove_flags(self, uids, flags):
        self._write("remove_flags", tuple(uids), tuple(flags))

    def add_gmail_labels(self, uids, labels):
        self._write("add_labels", tuple(uids), tuple(labels))

    def remove_gmail_labels(self, uids, labels):
        self._write("remove_labels", tuple(uids), tuple(labels))

    def append(self, folder, raw, flags):
        self.calls.append(("append", folder, raw, tuple(flags)))

    def changes(self):
        return [c for c in self.calls if c[0] not in {"examine", "fetch", "search"}]


class Smtp:
    def __init__(self):
        self.sent = []

    def send_message(self, msg, from_addr, to_addrs):
        self.sent.append((msg, from_addr, to_addrs))
        return {}

    def quit(self):
        pass


def mailbox(tmp_path, *, gmail=False, caps=(b"IMAP4rev1", b"MOVE"), trash=True):
    inbox = {
        1: build_raw("Facture", "shop@example.com", "a", message_id="<1@x>"),
        2: build_raw("Bonjour", "lea@example.com", "b", message_id="<2@x>"),
    }
    folders = {"INBOX": inbox, "Archive": {}, "Sent": {}, "Achats": {}, **({"Trash": {}} if trash else {})}
    flags = {"Archive": (b"\\All" if gmail else b"\\Archive",), "Sent": (b"\\Sent",), "Trash": (b"\\Trash",)}
    client = Keeps(folders, flags, capabilities=caps)
    path = tmp_path / "email.toml"
    path.write_text(f'[[accounts]]\nmember = "alex"\naddress = "a.example@{"gmail.com" if gmail else "icloud.com"}"\n')
    svc = EmailService(load_config(path), client_factory=lambda acc: client)
    svc.smtp = Smtp()
    svc.smtp_factory = lambda acc: svc.smtp
    return client, svc, svc.config.accounts


M1, M2 = {"uid": 1, "message_id": "<1@x>"}, {"uid": 2, "message_id": "<2@x>"}


def test_each_function_declared_is_served(tmp_path):
    _, svc, accounts = mailbox(tmp_path)
    svc.accounts = lambda **_: accounts
    for tool in ACTING:
        assert tool.annotations.readOnlyHint is False
        with pytest.raises(MailboxError):  # reached, and refused for want of anything to act on
            dispatch(svc, tool.name, {"messages": [], "to": []}, member_id="m")


def test_archive_and_move_carry_the_messages_meant(tmp_path):
    client, svc, accounts = mailbox(tmp_path)
    r = svc.act(accounts, "archive", {"folder": "inbox", "messages": [M1]})
    assert (r["to"], [m["uid"] for m in r["done"]], r["not_found"]) == ("Archive", [1], [])
    assert r["summary"] == "1 → Archive: Facture"
    r = svc.act(accounts, "move", {"folder": "INBOX", "messages": [M2], "to": "Achats"})
    assert client.changes() == [("move", "INBOX", (1,), "Archive"), ("move", "INBOX", (2,), "Achats")]
    # And the next look is read-only again.
    svc.search(accounts)
    assert client.writable is False


def test_a_number_that_became_another_message_s_is_left_alone(tmp_path):
    client, svc, accounts = mailbox(tmp_path)
    r = svc.act(accounts, "delete", {"folder": "INBOX", "messages": [{"uid": 1, "message_id": "<old@x>"}, {"uid": 2, "message_id": None}, {"uid": 9, "message_id": "<9@x>"}]})
    assert (r["done"], r["not_found"], client.changes()) == ([], [1, 2, 9], [])
    with pytest.raises(MailboxError):
        svc.act(accounts, "delete", {"folder": "INBOX", "messages": [{"uid": 1}]})


def test_delete_goes_to_the_trash_and_never_further(tmp_path):
    client, svc, accounts = mailbox(tmp_path)
    assert svc.act(accounts, "delete", {"folder": "INBOX", "messages": [M1]})["to"] == "Trash"
    with pytest.raises(MailboxError, match="trash already"):
        svc.act(accounts, "delete", {"folder": "Trash", "messages": [M1]})
    # Asked as a move, it is the same.
    with pytest.raises(MailboxError, match="trash already"):
        svc.act(accounts, "move", {"folder": "Trash", "messages": [M1], "to": "Trash"})
    _, svc, accounts = mailbox(tmp_path, trash=False)
    with pytest.raises(MailboxError, match="no trash"):
        svc.act(accounts, "delete", {"folder": "INBOX", "messages": [M1]})


def test_a_server_without_move(tmp_path):
    client, svc, accounts = mailbox(tmp_path, caps=(b"IMAP4rev1", b"UIDPLUS"))
    svc.act(accounts, "archive", {"folder": "INBOX", "messages": [M1]})
    assert client.changes() == [("copy", (1,), "Archive"), ("add_flags", (1,), (b"\\Deleted",)), ("uid_expunge", (1,))]
    client, svc, accounts = mailbox(tmp_path, caps=(b"IMAP4rev1",))
    with pytest.raises(MailboxError, match="cannot move"):
        svc.act(accounts, "archive", {"folder": "INBOX", "messages": [M1]})
    assert client.changes() == []


def test_gmail_s_folder_of_everything_has_labels(tmp_path):
    client, svc, accounts = mailbox(tmp_path, gmail=True)
    client.folders["Archive"] = dict(client.folders["INBOX"])
    svc.act(accounts, "archive", {"messages": [M1]})
    svc.act(accounts, "move", {"messages": [M1], "to": "Achats"})
    svc.act(accounts, "delete", {"messages": [M2]})
    svc.act(accounts, "archive", {"folder": "INBOX", "messages": [M1]})
    assert client.changes() == [
        ("remove_labels", (1,), ("\\Inbox",)),
        ("add_labels", (1,), ("Achats",)), ("remove_labels", (1,), ("\\Inbox",)),
        ("move", "Archive", (2,), "Trash"),
        ("move", "INBOX", (1,), "Archive"),
    ]


def test_mark_read_and_back(tmp_path):
    client, svc, accounts = mailbox(tmp_path)
    svc.act(accounts, "mark_read", {"folder": "INBOX", "messages": [M1, M2]})
    svc.act(accounts, "mark_read", {"folder": "INBOX", "messages": [M1], "read": False})
    assert client.changes() == [("add_flags", (1, 2), (b"\\Seen",)), ("remove_flags", (1,), (b"\\Seen",))]


def test_a_mailbox_left_out_is_not_touched(tmp_path):
    from dataclasses import replace

    client, svc, accounts = mailbox(tmp_path)
    client.folders["~support@example.org/INBOX"] = {1: build_raw("x", "y@example.com", "z", message_id="<1@x>")}
    mine = [replace(accounts[0], choice=Choice(read=("INBOX",), skip=("Achats",), delimiter="/"))]
    with pytest.raises(MailboxError, match="left out"):
        svc.act(mine, "delete", {"folder": "~support@example.org/INBOX", "messages": [M1]})
    with pytest.raises(MailboxError, match="left out"):
        svc.act(mine, "move", {"folder": "INBOX", "messages": [M1], "to": "Achats"})
    assert client.changes() == []


def test_send_from_their_own_address(tmp_path):
    client, svc, accounts = mailbox(tmp_path)
    r = svc.act(accounts, "send", {"to": ["lea@example.com"], "cc": "tom@example.com", "subject": "Bon\njour", "text": "Merci, à bientôt."})
    (msg, sender, recipients), = svc.smtp.sent
    assert (sender, recipients, msg["From"]) == ("a.example@icloud.com", ["lea@example.com", "tom@example.com"], "a.example@icloud.com")
    assert msg["Subject"] == "Bon jour" and msg.get_content().strip() == "Merci, à bientôt."
    assert r["kept_in_sent"] and [c[:2] for c in client.changes()] == [("append", "Sent")]


def test_an_answer_follows_the_message_it_answers(tmp_path):
    _, svc, accounts = mailbox(tmp_path, gmail=True)
    svc.act(accounts, "send", {"to": ["lea@example.com"], "text": "Oui.", "reply_to": {"folder": "INBOX", **M2}})
    msg = svc.smtp.sent[0][0]
    assert (msg["Subject"], msg["In-Reply-To"], msg["References"]) == ("Re: Bonjour", "<2@x>", "<2@x>")
    with pytest.raises(MailboxError, match="nothing was sent"):
        svc.act(accounts, "send", {"to": ["lea@example.com"], "text": "Oui.", "reply_to": {"folder": "INBOX", "uid": 2, "message_id": "<1@x>"}})
    assert len(svc.smtp.sent) == 1


@pytest.mark.parametrize("bad", [
    {"to": []}, {"to": ["Léa <lea@example.com>"]}, {"to": ["a@example.com\nBcc: b@example.com"]},
    {"to": [f"p{i}@example.com" for i in range(21)]}, {"to": ["a@example.com, b@example.com"]}, {"to": ["a@example.com"], "text": " "},
])
def test_what_is_not_sent(tmp_path, bad):
    _, svc, accounts = mailbox(tmp_path)
    with pytest.raises(MailboxError):
        svc.act(accounts, "send", {"text": "x", **bad})
    assert svc.smtp.sent == []


def test_where_a_message_leaves_from(tmp_path):
    from dataclasses import replace

    _, _, (account,) = mailbox(tmp_path)
    assert acting.outgoing_servers(account) == [("smtp.mail.me.com", 587, "starttls")]
    own = replace(account, provider=None, host="imap.example.org")
    assert acting.outgoing_servers(own)[:2] == [("smtp.example.org", 465, "tls"), ("smtp.example.org", 587, "starttls")]
