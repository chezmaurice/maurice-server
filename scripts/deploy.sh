#!/usr/bin/env bash
# Ship Maurice to a host that cloud-init has already prepared.
#
#   scripts/deploy.sh <ssh-host> [tag]
#
# Three things travel: the image (through a registry), and compose.prod.yml +
# Caddyfile (through rsync). The .env stays on the host — it holds the keys, and
# it is the one file this script will never overwrite.
#
# The image is built HERE, not there. A 2 vCPU instance would take a long while
# over `bun install` and `npm ci`, and building on the Mac is arm64 → arm64, so
# there is no cross-compilation to get wrong. If MAURICE_REGISTRY is unset the
# image is piped over ssh instead, which needs no registry account and is slow
# enough (about 2 GB) that you will want one after the second time.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/_lib.sh"
export PATH="$HOME/.orbstack/bin:$PATH"

HOST="${1:?usage: deploy.sh <ssh-host> [tag]}"
TAG="${2:-$(date +%Y%m%d-%H%M%S)}"

# A machine the tower opened has no entry in ~/.ssh/config: when this script
# goes on to it from the primary (the end of this file), it carries the
# primary's key along, for ssh and for rsync alike.
if [[ -n "${MAURICE_DEPLOY_SSH_IDENTITY:-}" ]]; then
  ssh() { command ssh -o IdentitiesOnly=yes -i "$MAURICE_DEPLOY_SSH_IDENTITY" "$@"; }
  export RSYNC_RSH="ssh -o IdentitiesOnly=yes -i $MAURICE_DEPLOY_SSH_IDENTITY"
fi
REMOTE_DIR="${MAURICE_REMOTE_DIR:-/opt/maurice}"
COMPOSE="$REPO/infra/container/compose.prod.yml"

# Production ships from main, and only main. The Mac mini's checkout runs the
# `experimental` branch (features Candide tinkers with at home), and the image
# below is built from whatever tree this script sits in: deploying from there
# would put the experiments on every hosted household. An already-built tag is
# not affected — it was checked when it was built.
BRANCH="$(git -C "$REPO" rev-parse --abbrev-ref HEAD 2>/dev/null || echo "?")"
if [[ "$BRANCH" != "main" && "${MAURICE_DEPLOY_ANY_BRANCH:-}" != "1" ]] && ! docker image inspect "maurice:$TAG" >/dev/null 2>&1; then
  echo "✗ This checkout is on '$BRANCH', not main: production is built from main only." >&2
  echo "  Deploy from a worktree of main, or set MAURICE_DEPLOY_ANY_BRANCH=1 if you really mean it." >&2
  exit 1
fi

# A multi-household host (one with a defaults.env) names its image in
# image.env, and a machine the tower opens copies that file and pulls the image
# it names. An image piped over ssh exists on this host only: the next machine
# would fail to come up. Such a host is deployed through a registry.
if [[ -z "${MAURICE_REGISTRY:-}" && "${MAURICE_DEPLOY_VIA_SSH:-}" != "1" ]] \
   && ssh "$HOST" "test -f $REMOTE_DIR/defaults.env"; then
  echo "✗ $HOST carries several households: set MAURICE_REGISTRY (the fleet's deploy line has it)." >&2
  echo "  Without it the image would exist on $HOST alone, and a new machine could not pull it." >&2
  echo "  MAURICE_DEPLOY_VIA_SSH=1 if you really mean it." >&2
  exit 1
fi

