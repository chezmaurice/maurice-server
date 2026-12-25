"""A member's themes over their whole history — the arithmetic behind the
"Evolution" view (services/themeEvolution.ts does the dates, the names and the
interval).

Not the nightly mapping (domain_map.py), which looks for new themes among what
is not filed yet: here everything is placed, on two levels, and placed again
from time to time as the history grows.

What makes the second time comparable to the first is where it starts from.
Measured on the owner's store on 24 December 2026 (about 6 000 conversations):
two runs of the same k-means with different seeds agree at 0.52 (adjusted Rand
index); one run from scratch with five per cent more conversations agrees at
0.50 with the previous one; one that starts from the previous groups agrees at
0.96. So a run is always given the previous groups, as ids: their centres are
computed again from the vectors, and nothing but ids is ever stored.

Pure numpy, like domain_map.py: the container has no scikit-learn.
"""

from __future__ import annotations

import base64
import json
import re
from pathlib import Path
from typing import Any, Iterable, Mapping

import numpy as np

MAX_LEAVES = 72
MIN_LEAVES = 4
#: A group with fewer members than this is dissolved into its neighbours.
MIN_LEAF = 3
#: Dimensions kept before grouping: the rest is noise to a k-means.
DIMS = 60
#: The nearest base items that decide where a reading goes.
NEIGHBOURS = 12
_EPS = 1e-9


def unit(M: np.ndarray) -> np.ndarray:
    return M / np.maximum(np.linalg.norm(M, axis=1, keepdims=True), _EPS)


