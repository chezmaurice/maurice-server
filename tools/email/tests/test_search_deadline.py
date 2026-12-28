"""A search answers in a few seconds, with or without every mailbox."""

from __future__ import annotations

import shutil
import socket
import ssl
import subprocess
import threading
import time

import pytest

from tools.email import service as service_mod
from tools.email.accounts import Account
from tools.email.imap import MailboxError, Session

from .fakes import FakeIMAPClient, build_raw
from .test_email import CONFIG, EmailService, gmail_client, icloud_client, load_config, write_config


class SlowClient(FakeIMAPClient):
    """A mail server that takes its time on every SEARCH."""

    delay = 0.05

    def search(self, criteria, charset=None):
        time.sleep(self.delay)
        return super().search(criteria, charset)


@pytest.fixture(autouse=True)
def short(monkeypatch):
    monkeypatch.setattr(service_mod, "SEARCH_SECONDS", 0.4)
    monkeypatch.setattr(service_mod, "FETCH_SECONDS", 0.3)


def service_with(tmp_path, icloud):
    clients = {"alex.example@icloud.com": icloud, "alex.example@gmail.com": gmail_client()}
    svc = EmailService(load_config(write_config(tmp_path, CONFIG)), client_factory=lambda acc: clients[acc.address])
    return svc, svc.accounts(member_id="id-alex")


def test_a_late_mailbox_does_not_hold_back_the_others(tmp_path):
    slow = SlowClient({"INBOX": {1: build_raw("A", "x@yz.example", "a")}})
    slow.delay = 2
    svc, alex = service_with(tmp_path, slow)
    started = time.monotonic()
    out = svc.search(alex)
    assert time.monotonic() - started < 1.5
    assert [m["subject"] for m in out["messages"]] == ["Votre commande"]
    assert list(out["unanswered"]) == ["icloud"] and "not complete" in out["incomplete"]
    assert "errors" not in out


def test_hundreds_of_folders_give_what_was_searched_in_time(tmp_path):
    folders = {f"Dossier {n:03}": {} for n in range(300)}
    folders["INBOX"] = {1: build_raw("Au début", "x@yz.example", "a")}
    svc, alex = service_with(tmp_path, SlowClient(folders))
    started = time.monotonic()
    out = svc.search(alex, account="icloud", folder="*")
    assert time.monotonic() - started < 1.5
    # The inbox is looked at first, whatever the server lists first.
    assert [m["subject"] for m in out["messages"]] == ["Au début"]
    assert "of its 301 folders" in out["unanswered"]["icloud"]


def test_a_complete_search_says_nothing_of_it(tmp_path):
    svc, alex = service_with(tmp_path, icloud_client())
    out = svc.search(alex)
    assert len(out["messages"]) == 4 and "unanswered" not in out and "incomplete" not in out


def test_a_mailbox_in_use_is_not_waited_for(tmp_path):
    svc, alex = service_with(tmp_path, icloud_client())
    lock = svc._session(alex[0]).lock
    held, release = threading.Event(), threading.Event()

    def hold():
        with lock:
            held.set()
            release.wait(5)

    threading.Thread(target=hold, daemon=True).start()
    held.wait(2)
    try:
        out = svc.search(alex)
    finally:
        release.set()
    assert list(out["unanswered"]) == ["icloud"] and len(out["messages"]) == 1


@pytest.mark.parametrize("tls", [False, True])
def test_interrupting_frees_a_read_that_would_have_gone_on(tmp_path, tls):
    """The real IMAP client against a server that never answers its SEARCH."""
    wrap = None
    if tls:
        cert, key = tmp_path / "cert.pem", tmp_path / "key.pem"
        made = shutil.which("openssl") and subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost"],
            capture_output=True,
        ).returncode == 0
        if not made:
            pytest.skip("no openssl to make a certificate with")
        wrap = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        wrap.load_cert_chain(cert, key)
    listener = socket.create_server(("127.0.0.1", 0))

    def answer(conn):
        try:
            if wrap:
                conn = wrap.wrap_socket(conn, server_side=True)
            conn.sendall(b"* PREAUTH ready\r\n")
            for line in conn.makefile("rb"):
                tag, verb = line.split()[:2]
                if verb.upper() == b"UID":
                    continue  # silence
                if verb.upper() == b"CAPABILITY":
                    conn.sendall(b"* CAPABILITY IMAP4rev1\r\n")
                conn.sendall(b"* 0 EXISTS\r\n* OK [UIDVALIDITY 1] ok\r\n" + tag + b" OK done\r\n")
        except OSError:
            pass  # cut, as asked

    def serve():
        while True:
            try:
                conn, _ = listener.accept()
            except OSError:
                return
            threading.Thread(target=answer, args=(conn,), daemon=True).start()

    threading.Thread(target=serve, daemon=True).start()
    from imapclient import IMAPClient

    account = Account(name="a", member="a", address="a@example.org", provider=None, host="127.0.0.1", port=0,
                      security="tls", username="a", auth="password", gmail=False)
    session = Session(account, lambda _: IMAPClient(
        "127.0.0.1", port=listener.getsockname()[1], ssl=tls,
        ssl_context=ssl._create_unverified_context() if tls else None, timeout=30))
    try:
        for _ in range(2):  # and the mailbox can be used again afterwards
            assert session.examine("INBOX", refresh=True) == 1
            threading.Timer(0.3, session.interrupt).start()
            started = time.monotonic()
            with pytest.raises(MailboxError, match="search failed"):
                session.search("INBOX")
            assert 0.2 < time.monotonic() - started < 3
    finally:
        listener.close()
