"""The corpus names a provider as the member's consent names it: under another
name nothing of theirs would be embedded, and nothing would say so."""

from types import SimpleNamespace

import pytest

from tools.corpus.src.embedder import remote_provider


@pytest.mark.parametrize(
    "url, name",
    [
        ("https://api.scaleway.ai/v1", "scaleway"),
        ("https://gateway.inference.coop/v1", "inference-coop"),
        ("http://localhost:11434/v1", None),
    ],
)
def test_the_provider_is_named_as_the_consent_names_it(url, name):
    assert remote_provider(SimpleNamespace(provider="openai", base_url=url)) == name