def default_leaves(n: int) -> int:
    """As many groups as items per group: sixty conversations make eight
    groups of eight, five thousand make seventy of seventy."""
    return max(1, min(n // MIN_LEAF or 1, max(MIN_LEAVES, min(MAX_LEAVES, round(n**0.5)))))


def reduce(X: np.ndarray, dims: int = DIMS) -> np.ndarray:
    """Rows on their main directions, back on the sphere. The sign of an
    eigenvector is arbitrary and does not matter: only distances are used."""
    if min(X.shape) <= dims:
        return unit(X)
    cov = (X.T @ X).astype(np.float64)
    _, vecs = np.linalg.eigh(cov)
    return unit(X @ vecs[:, -dims:].astype(np.float32))


def _means(Y: np.ndarray, labels: np.ndarray, k: int) -> np.ndarray:
    S = np.zeros((k, Y.shape[1]), dtype=np.float64)
    np.add.at(S, labels, Y)
    return unit(S)


def _lloyd(Y: np.ndarray, C: np.ndarray, iters: int = 40) -> tuple[np.ndarray, np.ndarray]:
    labels = (Y @ C.T).argmax(axis=1)
    for _ in range(iters):
        C = _means(Y, labels, len(C))
        new = (Y @ C.T).argmax(axis=1)
        if np.array_equal(new, labels):
            break
        labels = new
    return labels, C


def _split_widest(Y: np.ndarray, labels: np.ndarray, C: np.ndarray) -> np.ndarray | None:
    """One more centre, out of the group that is spread the most in total."""
    spread = np.zeros(len(C))
    np.add.at(spread, labels, 1.0 - (Y * C[labels]).sum(axis=1))
    for j in np.argsort(-spread):
        m = np.where(labels == j)[0]
        if len(m) < 2 * MIN_LEAF:
            continue
        far = m[(Y[m] @ C[j]).argmin()]
        other = m[(Y[m] @ Y[far]).argmin()]
        _, two = _lloyd(Y[m], np.stack([Y[far], Y[other]]).astype(np.float64), 15)
        out = C.copy()
        # The larger half keeps the place, and with it the identity.
        sizes = np.bincount((Y[m] @ two.T).argmax(axis=1), minlength=2)
        big = int(sizes.argmax())
        out[j] = two[big]
        return np.vstack([out, two[1 - big]])
    return None


def _fresh(Y: np.ndarray, k: int, seed: int) -> np.ndarray:
    from .domain_map import spherical_kmeans

    labels = spherical_kmeans(Y, k, restarts=6, seed=seed)
    return _means(Y, labels, int(labels.max()) + 1)


def _parents(C: np.ndarray, sizes: np.ndarray, count: int) -> np.ndarray:
    """Ward's agglomeration of the leaves, by hand: seventy rows at most."""
    groups = [[i] for i in range(len(C))]
    cen = [C[i].copy() for i in range(len(C))]
    w = [1.0] * len(C)
    while len(groups) > max(1, count):
        best, at = np.inf, (0, 1)
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                d = cen[i] - cen[j]
                cost = w[i] * w[j] / (w[i] + w[j]) * float(d @ d)
                if cost < best:
                    best, at = cost, (i, j)
        i, j = at
        cen[i] = (w[i] * cen[i] + w[j] * cen[j]) / (w[i] + w[j])
        w[i] += w[j]
        groups[i] += groups[j]
        del groups[j], cen[j], w[j]
    out = np.zeros(len(C), dtype=int)
    for p, g in enumerate(groups):
        out[g] = p
    return out


def default_parents(leaves: int) -> int:
    return max(1, min(leaves, max(3, min(13, round(leaves / 5.5)))))


def _place(X: np.ndarray, mean: np.ndarray, labels: np.ndarray, beside: Mapping[str, np.ndarray]) -> list[dict[str, Any]]:
    keys = list(beside)
    B = unit(np.stack([np.asarray(beside[i], dtype=np.float32) for i in keys]))
    # A handful has no mean of its own to speak of: the base's then.
    B = unit(B - (B.mean(axis=0) if len(keys) >= 20 else mean))
    kk = min(NEIGHBOURS, len(X))
    out = []
    for start in range(0, len(keys), 512):
        S = B[start:start + 512] @ X.T
        top = np.argpartition(-S, kk - 1, axis=1)[:, :kk]
        for r, row in enumerate(top):
            votes = np.bincount(labels[row])
            j = int(votes.argmax())
            out.append({"id": keys[start + r], "leaf": j, "votes": int(votes[j]), "sim": round(float(S[r, row].mean()), 3)})
    return out


def place_beside(vectors: Mapping[str, np.ndarray], leaves: Mapping[str, Iterable[str]], beside: Mapping[str, np.ndarray]) -> list[dict[str, Any]]:
    """`beside` alone, on groups already made (keyed by their number)."""
    of = {cid: int(j) for j, cids in leaves.items() for cid in cids}
    ids = [i for i in vectors if i in of]
    if not ids or not beside:
        return []
    raw = unit(np.stack([np.asarray(vectors[i], dtype=np.float32) for i in ids]))
    mean = raw.mean(axis=0)
    return _place(unit(raw - mean), mean, np.array([of[i] for i in ids]), beside)


def load_atlas(model: str | None) -> dict[str, Any] | None:
    """The common map for an embedding model (scripts/build_theme_atlas.py),
    or None when none was made for it."""
    if not model:
        return None
    f = Path(__file__).parent / "theme_atlas" / (re.sub(r"[^A-Za-z0-9.]+", "-", model.split("/")[-1].lower()) + ".json")
    if not f.is_file():
        return None
    d = json.loads(f.read_text(encoding="utf-8"))
    vectors = np.frombuffer(base64.b64decode(d["vectors_f16"]), dtype="<f2").reshape(len(d["topics"]), d["dims"])
    return {
        "model": d["model"], "regions": d["regions"], "topics": d["topics"],
        "vectors": vectors.astype(np.float32), "places": np.array([[t["x"], t["y"]] for t in d["topics"]]),
    }


def map_themes(
    vectors: Mapping[str, np.ndarray],
    *,
    previous: Mapping[str, Iterable[str]] | None = None,
    previous_parents: Mapping[str, Iterable[str]] | None = None,
    beside: Mapping[str, np.ndarray] | None = None,
    leaves: int | None = None,
    seed: int = 7,
) -> dict[str, Any]:
    """Place every item in a leaf, every leaf in a parent.

    `previous` maps a leaf id to the items it held; the run starts from
    there. A leaf of the answer carries `from`, the leaf it continues, and
    `kept`, the share of that leaf's items still in it; None for a new one.
    `previous_parents` maps a parent id to its leaf ids: a leaf that goes on
    stays under its parent, a new one joins the nearest.

    `beside` are things of another nature (articles, books, mail digests).
    They never make a group — their prose is not the member's, and a common
    k-means sorts by style before subject — but each goes to the leaf most of
    its twelve nearest items are in, after its own kind's mean is taken off.
    """
    ids = list(vectors)
    n = len(ids)
    if n < MIN_LEAF:
        return {"leaves": [], "parents": [], "beside": []}
    raw = unit(np.stack([np.asarray(vectors[i], dtype=np.float32) for i in ids]))
    X = unit(raw - raw.mean(axis=0))
    Y = reduce(X)
    index = {cid: i for i, cid in enumerate(ids)}
    want = leaves or default_leaves(n)

    origin: list[str | None] = []
    if previous:
        rows = []
        for tid, cids in previous.items():
            m = np.array([index[str(c)] for c in cids if str(c) in index], dtype=int)
            if len(m) < MIN_LEAF:
                continue
            rows.append(Y[m].sum(axis=0))
            origin.append(str(tid))
        C = unit(np.stack(rows)) if rows else _fresh(Y, want, seed)
    else:
        C = _fresh(Y, want, seed)
    origin += [None] * (len(C) - len(origin))

    labels, C = _lloyd(Y, C)
    while len(C) < want:
        grown = _split_widest(Y, labels, C)
        if grown is None:
            break
        origin.append(None)
        labels, C = _lloyd(Y, grown)
    while True:
        sizes = np.bincount(labels, minlength=len(C))
        small = np.where(sizes < MIN_LEAF)[0]
        if len(small) == 0 or len(C) == 1:
            break
        j = int(small[sizes[small].argmin()])
        C = np.delete(C, j, axis=0)
        del origin[j]
        labels, C = _lloyd(Y, C)

    k = len(C)
    sizes = np.bincount(labels, minlength=k)
    held = {
        str(tid): np.array([index[str(c)] for c in cids if str(c) in index], dtype=int)
        for tid, cids in (previous or {}).items()
    }

    # Parents: those there were, for the leaves that go on.
    parent_of: dict[str, str] = {str(l): str(p) for p, ls in (previous_parents or {}).items() for l in ls}
    names: list[str | None]
    known = [parent_of.get(o) if o else None for o in origin]
    if any(known):
        names = sorted({p for p in known if p})
        pc = unit(np.stack([C[[i for i, p in enumerate(known) if p == name]].sum(axis=0) for name in names]))
        belongs = np.array([names.index(p) if p else int((pc @ C[i]).argmax()) for i, p in enumerate(known)])
    else:
        belongs = _parents(C, sizes, default_parents(k))
        names = [None] * (int(belongs.max()) + 1)

    out_leaves = []
    for j in range(k):
        m = np.where(labels == j)[0]
        near = m[np.argsort(-(Y[m] @ C[j]))]
        o = origin[j]
        kept = float((labels[held[o]] == j).mean()) if o and len(held[o]) else None
        # Where a new leaf's items were before, when most of them were together.
        came = None
        if o is None and previous:
            counts = {t: int(np.isin(m, h).sum()) for t, h in held.items()}
            top = max(counts, key=counts.get) if counts else None
            if top and counts[top] >= len(m) / 2:
                came = top
        out_leaves.append({
            "ids": [ids[i] for i in near],
            "parent": int(belongs[j]),
            "from": o,
            "kept": None if kept is None else round(kept, 3),
            "split_from": came,
            "cohesion": round(float((Y[m] @ C[j]).mean()), 4),
        })

    # Where each leaf that is no more went, when its items went together.
    gone = []
    alive = {o for o in origin if o}
    for tid, h in held.items():
        if tid in alive or not len(h):
            continue
        into = np.bincount(labels[h], minlength=k)
        gone.append({"id": tid, "into": int(into.argmax()) if into.max() >= len(h) / 2 else None})

    placed = _place(X, raw.mean(axis=0), labels, beside) if beside else []

    return {
        "leaves": out_leaves,
        "parents": [{"from": p, "leaves": [i for i in range(k) if belongs[i] == q]} for q, p in enumerate(names)],
        "gone": gone,
        "beside": placed,
    }


def light(vectors: np.ndarray, topics: np.ndarray, places: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Where rows fall on the common map: between the subjects they resemble
    most, once each subject's own pull is taken off (some words are close to
    everything). `places` are the subjects' coordinates."""
    V = unit(np.asarray(vectors, dtype=np.float32))
    V = unit(V - V.mean(axis=0))
    T = unit(np.asarray(topics, dtype=np.float32))
    T = unit(T - T.mean(axis=0))
    S = V @ T.T
    S = (S - S.mean(axis=0)) / np.maximum(S.std(axis=0), _EPS)
    top = np.argsort(-S, axis=1)[:, :5]
    w = np.take_along_axis(S, top, axis=1)
    w = np.exp(2.2 * (w - w.max(axis=1, keepdims=True)))
    w /= w.sum(axis=1, keepdims=True)
    return (np.asarray(places)[top] * w[..., None]).sum(axis=1), top[:, 0]


__all__ = ["default_leaves", "default_parents", "light", "load_atlas", "map_themes", "place_beside", "reduce", "unit"]