# The fleet is several machines once the tower has opened a second one, and
# each has to be given the image: a host that carries the tower (the primary)
# is asked for the others, and the same tag goes on to each of them. Without
# this the machines the tower opened stayed on the image of the day they were
# made — nothing in this checkout names them. MAURICE_DEPLOY_ONE_HOST=1 stops
# here instead, and says which machines were left.
TOWER_WORKER="${MAURICE_TOWER_WORKER:-chezmaurice-tower-worker}"
other_machines() {
  [[ "${MAURICE_DEPLOY_SIBLING:-}" == "1" ]] && return 0
  local listing
  listing="$(ssh "$HOST" "docker exec $TOWER_WORKER bun cli.ts hosts" 2>/dev/null)" || return 0
  # name  state  address  …  kind — the machines in service, this one aside.
  local own others=() addr
  own="$(command ssh -G "$HOST" 2>/dev/null | awk '$1=="hostname"{print $2; exit}')"
  while read -r addr; do
    if [[ -n "$addr" && "$addr" != "$own" ]]; then others+=("$addr"); fi
  done < <(awk '$2=="ready" && $3 ~ /^[0-9a-fA-F.:]+$/ && !/primary/ {print $3}' <<<"$listing")
  (( ${#others[@]} )) || return 0

  if [[ "${MAURICE_DEPLOY_ONE_HOST:-}" == "1" ]]; then
    echo
    echo "! NOT deployed (MAURICE_DEPLOY_ONE_HOST=1) — these machines keep their former image:"
    for addr in "${others[@]}"; do echo "    scripts/deploy.sh maurice@$addr $TAG"; done
    return 0
  fi

  local identity user failed=()
  identity="$(command ssh -G "$HOST" 2>/dev/null | awk '$1=="identityfile"{print $2; exit}')"
  identity="${identity/#\~/$HOME}"
  user="$(command ssh -G "$HOST" 2>/dev/null | awk '$1=="user"{print $2; exit}')"
  for addr in "${others[@]}"; do
    echo
    echo "▸ The tower names another machine: $addr"
    # Its host key is taken from the tower, which made the machine and has
    # spoken to it since: never accepted blindly from the network.
    if [[ -z "$(ssh-keygen -F "$addr" 2>/dev/null)" ]]; then
      local key
      key="$(ssh "$HOST" "docker exec $TOWER_WORKER cat /data/known_hosts" 2>/dev/null | awk -v a="$addr" '$1==a' || true)"
      if [[ -z "$key" ]]; then
        echo "  ✗ the tower holds no host key for $addr: not deployed"; failed+=("$addr"); continue
      fi
      mkdir -p "$HOME/.ssh" && printf '%s\n' "$key" >> "$HOME/.ssh/known_hosts"
      echo "  host key taken from the tower"
    fi
    if ! MAURICE_DEPLOY_SIBLING=1 MAURICE_DEPLOY_SSH_IDENTITY="${MAURICE_DEPLOY_SSH_IDENTITY:-$identity}" \
         "${BASH_SOURCE[0]}" "${user:-maurice}@$addr" "$TAG"; then
      failed+=("$addr")
    fi
  done
  echo
  if (( ${#failed[@]} )); then
    echo "✗ NOT deployed on: ${failed[*]} — these machines keep their former image."
    return 1
  fi
  echo "✓ every machine of the fleet is on $TAG  ($HOST and ${others[*]})"
}

echo "▸ Deploying to $HOST  (tag $TAG)"

# 1. Build ──────────────────────────────────────────────────────────────────
# A tag that is already built is shipped as it is — the same image to a second
# host, or a known-good one back onto a host after a bad deploy — rather than
# rebuilt with a fresh timestamp, which would make it a different image.
if docker image inspect "maurice:$TAG" >/dev/null 2>&1; then
  echo "  maurice:$TAG is already built here — shipping that"
else
  echo "  build…"
  # The image is built from what git tracks at HEAD, exported to a throwaway
  # folder — not from this folder. A page, a tool or a file dropped into the
  # checkout (a private addition, an experiment, an .env) is not in the export,
  # so it cannot reach an image whatever the ignore files say. Uncommitted
  # changes to tracked files are refused for the same reason: the image is a
  # commit, and /healthz names it.
  if [[ -n "$(git -C "$REPO" status --porcelain --untracked-files=no)" ]]; then
    echo "✗ This checkout has uncommitted changes to tracked files: the image is built from a commit." >&2
    git -C "$REPO" status --short --untracked-files=no >&2
    exit 1
  fi
  CTX="$(mktemp -d)"
  trap 'rm -rf "$CTX"' EXIT
  # -m: the files are dated now, not by the commit. A commit dated later than
  # the build made every source look newer than the engine built from it, and
  # scripts/start-web.sh then rebuilt at every start — which a container's
  # account may not do, so the site never came up.
  git -C "$REPO" archive HEAD | tar -x -m -C "$CTX"
  "$REPO/scripts/build-info.sh" "$TAG"
  cp "$REPO/server/build-info.json" "$CTX/server/build-info.json"
  docker build -f "$CTX/infra/container/Dockerfile" --target production \
    -t "maurice:$TAG" -t maurice:production "$CTX"
fi

# 2. Ship the image ─────────────────────────────────────────────────────────
if [[ -n "${MAURICE_REGISTRY:-}" ]]; then
  REMOTE_IMAGE="$MAURICE_REGISTRY/maurice:$TAG"
  echo "  push  $REMOTE_IMAGE"
  docker tag "maurice:$TAG" "$REMOTE_IMAGE"
  docker push "$REMOTE_IMAGE"
else
  REMOTE_IMAGE="maurice:$TAG"
  echo "  no MAURICE_REGISTRY — piping the image over ssh (this is the slow way)"
  docker save "maurice:$TAG" | gzip | ssh "$HOST" 'gunzip | docker load'
fi

# Each image is ~2 GB and the host's disk fills in a few weeks of deploys (it
# reached 94 % on 1 December 2026 and stopped one). After the households are
# up, the host keeps the images of the KEEP_IMAGES latest tags, this one
# included, which is what a rollback needs, and removes the older ones. Tags
# are timestamps, so their order is their age; the registry keeps every one.
# `docker rmi` without -f refuses an image a container still uses, even a
# stopped one: a paused household or a rollback to an older tag keeps its own.
KEEP_IMAGES="${MAURICE_KEEP_IMAGES:-3}"
prune_images() {
  ssh "$HOST" "keep=\$(docker image ls --format '{{.Tag}}' | grep -E '^[0-9]{8}-[0-9]{6}\$' | sort -u -r | head -n $KEEP_IMAGES)
    docker image ls --format '{{.Repository}}:{{.Tag}}' | grep -E '(^|/)maurice:[0-9]{8}-[0-9]{6}\$' |
    while read -r ref; do
      t=\${ref##*:}
      [ \"\$t\" = '$TAG' ] && continue
      printf '%s\\n' \"\$keep\" | grep -qx \"\$t\" && continue
      docker rmi \"\$ref\" >/dev/null 2>&1 && echo \"  removed \$ref\" || echo \"  kept \$ref (in use)\"
    done
    docker image prune -f >/dev/null 2>&1 || true
    df -h / | awk 'NR==2 { print \"  disk: \" \$5 \" used\" }'"
}

# 3. Ship the configuration ─────────────────────────────────────────────────
echo "  sync  compose files, Caddyfile"
ssh "$HOST" "mkdir -p $REMOTE_DIR $REMOTE_DIR/sites $REMOTE_DIR/households $REMOTE_DIR/www"
rsync -q "$COMPOSE" "$REPO/infra/container/Caddyfile" "$HOST:$REMOTE_DIR/"
# The multi-household pair travels too: a host that carries several
# households uses these instead, one compose project per household behind one Caddy. See MULTI-HOUSEHOLD.md.
rsync -q "$REPO/infra/container/compose.household.yml" \
  "$REPO/infra/container/compose.caddy.yml" \
  "$REPO/infra/container/Caddyfile.multi" "$HOST:$REMOTE_DIR/"

# The .env is never overwritten: it holds the keys, and clobbering it from a
# developer machine is how a deploy takes an instance down at the worst moment.
# A multi-household host is the one with a defaults.env (MULTI-HOUSEHOLD.md);
# it keeps its households in households/*.env and has no top-level .env —
# bring its households up instead of the single instance.
if ssh "$HOST" "test -f $REMOTE_DIR/defaults.env"; then
  # The image every household runs is recorded once, host-wide, and read by
  # ops/household.sh on every up/restart/add — so a restart after a deploy
  # lands on the deployed image, not on whatever the household's env file
  # remembered from the day it was made. A fresh host with no household yet
  # gets the record too, which is what its first `add` needs.
  ssh "$HOST" "printf 'MAURICE_IMAGE=%s\\n' '$REMOTE_IMAGE' > $REMOTE_DIR/image.env"
  echo "  up…  (multi-household host)"
  # A household paused from outside (MAURICE_SUSPENDED=1 in its env file —
  # whatever manages its subscription sets it) stays paused: `up` would wake
  # it on the new image. Whoever paused it resumes it, onto whatever
  # image.env names by then.
  ssh "$HOST" "cd $REMOTE_DIR && for f in households/*.env; do
    [ -e \"\$f\" ] || continue
    n=\$(basename \"\$f\" .env)
    if [ \"\$(sed -n 's/^MAURICE_SUSPENDED=//p' \"\$f\" | tail -1)\" = 1 ]; then echo \"  \$n: paused — left stopped\"; continue; fi
    docker compose -p maurice-\$n --env-file image.env --env-file \"\$f\" \
      -f compose.household.yml up -d
  done"
  prune_images
  echo
  echo "✓ deployed to every household on $HOST:"
  ssh "$HOST" "cd $REMOTE_DIR && for f in households/*.env; do
    [ -e \"\$f\" ] || { echo '  (no household yet)'; continue; }
    n=\$(basename \"\$f\" .env)
    printf '  %-16s %s\\n' \"\$n\" \"\$(docker inspect -f '{{.State.Status}}' maurice-\$n 2>/dev/null || echo absent)\"
  done"
  echo
  echo "  Add one:   ops/household.sh add $HOST <name> <domain>"
  echo "  Watch:     ops/fleet-status.sh   ·   ops/tower.ts"
  other_machines
  exit $?
fi

if ! ssh "$HOST" "test -f $REMOTE_DIR/.env"; then
  echo "  ✗ no $REMOTE_DIR/.env on the host."
  echo "    Copy infra/container/.env.prod.example there, fill it in, and re-run."
  echo "    (This script will not write it: it holds the keys.)"
  exit 1
fi

# 4. Start ──────────────────────────────────────────────────────────────────
echo "  up…"
ssh "$HOST" "cd $REMOTE_DIR && MAURICE_IMAGE='$REMOTE_IMAGE' docker compose -f compose.prod.yml up -d --remove-orphans"
prune_images

echo
echo "✓ deployed. Health:"
ssh "$HOST" "cd $REMOTE_DIR && docker compose -f compose.prod.yml ps"
echo
echo "  Admin:     scripts/admin-relay.ts $HOST 3001 --ours   → http://localhost:3001/admin"
echo "             (not reachable through the public name nor the published port, by design)"
echo "  Logs:      ssh $HOST 'cd $REMOTE_DIR && docker compose -f compose.prod.yml logs -f'"
echo "  Processes: ssh $HOST 'cd $REMOTE_DIR && docker compose -f compose.prod.yml exec maurice supervisorctl -c /etc/supervisor/conf.d/maurice.conf status'"
