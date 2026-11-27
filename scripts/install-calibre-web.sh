#!/usr/bin/env bash
# Calibre-Web in a Python environment of its own (.venv-calibre-web).
#
# Calibre-Web pins the libraries it uses below a ceiling (pypdf, cryptography,
# tornado, certifi). In the environment the gateway and the tools share, those
# ceilings held back libraries that read what other people send — the PDF
# attached to a mail — at versions with published defects. On its own it keeps
# the versions it asks for and holds nothing else back.
#
#   scripts/install-calibre-web.sh
#
# The same version infra/container/Dockerfile installs (CALIBRE_WEB_VERSION
# there), so the service is the same one in both places. Safe to run again.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VENV_DIR="$ROOT/.venv-calibre-web"
VERSION="0.6.27"

# The interpreter of the repo venv when there is one, so both environments run
# the Python the machine was set up with; the system's otherwise.
PY="python3"
[[ -x "$ROOT/.venv/bin/python" ]] && PY="$ROOT/.venv/bin/python"

if [[ ! -d "$VENV_DIR" ]]; then
  echo "[setup] Creating Calibre-Web's environment at $VENV_DIR"
  "$PY" -m venv "$VENV_DIR"
fi
"$VENV_DIR/bin/python" -m pip install --quiet --upgrade pip
"$VENV_DIR/bin/python" -m pip install --quiet "calibreweb==$VERSION"
echo "[setup] Calibre-Web $VERSION installed: $VENV_DIR/bin/cps"
