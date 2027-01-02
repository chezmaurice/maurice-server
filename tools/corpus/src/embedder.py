"""Embedding providers abstraction.

One door for every vector the corpus makes, and two things it knows that the
callers should not have to:

- **What a model expects in front of the text.** Retrieval models are trained
  asymmetrically: a query and a document get different prefixes, and a model
  fed bare text answers with a quieter, blurrier space. nomic wants
  `search_query:` / `search_document:`; Qwen3-Embedding wants an instruction
  line on the query and nothing on the document; BGE-multilingual-gemma2 the
  same with its own markers. The index built before September 2026 sent bare
  text to nomic — it worked, and it was worse than it needed to be. The family
  table below is the default; `embedding.query_prefix` / `document_prefix` in
  the config override it (an empty string means "none", explicitly).

- **How wide the vector is.** Matryoshka-trained models (Qwen3-Embedding, nomic
  v2) can be asked for fewer dimensions than their native width, and the
  prefix of the vector stays a valid embedding on its own. `embedding.dimensions`
  asks the provider for exactly that many — Ollama and Scaleway both honour the
  OpenAI `dimensions` parameter — and the store is sized by the same number.
  A provider that answers with a different width is refused here rather than
  discovered later as a sqlite-vec insert error with no model name in it.
"""

from __future__ import annotations

import asyncio
import logging
import re
from dataclasses import dataclass
from typing import Iterable, List, Literal, Optional
from urllib.parse import urlparse

from openai import AsyncOpenAI, BadRequestError, RateLimitError

from .config import EmbeddingConfig

logger = logging.getLogger(__name__)

# How long a rate-limited request may wait in all: an indexing batch for the
# window to reopen, a few times over; a query only briefly (see `_create`).
_INDEX_WAIT_SECONDS = 600.0
_QUERY_WAIT_SECONDS = 3.0
# How much input one request may carry, counted with cl100k (the embedder's
# tiktoken) against qwen3-embedding-8b's 40 960-token context: the margin
# covers the two tokenisers disagreeing on French.
_REQUEST_TOKENS = 30_000
_DURATION = re.compile(r"(\d+(?:\.\d+)?)(ms|s|m|h)")
_UNIT = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0}


def _reset_seconds(headers) -> float:
    """When the provider's window reopens, from `retry-after` or the
    `x-ratelimit-reset-*` durations ("44s702ms", "200ms", "1m2s"): the longer
    of the two windows, plus a margin. Ten seconds when nothing says."""
    found: List[float] = []
    retry_after = headers.get("retry-after")
    if retry_after:
        try:
            found.append(float(retry_after))
        except ValueError:
            pass
    for name in ("x-ratelimit-reset-tokens", "x-ratelimit-reset-requests"):
        value = headers.get(name) or ""
        parts = _DURATION.findall(value)
        if parts:
            found.append(sum(float(n) * _UNIT[u] for n, u in parts))
    return (max(found) + 0.5) if found else 10.0


def remote_provider(config: Optional[EmbeddingConfig]) -> Optional[str]:
    """The provider outside the house the vectors are made by, named as the
    server names it (services/aiConsent.ts); None when they are made here."""
    if config is None or getattr(config, "provider", None) != "openai":
        return None
    base_url = getattr(config, "base_url", None)
    host = (urlparse(base_url).hostname or "") if base_url else "api.openai.com"
    if host in ("localhost", "127.0.0.1") or host.endswith(".local"):
        return None
    if host.endswith(("scaleway.ai", "scaleway.com", "scw.cloud")):
        return "scaleway"
    if host.endswith("openai.com"):
        return "openai"
    if host.endswith("mistral.ai"):
        return "mistral"
    if host.endswith("lyceum.technology"):
        return "lyceum"
    if host.endswith("inference.coop"):
        return "inference-coop"
    return host

Kind = Literal["document", "query"]

# (model-name pattern, query prefix, document prefix, matryoshka), first match
# wins. Instruction texts are the ones each model card recommends for
# retrieval. `matryoshka` says the family can be asked for fewer dimensions
# than its native width; for those the request always carries
# `dimensions=vector_size`, so one number in the config sizes both the store
# and the vectors (Qwen3-Embedding 0.6B/4B/8B at 1024 are the same shape of
# store, whichever size a household runs).
_RETRIEVAL_TASK = "Given a web search query, retrieve relevant passages that answer the query"
_FAMILIES: list[tuple[re.Pattern[str], str, str, bool]] = [
    (re.compile(r"qwen3-embedding", re.I), f"Instruct: {_RETRIEVAL_TASK}\nQuery: ", "", True),
    (re.compile(r"nomic-embed", re.I), "search_query: ", "search_document: ", False),
    (re.compile(r"bge-multilingual-gemma2", re.I), f"<instruct>{_RETRIEVAL_TASK}.\n<query>", "", False),
]


def family_prefixes(model: str) -> tuple[str, str]:
    """(query prefix, document prefix) a model family expects; empty for an unknown one."""
    for pattern, query, document, _ in _FAMILIES:
        if pattern.search(model or ""):
            return query, document
    return "", ""


def family_matryoshka(model: str) -> bool:
    return any(mrl for pattern, _, _, mrl in _FAMILIES if pattern.search(model or ""))


@dataclass
class EmbeddingResult:
    vectors: List[List[float]]
    model: str


