#!/usr/bin/env bash
# Writes infra/container/requirements.lock: every Python package the image
# installs, at one exact version, with the hashes of its files. The image is
# built from that file with --require-hashes, so what runs is what was audited
# and nothing else can be installed in its place.
#
#   scripts/lock-python.sh            keep the versions already locked; add
#                                     what the requirements files now ask for
#   scripts/lock-python.sh --upgrade  take the newest versions they allow
#
# The requirements files (infra/container/requirements.txt and the three it
# includes) stay the place where a dependency is added; run this afterwards and
# commit both. Needs uv (https://docs.astral.sh/uv/).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOCK="$ROOT/infra/container/requirements.lock"
PYTHON_VERSION="3.14"   # the python3 of the image's base (ubuntu:26.04)

cd "$ROOT"
BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT
if [[ "${1:-}" != "--upgrade" && -f "$LOCK" ]]; then cp "$LOCK" "$BODY"; fi
uv pip compile infra/container/requirements.txt \
  --universal --python-version "$PYTHON_VERSION" \
  --generate-hashes --no-header --no-annotate --quiet \
  ${1:+"$1"} --output-file "$BODY"
{
  echo "# Written by scripts/lock-python.sh from infra/container/requirements.txt."
  echo "# Do not edit by hand: change a requirements file, then run the script."
  cat "$BODY"
} > "$LOCK"
echo "wrote ${LOCK#$ROOT/}: $(grep -cE '^[A-Za-z0-9_.-]+==' "$LOCK") packages"
