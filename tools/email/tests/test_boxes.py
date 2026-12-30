"""Several mailboxes behind one login (boxes.py): a shared one is not read
without a yes, one left out is neither walked, sorted for reading nor searched,
and one alone can be forgotten — even what was moved out of it since."""

from __future__ import annotations

from dataclasses import replace

import pytest

from tools.email.boxes import Choice, left_out, own_root, shared_box

from .fakes import FakeIMAPClient, build_raw
from .test_scan import app_dir, icloud, make_service, store  # noqa: F401 — fixtures

pytestmark = pytest.mark.usefixtures("app_dir")
DESK = "~support@example.org"


def mail(n: int, tag: str) -> dict[int, bytes]:
    return {i: build_raw(f"{tag} {i}", f"{tag}{i}@example.com", "texte", message_id=f"<{tag}-{i}@x>") for i in range(1, n + 1)}


def with_choice(svc, choice: Choice | None):
    accounts = svc.accounts(member_id="id-alex")
    accounts[:] = [replace(a, choice=choice) if a.name == "icloud" else a for a in accounts]
    return accounts


def setup(tmp_path):
    client = icloud({"INBOX": mail(4, "ami"), "Jira": mail(2, "jira"), DESK: {}, f"{DESK}/Inbox": mail(5, "client"), f"{DESK}/Done": mail(3, "vieux")})
    return client, make_service(tmp_path, {"alex.example@icloud.com": client})


def scan(svc, accounts):
    return svc.scan_start(accounts, account="icloud", background=False)


def ids(tag: str) -> set[str]:
    return {m["id"] for m in store().messages() if m["message_id"].startswith(f"<{tag}-")}


def test_the_boxes_told_apart():
    assert shared_box(f"{DESK}/Done/2025") == DESK
    assert shared_box("support@example.org/Done") is None  # the member's own filing
    assert shared_box("Other Users.lea.INBOX", ".", ("Other Users.",)) == "Other Users.lea"
    assert shared_box("INBOX") is None
    assert own_root("INBOX.Work.2025", ".") == "INBOX.Work" and own_root("Jira/old") == "Jira"


def test_the_choice():
    assert not left_out(DESK, None)  # an account from before: read whole
    default = Choice()
    assert left_out(f"{DESK}/Inbox", default) and not left_out("INBOX", default)
    assert not left_out(f"{DESK}/Inbox", Choice(read=(DESK,)))
    assert left_out(f"{DESK}/Done/2025", Choice(read=(DESK,), skip=(f"{DESK}/Done",)))
    only_desk = Choice(read=(DESK,), skip=("",))
    assert left_out("INBOX", only_desk) and not left_out(f"{DESK}/Inbox", only_desk)
    assert left_out("Jira/old", Choice(skip=("Jira",))) and not left_out("Jira2", Choice(skip=("Jira",)))
    no_inbox = Choice(skip=("INBOX",), delimiter=".")
    assert left_out("INBOX", no_inbox) and not left_out("INBOX.Work", no_inbox)


def test_the_boxes_are_listed_with_what_is_read_and_held(tmp_path):
    _client, svc = setup(tmp_path)
    accounts = with_choice(svc, Choice())
    scan(svc, accounts)
    out = svc.list_boxes(accounts, "alex.example@icloud.com")
    assert [(b["key"], b["name"], b["shared"], b["read"], b["messages"]) for b in out["boxes"]] == [
        ("", "alex.example@icloud.com", False, True, 6), (DESK, "support@example.org", True, False, 0)]
    assert {f["key"]: f["messages"] for f in out["folders"]} == {"INBOX": 4, "Jira": 2}
    assert out["delimiter"] == "/"


def test_a_shared_box_is_walked_only_on_a_yes(tmp_path):
    client, svc = setup(tmp_path)
    scan(svc, with_choice(svc, Choice()))
    assert len(store().messages()) == 6
    assert not [a for n, a in client.calls if n == "examine" and str(a).startswith("~")]
    scan(svc, with_choice(svc, Choice(read=(DESK,))))
    assert len(store().messages()) == 14


def test_a_box_left_out_later_is_not_read_nor_reconciled_away_nor_searched(tmp_path):
    _client, svc = setup(tmp_path)
    scan(svc, with_choice(svc, None))
    accounts = with_choice(svc, Choice(skip=(DESK,)))
    svc.triage(accounts)
    with store()._connect() as conn:
        out = {r[0] for r in conn.execute("SELECT message FROM triage WHERE reason = 'box_left_out'")}
    assert out == ids("client") | ids("vieux")
    svc.reconcile_start(accounts, account="icloud", background=False)
    assert store().totals() == {"messages": 14, "locations": 14, "gone": 0}
    found = svc.search(accounts, account="icloud", folder="*")
    assert found["messages"] and not [m for m in found["messages"] if m["folder"].startswith("~")]


def test_one_box_forgotten_alone_with_what_was_moved_out_of_it(tmp_path):
    client, svc = setup(tmp_path)
    accounts = with_choice(svc, None)
    # One ticket also sits in the member's inbox: it stays.
    client.folders["INBOX"][9] = client.folders[f"{DESK}/Inbox"][1]
    scan(svc, accounts)
    kept = {m["id"] for m in store().messages() if m["message_id"] == "<client-1@x>"}
    # Two deleted at the desk, one of the member's own deleted too.
    del client.folders[f"{DESK}/Inbox"][2], client.folders[f"{DESK}/Done"][1], client.folders["INBOX"][3]
    svc.reconcile_start(accounts, account="icloud", background=False)
    assert store().totals()["gone"] == 3
    desk = (ids("client") | ids("vieux")) - kept
    r = svc.forget_mailbox(accounts, "alex.example@icloud.com", boxes=[DESK])
    assert set(r["gone"]) == desk and r["kept"] == 1
    assert {m["id"] for m in store().messages()} == ids("ami") | ids("jira") | kept
    assert len(ids("ami")) == 4
    assert not [f for f in store().folders_of("alex.example@icloud.com") if f.startswith("~")]
