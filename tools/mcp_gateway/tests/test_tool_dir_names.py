"""Which folders under tools/ the gateway may mount as tools.

`x_` is the prefix of a member's own servers; a room holds a tool of that
prefix on the member's own choice (INV-ISO-16). A folder under tools/ that
took the prefix would be held to that rule rather than the closed one an
undeclared tool gets, so the gateway does not mount it.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from tools.mcp_gateway.server import is_tool_dir_name  # noqa: E402


@pytest.mark.parametrize("name", ["garden", "corpus", "email", "calendar", "xylophone", "x"])
def test_ordinary_names_are_tools(name):
    assert is_tool_dir_name(name)


@pytest.mark.parametrize("name", ["x_notes", "x_", "x_garden", "shared", "mcp_gateway", "_private", ".venv", ""])
def test_reserved_names_are_not(name):
    assert not is_tool_dir_name(name)
