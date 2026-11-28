#!/usr/bin/env bun
/**
 * The door to the admin console of a household that runs in a container.
 *
 *   scripts/admin-relay.ts <ssh-host> <port> --ours
 *   scripts/admin-relay.ts local <port> --listen <port here> --ours
 *   scripts/admin-relay.ts <ssh-host> <port> --reason "<one plain sentence>" [--member <username>]
 *
 * <port> is the port the container publishes for its API on its host (3001
 * with compose.prod.yml, 13001 with compose.yml, the household's admin port
 * with compose.household.yml): it is how the container is found. The relay
 * listens on 127.0.0.1 here — on the same port, or on --listen — and carries
 * each connection, through ssh and `docker exec`, to 127.0.0.1:3001 INSIDE
 * the container. Then open http://localhost:<port here>/admin. ^C closes it.
 * `local` instead of an ssh host is a container on this very machine.
 *
 * Why not the published port itself, or `ssh -L` onto it: the console hands
 * out every provider key, so the server's loopback guard
 * (server/src/middleware/loopback.ts) asks the socket where the request came
 * from, and a connection through a published port reaches the container from
 * Docker's bridge, not from 127.0.0.1. It is refused, rightly. A connection
 * made inside the container is a loopback one, and whoever can run
 * `docker exec` on the host already holds everything the console hands out —
 * so this opens nothing the guard was closing. Without it a fresh container
 * could never run /admin/setup.
 *
 * `--ours` is your word that the household is your own. If you host it for
 * someone else, opening its console is a look into their home, and a look is
 * said to its members first: `--reason` is written in the household's
 * register of interventions (scripts/operator-look.ts, kind `data`; they read
 * it under Settings → My data) before the port is opened — and if the line
 * cannot be written, nothing opens. One of the two is required.
 *
 * The ssh connection is this program's own and dies with it.
 */
import { tmpdir } from "os";
import { join } from "path";
import { rmSync } from "fs";

const argv = process.argv.slice(2);
const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const [host, portArg] = argv;
const port = Number(portArg);
const local = host === "local";
// A local container already holds its published port on this machine.
const listen = Number(opt("--listen") ?? (local ? NaN : port));
const ours = argv.includes("--ours");
const reason = opt("--reason")?.trim();
const member = opt("--member")?.trim();
if (!host || !Number.isInteger(port) || port <= 0 || !Number.isInteger(listen) || listen <= 0
  || (!ours && !reason) || (ours && reason)) {
  console.error('usage: admin-relay.ts <ssh-host> <port> --ours');
  console.error('       admin-relay.ts local <port> --listen <port here> --ours');
  console.error('       admin-relay.ts <ssh-host> <port> --reason "<one plain sentence>" [--member <username>]');
  console.error("<port> is the one the container publishes on its host. A household that is not");
  console.error("yours opens only with a reason: its members read it.");
  process.exit(2);
}
/** One word for the remote shell, whatever the sentence holds. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// One master connection of our own: a console page is a dozen requests, and a
// fresh ssh handshake for each would make it crawl. Not the shared
// ControlMaster of the deploys — that one outlives whoever uses it.
const sock = join(tmpdir(), `maurice-admin-${process.pid}.sock`);
const SSH = ["ssh", "-S", sock, "-o", "ConnectTimeout=10"];
const master = local ? null : Bun.spawn(
  ["ssh", "-M", "-S", sock, "-N", "-o", "ControlPersist=no", "-o", "ConnectTimeout=10", host],
  { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
);
/** A command for the machine the container is on: there by ssh, or here. */
const there = (cmd: string) => (local ? ["sh", "-c", cmd] : [...SSH, host!, cmd]);

let closing = false;
function close(code: number): never {
  closing = true;
  try { master?.kill(); } catch {}
  try { rmSync(sock, { force: true }); } catch {}
  process.exit(code);
}
process.on("SIGINT", () => close(0));
process.on("SIGTERM", () => close(0));
void master?.exited.then((code) => {
  if (!closing) {
    console.error(`✗ the ssh connection to ${host} ended (exit ${code})`);
    close(1);
  }
});

