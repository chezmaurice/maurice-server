# Maurice MCP servers (tools)

This directory contains MCP servers that provide read-only, structured access to personal data sources.

## Philosophy

These servers are **data access layers**, not intelligent agents. They:

- Expose clean, minimal query primitives over personal data
- Return explicit, self-describing responses
- Make units, timestamps, and assumptions clear
- Are safe by default (read-only, no mutations)
- Serve as building blocks for higher-level agents

They do **NOT**:
- Perform analysis or make recommendations
- Infer lifestyle advice or insights
- Hide complexity behind vague abstractions
- Include "intelligence" that belongs at the agent layer

Think of them as well-designed database APIs that happen to speak MCP.

---

## Public vs. private tools (overlay model)

The MCP gateway (`mcp_gateway/server.py`) **discovers tools from disk** at runtime
— it hard-codes no tool name. On startup it scans `tools/`, skips the infra dirs
(`shared/`, `mcp_gateway/`), and mounts every remaining dir that exposes a tool
entrypoint. A dir conforms by providing, in its `server.py` (or `mcp_server.py`),
one of, tried in order:

1. `gateway_context` — an async context manager yielding a low-level MCP `Server`
   (use this when the tool owns setup/teardown or resolves its own config);
2. a module-level `app` (a low-level `Server`) — mounted directly;
3. a module-level `mcp` (a `FastMCP`) — its `_mcp_server` is mounted.

Because of this, the repo splits cleanly into **public** and **private** tools:

- **Public** (shipped in this repo): `garden/`, `corpus/`, `email/`, plus the
  `shared/` + `mcp_gateway/` infrastructure. This is all the open-source release
  contains.
- **Private**: everything else. These tools live in a **separate
  private repo** and are dropped into `tools/` as an on-disk **overlay**. The
  gateway picks them up automatically; with them absent (the public checkout)
  it simply mounts only the public ones.

The root `.gitignore` is **default-deny** for `tools/*/`: any tool dir is private
unless explicitly allow-listed (currently `garden`, `corpus`, `email`, `shared`,
`mcp_gateway`). To
open-source a new tool, add a `!/tools/<name>/` line; to keep one private, do
nothing.

> qdrant is used only by private tools. It is therefore not part of the public
> release — the run scripts and installer don't launch or bundle it. The manual
> launcher (`scripts/start-qdrant.sh`) and its launchd plist are private-overlay
> infrastructure (gitignored).

---

## License

MIT