class Embedder:
    def __init__(self, config: EmbeddingConfig) -> None:
        self.config = config
        if config.provider == "ollama":
            base_url = config.base_url or "http://localhost:11434/v1"
            self.client = AsyncOpenAI(base_url=base_url, api_key="ollama")
            self._tiktoken_encoder = None
        elif config.provider == "openai":
            # Any OpenAI-shaped endpoint: OpenAI itself, or Scaleway's Generative
            # APIs with a base_url. Both take the same `dimensions` parameter.
            self.client = AsyncOpenAI(api_key=config.api_key, base_url=config.base_url or None)
            import tiktoken
            self._tiktoken_encoder = tiktoken.get_encoding("cl100k_base")
        else:
            raise NotImplementedError(f"Unsupported embedding provider: {config.provider}")
        default_query, default_document = family_prefixes(config.model)
        self.query_prefix = default_query if config.query_prefix is None else config.query_prefix
        self.document_prefix = default_document if config.document_prefix is None else config.document_prefix
        # What the request asks for: an explicit `dimensions`, else the store's
        # width for a matryoshka family, else nothing (the native width, which
        # vector_size then has to be).
        self.dimensions: Optional[int] = config.dimensions or (
            config.vector_size if family_matryoshka(config.model) else None
        )

    def count_tokens(self, text: str) -> int:
        if self._tiktoken_encoder is not None:
            return len(self._tiktoken_encoder.encode(text))
        # Rough estimator for non-OpenAI models
        return len(text) // 4

    def prefixed(self, text: str, kind: Kind) -> str:
        return (self.query_prefix if kind == "query" else self.document_prefix) + text

    async def embed_batch(self, texts: Iterable[str], *, kind: Kind = "document") -> EmbeddingResult:
        """Embed texts as documents (the default: everything that is indexed) or
        as queries (what a search sends). Blank strings are dropped, so the
        caller's chunks and the vectors line up only if the caller dropped them
        too — processor.py does."""
        cleaned = [t.strip() for t in texts if t.strip()]
        if not cleaned:
            return EmbeddingResult(vectors=[], model=self.config.model)
        vectors: List[List[float]] = []
        for group in self._requests([self._fit(self.prefixed(t, kind)) for t in cleaned]):
            vectors.extend(await self._embed_group(group, kind))
        expected = self.config.vector_size
        if vectors and expected and len(vectors[0]) != expected:
            raise RuntimeError(
                f"{self.config.model} answered {len(vectors[0])}-dimensional vectors; the store is "
                f"sized for {expected}. Either the provider ignores `dimensions` (the model is not "
                f"matryoshka-trained) or embedding.vector_size is wrong for this model."
            )
        # The configured name, not the provider's echo of it: this is what the
        # store pins and what it checks against the config at every open, so the
        # two have to be the same string.
        return EmbeddingResult(vectors=vectors, model=self.config.model)

    def _fit(self, text: str) -> str:
        """One text the provider will take: Scaleway refuses a request whose
        input passes the model's context (40 960 tokens for
        qwen3-embedding-8b), and a single message pasted whole can. The tail
        goes; the opening is what a search would match on anyway."""
        tokens = self.count_tokens(text)
        if tokens <= _REQUEST_TOKENS:
            return text
        return text[: int(len(text) * _REQUEST_TOKENS / tokens)]

    def _requests(self, texts: List[str]) -> List[List[str]]:
        """The texts cut into requests that each stay under the context: the
        limit counts the whole input, not each text. Fifty conversation chunks
        came to 53 926 tokens on 17 November 2026, and the batch was refused."""
        groups: List[List[str]] = []
        size = 0
        for text in texts:
            tokens = self.count_tokens(text)
            if groups and size + tokens <= _REQUEST_TOKENS:
                groups[-1].append(text)
                size += tokens
            else:
                groups.append([text])
                size = tokens
        return groups

    async def _embed_group(self, group: List[str], kind: Kind) -> List[List[float]]:
        """One request; refused as too long, two halves of it. The count above
        is cl100k's, and Qwen's own tokeniser can weigh a text half again as
        much (48 683 tokens for a request counted at under 30 000, 17 November
        2026): the provider's refusal is the only exact measure. A single text
        refused alone is halved in length."""
        kwargs: dict = {"model": self.config.model, "input": group}
        if self.dimensions:
            kwargs["dimensions"] = self.dimensions
        try:
            response = await self._create(kwargs, kind)
        except BadRequestError as err:
            if "context length" not in str(err):
                raise
            if len(group) > 1:
                half = len(group) // 2
                return await self._embed_group(group[:half], kind) + await self._embed_group(group[half:], kind)
            if len(group[0]) < 2:
                raise
            return await self._embed_group([group[0][: len(group[0]) // 2]], kind)
        return [item.embedding for item in response.data]

    async def _create(self, kwargs: dict, kind: Kind):
        """The request, waiting out the provider's per-minute quota.

        Scaleway meters each model by the minute (200 000 tokens, 300 requests
        for qwen3-embedding-8b in November 2026) and says when the window
        reopens in `x-ratelimit-reset-tokens` / `-requests` — not in the
        `retry-after` the OpenAI client reads, so its own two quick retries
        land inside the same window. A full reindex hit that wall on 17
        November 2026 and lost 702 chapters and both conversation passes. An
        indexing batch waits for the window; a query, which a member's turn is
        waiting on, gives up after a short wait instead."""
        budget = _QUERY_WAIT_SECONDS if kind == "query" else _INDEX_WAIT_SECONDS
        waited = 0.0
        while True:
            try:
                return await self.client.embeddings.create(**kwargs)
            except RateLimitError as err:
                pause = _reset_seconds(err.response.headers if err.response is not None else {})
                if waited + pause > budget:
                    raise
                logger.warning("embedding quota reached; waiting %.1fs for the window to reopen", pause)
                await asyncio.sleep(pause)
                waited += pause

    async def embed_query(self, text: str) -> Optional[List[float]]:
        result = await self.embed_batch([text], kind="query")
        return result.vectors[0] if result.vectors else None
