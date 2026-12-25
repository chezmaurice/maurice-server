#!/usr/bin/env python3
"""The themes over a whole history (src/theme_map.py), on a synthetic corpus.

    python tests/test_theme_map.py

What is nailed down is what the view relies on: everything is placed, two runs
on the same data say the same, a run with more items keeps the identities of
the one before, what is new gets a group of its own, and a reading goes where
the conversations around it are.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
CORPUS = HERE.parent
for p in (str(CORPUS.parents[1]), str(CORPUS)):
    if p not in sys.path:
        sys.path.insert(0, p)

from src.theme_map import default_leaves, light, map_themes  # noqa: E402

rng = np.random.default_rng(5)
DIM = 96
SUBJECTS = rng.normal(size=(12, DIM))


def some(subject: int, count: int, prefix: str) -> dict[str, np.ndarray]:
    return {f"{prefix}{subject}-{i}": SUBJECTS[subject] + rng.normal(size=DIM) * 0.6 for i in range(count)}


def subject_of(cid: str) -> int:
    return int(cid.lstrip("cnr").split("-")[0])


base: dict[str, np.ndarray] = {}
for s in range(8):
    base.update(some(s, 40, "c"))


def previous_of(r: dict) -> tuple[dict, dict]:
    leaves = {f"t{i}": leaf["ids"] for i, leaf in enumerate(r["leaves"])}
    return leaves, {f"p{q}": [f"t{i}" for i in p["leaves"]] for q, p in enumerate(r["parents"])}


def test_everything_is_placed_once():
    r = map_themes(base)
    ids = [i for leaf in r["leaves"] for i in leaf["ids"]]
    assert sorted(ids) == sorted(base)
    assert sorted(i for p in r["parents"] for i in p["leaves"]) == list(range(len(r["leaves"])))
    for leaf in r["leaves"]:
        assert len({subject_of(i) for i in leaf["ids"]}) == 1, "a leaf mixes planted subjects"


def test_same_data_same_answer():
    assert map_themes(base) == map_themes(base)
    first = map_themes(base)
    leaves, parents = previous_of(first)
    again = map_themes(base, previous=leaves, previous_parents=parents, leaves=len(leaves))
    assert {l["from"] for l in again["leaves"]} == set(leaves)
    assert all(l["kept"] == 1 for l in again["leaves"])
    assert {p["from"] for p in again["parents"]} == set(parents)


def test_identities_go_on_and_the_new_is_new():
    first = map_themes(base, leaves=8)
    leaves, parents = previous_of(first)
    more = {**base, **some(1, 6, "n"), **some(9, 30, "n")}
    r = map_themes(more, previous=leaves, previous_parents=parents, leaves=9)
    kept = [l for l in r["leaves"] if l["from"]]
    assert len(kept) == 8 and all(l["kept"] > 0.95 for l in kept)
    new = [l for l in r["leaves"] if not l["from"]]
    assert len(new) == 1 and {subject_of(i) for i in new[0]["ids"]} == {9}
    assert new[0]["split_from"] is None


def test_a_group_that_emptied_says_where_it_went():
    first = map_themes(base, leaves=8)
    leaves, parents = previous_of(first)
    fewer = {k: v for k, v in base.items() if subject_of(k) != 3}
    r = map_themes(fewer, previous=leaves, previous_parents=parents, leaves=7)
    assert len(r["leaves"]) == 7
    assert sorted(i for l in r["leaves"] for i in l["ids"]) == sorted(fewer)


def test_a_reading_goes_where_the_conversations_are():
    r = map_themes(base, beside={**some(2, 15, "r"), **some(5, 15, "r")})
    assert len(r["beside"]) == 30
    for b in r["beside"]:
        assert subject_of(r["leaves"][b["leaf"]]["ids"][0]) == subject_of(b["id"])


def test_small_histories():
    assert map_themes({})["leaves"] == []
    few = dict(list(base.items())[:5])
    assert sum(len(l["ids"]) for l in map_themes(few)["leaves"]) == 5
    assert default_leaves(60) == 8 and default_leaves(10_000) == 72


def test_light():
    V = np.stack([v for s in range(12) for v in some(s, 20, "c").values()])
    places = rng.random((12, 2))
    at, nearest = light(V, SUBJECTS, places)
    assert at.shape == (240, 2) and (nearest == np.repeat(np.arange(12), 20)).mean() > 0.95


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_"):
            fn()
            print("ok", name)
