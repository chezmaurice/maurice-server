# Several households on one machine

`compose.prod.yml` is one Maurice and its own Caddy — the right shape for a
machine a client owns. This is the other shape: a host that carries several
households, which is how the hosted instances and the demo fleet get served
without a machine each.

The `ops/…` commands this page names (`household.sh`, `admin.ts`,
`fleet-status.ts`, `tower.ts`) are the operator's own scripts and are not part
of this repository. What they drive is here — `compose.household.yml`,
`compose.caddy.yml`, `Caddyfile.multi`, `scripts/deploy.sh` — and the page says
what each step does, so the same host can be run by hand or with scripts of
your own.

Measured on the production image, idle: **~260 MB per household**, plus ~15 MB
for Caddy. A 8 GB machine therefore holds around twenty; 16 GB, forty. (Before
September 2026 a household ran one Astro dev server per member and cost two to
three times that — see `docs/garden-server-mode.md`.)

## The shape

```
              :80 :443
                 │
         ┌───────▼────────┐   maurice-edge (a docker network, nothing published)
         │  maurice-caddy │
         └──┬────────┬────┘
            │        │       one door per household: a relay of port 3001,
     door-example  door-review   …      known here as `maurice-<name>`
            │        │       ── each household's own network, itself and its door ──
   maurice-example  maurice-review
      │               │
   volume          volume          one per household: databases, gardens, files
 maurice-example_home  maurice-review_home
```

- **One compose project per household** (`maurice-<name>`), so its volume is
  its own and two households cannot reach each other's data by accident.
- **One network per household.** A household is on its own network and no
  other; its `door`, a second small container of the same project, is the one
  thing that is also on `maurice-edge`, where it answers to the household's
  name and passes port 3001 through. Two households have no address at which
  to reach each other, nor the services that sit beside Caddy. Going back to a
  compose file from before this needs `up -d --remove-orphans`, or the old
  door keeps the household's name on `maurice-edge`.
- **Not root.** A household's services run as an ordinary account (10001,
  `maurice` in the image) that owns its data volume and its home and nothing
  of the application: it cannot rewrite the server it runs. A first step of
  the same project, `own-files`, hands the volume's files to that account at
  every `up` — after an archive was poured in as root, for instance — and is
  the only thing here that runs as root, with two capabilities and no network.
  Going back to an image or compose file from before this needs the files
  given back first: `docker run --rm -v maurice-<name>_home:/v busybox chown -R 0:0 /v`.
  `docker cp` into a household's container leaves files that are root's, which
  the household can neither change nor remove: copy into the volume from a
  separate container and `up`, or fix the owner afterwards.
- **One shared Caddy**, the only thing with a published port. It routes by the
  name in the request, gets a certificate per name from Let's Encrypt, and
  refuses a name it was never told about.
- **`sites/<name>.caddy`** is what tells it about a name. Adding a household is
  a new file and a reload — never an edit to a file someone else's household
  depends on, and never a restart of the others.
- **The admin console** refuses any request that did not come from inside the
  container, the port a household publishes on loopback included. That port —
  one per household — is how `scripts/admin-relay.ts <host> <port>` finds the
  household: it carries a local port into the container through ssh and
  `docker exec`. The operator's `admin.ts <household>` does it in one word
  (`admin: ssh://<host>:<port>` in `~/.maurice/ops/fleet.yaml`, the tower's
  `a` key). On a household that is not yours it wants `--reason`, written in
  the household's register before the door opens.

## The first time, on a fresh machine

1. **The machine.** `infra/cloud-init/maurice.yaml` as its user data: it
   installs Docker, makes `/opt/maurice`, and does nothing else. Put your own
   ssh key in it first.
2. **The shared settings**, once, on the host: `/opt/maurice/defaults.env`
   holding what every household needs — the embedding endpoint and key
   (`CORPUS_EMBEDDING_*`, see `.env.prod.example`) and `MAURICE_ACME_EMAIL`,
   the address Let's Encrypt writes to about certificates. Every household's
   env file starts as a copy of it, and the edge reads it too. Web search
   needs `STAAN_API_KEY` there (Staan, EU; `TAVILY_API_KEY` is the older
   provider and answers only where no Staan key is set). Push to the Apple
   apps needs nothing there: a hosted household holds no Apple key and hands
   its pushes to the operator's push relay (`MAURICE_PUSH_RELAY_URL`, on by
   default), which signs them; the key is the relay's, in no household's
   container.