async function remote(cmd: string): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(there(cmd), { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  const out = await new Response(p.stdout).text();
  return { code: await p.exited, out: out.trim() };
}

// Wait for the connection, then ask the host which container publishes the port.
let container = "";
for (let i = 0; i < 40 && !container; i++) {
  if (!local) {
    await new Promise((r) => setTimeout(r, 300));
    const check = Bun.spawnSync([...SSH, "-O", "check", host], { stdout: "ignore", stderr: "ignore" });
    if (check.exitCode !== 0) continue;
  }
  const found = await remote(`docker ps --filter publish=${port} --format '{{.Names}}'`);
  if (found.code !== 0) { console.error(`✗ could not list the containers on ${host}`); close(1); }
  const names = found.out.split("\n").filter(Boolean);
  if (names.length !== 1) {
    console.error(names.length
      ? `✗ several containers publish :${port} on ${host}: ${names.join(", ")}`
      : `✗ no running container publishes :${port} on ${host} — \`docker ps\` there shows the ports`);
    close(1);
  }
  container = names[0]!;
}
if (!container) { console.error(`✗ no ssh connection to ${host}`); close(1); }

// Not ours: the reason goes in the household's register before anything
// listens here. No line, no door.
if (!ours) {
  const tell = `docker exec ${container} bun /app/server/scripts/operator-look.ts data --reason ${sh(reason!)}`
    + (member ? ` --member ${sh(member)}` : "");
  const told = await remote(tell);
  if (told.code !== 0 || !told.out.includes('"ok":true')) {
    console.error(`✗ the look was not written in ${container}'s register — nothing opened.`);
    if (told.out) console.error(`  ${told.out}`);
    close(1);
  }
  console.log(`✓ written in ${container}'s register: data — ${reason}  (${told.out})`);
}

// What runs in the container for each connection: stdin → the API's loopback
// port, its answer → stdout. Bun is the one tool the image is sure to have.
const PIPE = `
(async () => {
  let s;
  try {
    s = await Bun.connect({ hostname: "127.0.0.1", port: 3001, socket: {
      data(_, d) { process.stdout.write(d); },
      close() { setTimeout(() => process.exit(0), 50); },
      error() { process.exit(1); },
    } });
  } catch { process.exit(1); }
  for await (const chunk of Bun.stdin.stream()) {
    let off = 0;
    while (off < chunk.length) {
      const n = s.write(chunk.subarray(off));
      if (n < 0) process.exit(1);
      off += n;
      if (off < chunk.length) await new Promise((r) => setTimeout(r, 5));
    }
  }
  s.end();
})();
`;
const b64 = Buffer.from(PIPE).toString("base64");
// One string, because ssh hands it to the remote shell: the single quotes keep
// it whole, and base64 has nothing in it a shell would read.
const remoteCmd = `docker exec -i ${container} bun -e 'eval(atob("${b64}"))'`;

type Conn = { proc: ReturnType<typeof Bun.spawn>; pending: Uint8Array[]; ended: boolean };

function flush(socket: import("bun").Socket<Conn>) {
  const c = socket.data;
  while (c.pending.length) {
    const head = c.pending[0]!;
    const n = socket.write(head);
    if (n < 0) return;
    if (n < head.length) { c.pending[0] = head.subarray(n); return; }
    c.pending.shift();
  }
  if (c.ended) socket.end();
}

Bun.listen<Conn>({
  hostname: "127.0.0.1",
  port: listen,
  socket: {
    open(socket) {
      const proc = Bun.spawn(there(remoteCmd), { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      socket.data = { proc, pending: [], ended: false };
      void (async () => {
        try {
          for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
            socket.data.pending.push(chunk);
            flush(socket);
          }
        } catch {}
        socket.data.ended = true;
        flush(socket);
      })();
    },
    data(socket, chunk) {
      const sink = socket.data.proc.stdin as import("bun").FileSink;
      sink.write(chunk);
      sink.flush();
    },
    drain(socket) { flush(socket); },
    close(socket) { try { socket.data.proc.kill(); } catch {} },
    error(socket) { try { socket.data.proc.kill(); } catch {} },
  },
});

console.log(`⇄ http://localhost:${listen}/admin → ${container}${local ? "" : ` on ${host}`}   (^C closes it)`);
