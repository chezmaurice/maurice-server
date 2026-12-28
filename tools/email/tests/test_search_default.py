"""A search that names no account stays out of those the member set aside."""

from __future__ import annotations

import pytest

from tools.email.accounts import _account
from tools.email.imap import MailboxError

from .test_email import CONFIG, EmailService, gmail_client, icloud_client, load_config, write_config

ASIDE = 'address = "alex.example@gmail.com"\nsearch_default = false'


def service(tmp_path, config, opened):
    clients = {"alex.example@icloud.com": icloud_client, "alex.example@gmail.com": gmail_client}

    def factory(acc):
        opened.append(acc.name)
        return clients[acc.address]()

    svc = EmailService(load_config(write_config(tmp_path, config)), client_factory=factory)
    return svc, svc.accounts(member_id="id-alex")


def test_an_account_set_aside_is_not_opened_unless_named(tmp_path):
    opened: list[str] = []
    svc, alex = service(tmp_path, CONFIG.replace('address = "alex.example@gmail.com"', ASIDE), opened)
    out = svc.search(alex)
    assert opened == ["icloud"]
    assert out["not_searched"] == ["gmail"] and "offer" in out["not_searched_note"]

    named = svc.search(alex, account="gmail")
    assert [m["subject"] for m in named["messages"]] == ["Votre commande"]
    assert "not_searched" not in named

    every = svc.search(alex, account="*")
    assert len(every["messages"]) == 4 and "not_searched" not in every


def test_every_account_is_searched_until_one_is_set_aside(tmp_path):
    svc, alex = service(tmp_path, CONFIG, [])
    out = svc.search(alex)
    assert len(out["messages"]) == 4 and "not_searched" not in out


def test_all_set_aside_asks_which(tmp_path):
    config = CONFIG.replace("[[accounts]]", "[[accounts]]\nsearch_default = false")
    svc, alex = service(tmp_path, config, [])
    with pytest.raises(MailboxError, match="ask which: icloud, gmail"):
        svc.search(alex)


def test_the_choice_made_in_the_app_reaches_the_account():
    made = _account({"member": "id-alex", "address": "alex.example@icloud.com", "search_default": False}, set())
    assert made.search_default is False and made.describe()["searched_by_default"] is False