3. **The image and the compose files**: `scripts/deploy.sh <ssh-host>` builds
   here and ships there. Through a registry, or it pipes 2 GB over ssh every
   time: `export MAURICE_REGISTRY=rg.fr-par.scw.cloud/<namespace>` here, and on
   the host, once, `docker login rg.fr-par.scw.cloud -u nologin` with a secret
   key that can only read that registry.
4. **The door**: `ops/household.sh edge <ssh-host>`.
5. **A household**: `ops/household.sh add <ssh-host> example example.maurice.example`,
   then point that name at the machine with a plain A record — **unproxied**.
   Add `--from <archive>` to start it from a household archive instead of
   empty (`docs/household-archive.md`): a demo becoming someone's own, or a
   household moving host.
   Whoever proxies the traffic terminates the TLS and reads the clear text,
   which is the line this arrangement exists to stay on the right side of.
6. **Finish the setup** through the door the command prints:
   `scripts/admin-relay.ts <host> <port> --ours`, then
   `http://localhost:<port>/admin`. Once the household has a line in
   `~/.maurice/ops/fleet.yaml` with that port as `admin: ssh://<host>:<port>`,
   the operator's `admin.ts <name>` is the same thing in one word.

## Afterwards

```
ops/household.sh list    <host>            who lives here, and is it running
ops/household.sh up      <host> <name>     (re)start one
ops/household.sh restart <host> <name>
ops/household.sh remove  <host> <name>     stop it, keep its data
ops/household.sh purge   <host> <name>     stop it, delete its data
scripts/deploy.sh        <host> [tag]      a new image for everyone on the host
```

## Pausing a household

A line `MAURICE_SUSPENDED=1` in `households/<name>.env`, with the container
stopped, is a paused household: `scripts/deploy.sh` leaves it stopped rather
than waking it on the new image, and `infra/host/backup.sh` skips it without
calling it a failure — nothing in it changes while it is stopped, so its last
snapshot stands. Its volume is untouched. Remove the line and `up` it to wake
it. The last `MAURICE_SUSPENDED=` line of the file decides, as it does for
Docker; and a household marked but still running is backed up like any
other — the mark never silences one that is still being written to. Whatever manages a household's subscription sets and clears it; nothing
in this repository does.

## Updating everyone

```
scripts/deploy.sh <host>
```

That is the whole update: build the image here, push it, and recreate every
household on the host onto it, one after the other — each is down for the few
seconds its container takes to answer `/healthz` again, and its data volume
never moves. The image shipped is recorded in `/opt/maurice/image.env`, which
`ops/household.sh` reads on every `up`, `restart` and `add`, so a restart
later lands on the same image. The previous image stays on the host for a
rollback (`MAURICE_IMAGE=<registry>/maurice:<old tag> ops/household.sh up
<host> <name>`); dangling layers are pruned. `ops/fleet-status.ts` and
`ops/tower.ts` show which version each household runs — add the household's
public name to `~/.maurice/ops/fleet.yaml` when you add it here, with `deploy:
scripts/deploy.sh <host>` and `admin: ssh://<host>:<its loopback port>`. The
`add` command prints that entry ready to paste.

**Several machines.** A fleet whose hosting service opens machines by itself
(the tower does, when a sign-up finds no seat) is updated from its first
machine: after the households of `<host>`, `deploy.sh` asks the tower's worker
there (`docker exec chezmaurice-tower-worker bun cli.ts hosts`) for the other
machines in service and ships the same tag to each, with the first machine's
ssh key and a host key taken from the tower, never accepted from the network.
It ends by naming every machine it reached, and fails naming those it could
not. `MAURICE_DEPLOY_ONE_HOST=1` stops after `<host>` and lists what was left;
`MAURICE_TOWER_WORKER` names another container. A host without that container
is deployed alone, as before.

## Moving a household off this machine

The point of hosting a friend's Maurice is to hand it back. Everything that
household owns is in one docker volume:

```
docker run --rm -v maurice-<name>_home:/v -v "$PWD":/out busybox \
  tar czf /out/<name>.tar.gz -C /v .
```

Restore it into a volume on their own machine, point the name at it, and
`ops/household.sh purge` here. `ops/README.md` has the rest of the hand-over.
