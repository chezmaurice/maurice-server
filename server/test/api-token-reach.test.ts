/**
 * What an API token (`maur_…`) does not reach, and who creates the first
 * administrator.
 *
 * INV-AUTH-10 — the token a connected tool holds reads and writes as the
 * member and stops there: it sets no PIN, changes no password, is not shown
 * and does not replace or revoke the member's keys, and — scope `mcp` — is
 * not an administrator's credential. A session does all of it.
 *
 * INV-AUTH-08 — while a household has no administrator, the first one is
 * created from the machine the server runs on, not from its public name.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const GARDENS = process.env.MAURICE_GARDENS_DIR ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "maurice-token-reach-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const { default: db } = await import("../src/db");
const { createSession } = await import("../src/services/auth");
const { createApiToken, requireAuth, requireAdmin, proxyAuth, viaApiToken } = await import("../src/middleware/auth");
const auth = (await import("../src/routes/auth")).default;
const me = (await import("../src/routes/me")).default;
const users = (await import("../src/routes/users")).default;

const MEMBER = "reach-member";
const ADMIN = "reach-admin";
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'reachmember', 'Member', 'standard')`, [MEMBER]);
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'reachadmin', 'Admin', 'admin')`, [ADMIN]);
// A garden that is a repository, so GET /api/me/git has something to hand out.
const garden = path.join(GARDENS, "reachmember");
fs.mkdirSync(path.join(garden, ".git"), { recursive: true });

const app = new Hono();
app.use("*", proxyAuth);
app.route("/api/auth", auth);
app.route("/api/me", me);
app.route("/api/users", users);
app.get("/api/admin/probe", requireAuth, requireAdmin, (c) => c.json({ ok: true }));
app.get("/web/probe", (c) => c.json({ user: c.get("userId") ?? null, token: viaApiToken(c) }));

const session = (id: string) => createSession(id).token;
const apiToken = async (id: string, scope: "mcp" | "full") => (await createApiToken(id, `reach-${scope}`, scope, true)).rawToken;

function call(method: string, url: string, token: string, body?: unknown) {
  return app.request(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

afterAll(() => {
  db.run(`DELETE FROM api_tokens WHERE user_id IN (?, ?)`, [MEMBER, ADMIN]);
  db.run(`DELETE FROM sessions WHERE user_id IN (?, ?)`, [MEMBER, ADMIN]);
  db.run(`DELETE FROM users WHERE id IN (?, ?)`, [MEMBER, ADMIN]);
});

// What turns a key into something more than a key. Each is refused to an API
// token of either scope, and none of them changes anything.
const CLOSED: Array<[string, string, unknown?]> = [
  ["POST", "/api/auth/set-pin", { pin: "482915" }],
  ["POST", "/api/auth/password", { current_password: "x", new_password: "a long enough new password 1" }],
  ["GET", "/api/me/git"],
  ["POST", "/api/me/git/rotate"],
  ["PUT", "/api/me/git/export", { conversations: true }],
  ["POST", "/api/users/me/mcp-token", { rotate: false }],
  ["POST", "/api/users/me/mcp-token", { rotate: true }],
  ["DELETE", "/api/users/me/mcp-token"],
  ["POST", "/api/me/device-code"],
  ["POST", "/api/me/guest-invite"],
];

describe("INV-AUTH-10: an API token stays a key", () => {
  for (const scope of ["mcp", "full"] as const) {
    test(`a ${scope} token sets no PIN, and neither reads nor replaces the member's keys`, async () => {
      const token = await apiToken(MEMBER, scope);
      const keysBefore = db.query(`SELECT id FROM api_tokens WHERE user_id = ? ORDER BY id`).all(MEMBER);
      for (const [method, url, body] of CLOSED) {
        const res = await call(method, url, token, body);
        expect(`${method} ${url} ${res.status}`).toBe(`${method} ${url} 403`);
      }
      const row = db.query(`SELECT pin_hash FROM users WHERE id = ?`).get(MEMBER) as { pin_hash: string | null };
      expect(row.pin_hash).toBeNull();
      expect(db.query(`SELECT id FROM api_tokens WHERE user_id = ? ORDER BY id`).all(MEMBER)).toEqual(keysBefore);
      // It still is the member, for what a tool reads.
      expect((await call("GET", "/api/users/me", token)).status).toBe(200);
    });
  }

  test("the key cannot become a session by way of a PIN it set", async () => {
    const token = await apiToken(MEMBER, "mcp");
    await call("POST", "/api/auth/set-pin", token, { pin: "482915" });
    const login = await app.request("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.9.0.1" },
      body: JSON.stringify({ user_id: MEMBER, pin: "482915" }),
    });
    expect(login.status).not.toBe(200);
  });

  test("a session does what the key does not", async () => {
    const token = session(MEMBER);
    expect((await call("POST", "/api/users/me/mcp-token", token, { rotate: false })).status).toBe(200);
    expect((await call("GET", "/api/me/git", token)).status).toBe(200);
    expect((await call("POST", "/api/auth/set-pin", token, { pin: "482915" })).status).toBe(200);
    db.run(`UPDATE users SET pin_hash = NULL WHERE id = ?`, [MEMBER]);
  });

  test("an administrator's mcp token is not an administrator's credential", async () => {
    expect((await call("GET", "/api/admin/probe", await apiToken(ADMIN, "mcp"))).status).toBe(403);
    expect((await call("GET", "/api/users/invites", await apiToken(ADMIN, "mcp"))).status).toBe(403);
    // A `full` token is the one an administrator mints for their own scripts.
    expect((await call("GET", "/api/admin/probe", await apiToken(ADMIN, "full"))).status).toBe(200);
    expect((await call("GET", "/api/admin/probe", session(ADMIN))).status).toBe(200);
  });

  test("the key is known for a key when it comes as the web cookie too", async () => {
    const token = await apiToken(MEMBER, "mcp");
    const res = await app.request("/web/probe", { headers: { Cookie: `maurice_session=${token}` } });
    expect(await res.json()).toEqual({ user: MEMBER, token: true });
    const viaSession = await app.request("/web/probe", { headers: { Authorization: `Bearer ${session(MEMBER)}` } });
    expect(await viaSession.json()).toEqual({ user: MEMBER, token: false });
  });
});

describe("INV-AUTH-08: the first administrator is created from the machine", () => {
  const setup = (headers: Record<string, string>, body: unknown = { username: "firstadmin", password: "a first password, long 1" }) =>
    app.request("/api/auth/setup", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  test("a household with no administrator refuses one from its public name", async () => {
    // The suites share one database: set its administrators aside for the test.
    const admins = (db.query(`SELECT id FROM users WHERE role = 'admin'`).all() as { id: string }[]).map((r) => r.id);
    for (const id of admins) db.run(`UPDATE users SET role = 'standard' WHERE id = ?`, [id]);
    try {
      for (const headers of [
        { Host: "coline.chezmaurice.eu" },
        { Host: "192.168.1.20:3001" },
        { Host: "localhost:3001", "cf-ray": "8f0a-CDG" },
        { Host: "localhost:3001", "cf-connecting-ip": "203.0.113.7" },
        {},
      ]) {
        const res = await setup(headers);
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("setup_local_only");
      }
      expect(db.query(`SELECT 1 FROM users WHERE username = 'firstadmin'`).get()).toBeNull();

      // From the machine: a weak password is refused, a sound one creates the admin.
      const weak = await setup({ Host: "localhost:3001" }, { username: "firstadmin", password: "firstadmin" });
      expect(weak.status).toBe(400);
      const res = await setup({ Host: "localhost:3001" });
      expect(res.status).toBe(201);
      expect((await res.json()).user.role).toBe("admin");
      // And only once.
      expect((await setup({ Host: "localhost:3001" })).status).toBe(409);
    } finally {
      const created = db.query(`SELECT id FROM users WHERE username = 'firstadmin'`).get() as { id: string } | null;
      if (created) {
        db.run(`DELETE FROM sessions WHERE user_id = ?`, [created.id]);
        db.run(`DELETE FROM users WHERE id = ?`, [created.id]);
      }
      for (const id of admins) db.run(`UPDATE users SET role = 'admin' WHERE id = ?`, [id]);
    }
  });
});
