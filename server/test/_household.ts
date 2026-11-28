/**
 * A whole household that exists for one test file: the real server
 * (index.ts), started as its own process on a free loopback port, with a
 * home, a data directory and gardens of its own under a temporary directory.
 * Nothing in it is anyone's: its members are created by the suite, through
 * the same routes an app uses. The ports of the services a real household
 * runs beside the server (tool gateway, search, web engine) point nowhere,
 * so this one cannot reach them.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Member = { id: string; username: string; token: string };
export type Household = {
  base: string;
  dir: string;
  admin: Member;
  /** A new member, signed in on a device by the admin's code. */
  join(username: string, role?: "standard" | "guest"): Promise<Member>;
  call(token: string | null, method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<Response>;
  stop(): Promise<void>;
};

async function freePort(): Promise<number> {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = probe.port as number;
  await probe.stop(true);
  return port;
}

/** `settings`: environment the household is started with, beside its own.
 *  `prepare`: what to put in its folder before the server starts (a manifest it reads once, at boot). */
export async function startHousehold(settings: Record<string, string> = {}, prepare?: (dir: string) => void): Promise<Household> {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "maurice-household-"));
  for (const d of ["data", "gardens"]) fs.mkdirSync(path.join(dir, d));
  prepare?.(dir);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    TMPDIR: dir,
    MAURICE_DATA_DIR: path.join(dir, "data"),
    MAURICE_GARDENS_DIR: path.join(dir, "gardens"),
    MAURICE_BIND_HOST: "127.0.0.1",
    MAURICE_PUSH_RELAY_URL: "off",
    MAURICE_TLS_CERT: path.join(dir, "none.crt"),
    MAURICE_TLS_KEY: path.join(dir, "none.key"),
    MAURICE_PORT_MCP_GATEWAY: "1",
    MAURICE_PORT_QDRANT: "1",
    MAURICE_PORT_WEB: "1",
    MAURICE_PORT_CALIBRE_WEB: "1",
    PORT: String(port),
    ...settings,
  };
  const log = fs.openSync(path.join(dir, "server.log"), "w");
  const proc = Bun.spawn(["bun", path.resolve(import.meta.dir, "../index.ts")], {
    cwd: path.resolve(import.meta.dir, ".."), env, stdout: log, stderr: log,
  });

  const call: Household["call"] = (token, method, url, body, headers = {}) =>
    fetch(base + url, {
      method,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const stop = async () => {
    proc.kill();
    await proc.exited;
    fs.closeSync(log);
    fs.rmSync(dir, { recursive: true, force: true });
  };

  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      const up = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);
      if (up) break;
      if (proc.exitCode !== null || Date.now() > deadline) {
        throw new Error(`the test household did not start:\n${fs.readFileSync(path.join(dir, "server.log"), "utf8").slice(-2000)}`);
      }
      await Bun.sleep(100);
    }

    const setup = await call(null, "POST", "/api/auth/setup", {
      username: "household-admin", password: "a password for a test household 1", display_name: "Admin",
    });
    if (setup.status !== 201) throw new Error(`setup: ${setup.status} ${await setup.text()}`);
    const made = (await setup.json()) as { user: { id: string }; token: string };
    const admin: Member = { id: made.user.id, username: "household-admin", token: made.token };

    const join: Household["join"] = async (username, role = "standard") => {
      const created = await call(admin.token, "POST", "/api/users", { username, display_name: username, role });
      if (created.status !== 201) throw new Error(`create ${username}: ${created.status} ${await created.text()}`);
      const { id } = (await created.json()) as { id: string };
      const invite = await call(admin.token, "POST", `/api/users/${id}/invite`, {});
      const { code } = (await invite.json()) as { code: string };
      const enrolled = await call(null, "POST", "/api/auth/enroll", { code, device_id: `device-${username}` });
      if (enrolled.status !== 200) throw new Error(`enroll ${username}: ${enrolled.status} ${await enrolled.text()}`);
      const { token } = (await enrolled.json()) as { token: string };
      return { id, username, token };
    };

    return { base, dir, admin, join, call, stop };
  } catch (e) {
    await stop().catch(() => {});
    throw e;
  }
}
