#!/usr/bin/env python3
"""The provider an index's vectors are made by, under the name the server's
consent uses (server/src/services/aiConsent.ts): with another name, a member's
yes is never recognised.

    python tests/test_remote_provider.py
"""
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
sys.path.insert(0, str(HERE.parents[2]))

from src.config import EmbeddingConfig  # noqa: E402
from src.embedder import remote_provider  # noqa: E402


def at(url: str):
    return remote_provider(EmbeddingConfig(provider="openai", model="m", base_url=url))


assert at("https://api.scaleway.ai/x/v1") == "scaleway"
assert at("https://api.lyceum.technology/openai/v1") == "lyceum"
assert at("https://gateway.inference.coop/v1") == "inference-coop"
assert at("https://api.mistral.ai/v1") == "mistral"
assert at("http://localhost:11434/v1") is None

# The two lists, in two languages, know the same hosts.
server = (HERE.parents[2] / "server/src/services/aiConsent.ts").read_text()
body = server[server.index("export function embeddingProvider"):]
body = body[: body.index("\n}\n")]
for host, name in re.findall(r'host\.endsWith\("([a-z.]+)"\)[^\n]*return "([a-z-]+)"', body):
    assert at(f"https://api.{host}/v1") == name, (host, name)
print("ok")
