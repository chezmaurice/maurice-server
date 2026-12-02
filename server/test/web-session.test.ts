/**
 * The browser holds a session, not the member's API token (INV-AUTH-10).
 *
 * The apps open the garden in the browser with a link that carries the
 * member's API token (`/login?token=maur_…`). The browser used to keep that
 * token as its cookie: the permanent key of the member's connected tools,
 * sitting in a cookie jar, closed only by replacing the key everywhere. What
 * must hold now: the link opens a browser session; the cookie is that session,
 * never the token; the session reaches what the token reaches and nothing
 * more (no PIN, no keys, no console); it ends with the token; and the member
 * sees it and closes it like any other sign-in.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, test } from "bun:test";
import { Hono } from "hono";

const GARDENS = process.env.MAURICE_GARDENS_DIR ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "maurice-web-session-"));
process.env.MAURICE_GARDENS_DIR = GARDENS;

const { default: db } = await import("../src/db");
const { createSession, sessionKey } = await import("../src/services/auth");
const { createApiToken, revokeApiToken, requireAuth, requireAdmin, proxyAuth, viaApiToken } = await import("../src/middleware/auth");
const auth = (await import("../src/routes/auth")).default;
const me = (await import("../src/routes/me")).default;
const webLogin = (await import("../src/routes/web-login")).default;
const webAdmin = (await import("../src/routes/web-admin")).default;

const MEMBER = "wsess-member";
const ADMIN = "wsess-admin";
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'wsessmember', 'Member', 'standard')`, [MEMBER]);
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'wsessadmin', 'Admin', 'admin')`, [ADMIN]);

const app = new Hono();
app.use("*", proxyAuth);
app.route("/login", webLogin);
app.route("/api/auth", auth);
app.route("/api/me", me);
app.route("/admin", webAdmin);
app.get("/api/admin/probe", requireAuth, requireAdmin, (c) => c.json({ ok: true }));
app.get("/web/probe", (c) => c.json({ user: c.get("userId") ?? null, token: viaApiToken(c) }));

afterAll(() => {
  db.run(`DELETE FROM sessions WHERE user_id IN (?, ?)`, [MEMBER, ADMIN]);
  db.run(`DELETE FROM api_tokens WHERE user_id IN (?, ?)`, [MEMBER, ADMIN]);
  db.run(`DELETE FROM users WHERE id IN (?, ?)`, [MEMBER, ADMIN]);
});

/** The value the response sets the web cookie to, if it sets it. */
function webCookie(res: Response): string | null {
  for (const line of res.headers.getSetCookie()) {
    const m = line.match(/^maurice_session=([^;]*)/);
    if (m) return m[1];
  }
  return null;
}

async function openLink(token: string, cookie?: string): Promise<{ res: Response; session: string | null }> {
  const res = await app.request(`/login?token=${encodeURIComponent(token)}`, cookie ? { headers: { Cookie: cookie } } : {});
  return { res, session: webCookie(res) };
}

const browsers = (userId: string) =>
  (db.query(`SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND api_token_id IS NOT NULL`).get(userId) as { n: number }).n;

test("the link opens a browser session: the cookie is a session, never the token", async () => {
  const { rawToken } = await createApiToken(MEMBER, "mcp-settings", "mcp", true);
  const { res, session } = await openLink(rawToken);
  expect(res.status).toBe(302);
  expect(session).toBeTruthy();
  expect(session).not.toContain("maur_");
  expect(session).not.toBe(rawToken);
  // Kept as a hash like any session.
  expect(db.query(`SELECT 1 FROM sessions WHERE id = ?`).get(sessionKey(session!))).toBeTruthy();

  const probe = await (await app.request("/web/probe", { headers: { Cookie: `maurice_session=${session}` } })).json();
  expect(probe).toEqual({ user: MEMBER, token: true });
});

test("a browser session reaches what the token reaches, and no more", async () => {
  const { rawToken } = await createApiToken(ADMIN, "mcp-settings", "mcp", true);
  const { session } = await openLink(rawToken);
  const bearer = { Authorization: `Bearer ${session}`, "Content-Type": "application/json" };
  // Shown as a bearer or as the cookie, it is the token's reach.
  expect((await app.request("/api/auth/set-pin", { method: "POST", headers: bearer, body: JSON.stringify({ pin: "482915" }) })).status).toBe(403);
  expect((await app.request("/api/me/sessions", { headers: bearer })).status).toBe(403);
  expect((await app.request("/api/me/device-code", { method: "POST", headers: bearer })).status).toBe(403);
  expect((await app.request("/api/admin/probe", { headers: bearer })).status).toBe(403);
  // And never the console's, whatever cookie it is put in.
  const console = await app.request("/admin/dashboard", { headers: { Host: "localhost", Cookie: `maurice_admin=${session}` } });
  expect(console.status).toBe(302);
  expect(console.headers.get("location")).toContain("/admin/login");
  // A session the administrator signed in to is still the console's.
  const real = createSession(ADMIN).token;
  expect((await app.request("/admin/dashboard", { headers: { Host: "localhost", Cookie: `maurice_admin=${real}` } })).status).toBe(200);
});

test("a browser session ends with the token that opened it", async () => {
  const { id, rawToken } = await createApiToken(MEMBER, "wsess-revoked", "mcp", true);
  const { session } = await openLink(rawToken);
  expect((await app.request("/web/probe", { headers: { Cookie: `maurice_session=${session}` } })).status).toBe(200);
  revokeApiToken(id, MEMBER);
  expect((await app.request("/web/probe", { headers: { Cookie: `maurice_session=${session}` } })).status).toBe(401);
  expect(db.query(`SELECT 1 FROM sessions WHERE id = ?`).get(sessionKey(session!))).toBeNull();
});

test("the member sees a browser sign-in among their sessions and closes it", async () => {
  const { rawToken } = await createApiToken(MEMBER, "wsess-listed", "mcp", true);
  const { session } = await openLink(rawToken);
  const device = createSession(MEMBER).token;
  const list = (await (await app.request("/api/me/sessions", { headers: { Authorization: `Bearer ${device}` } })).json()) as { sessions: { id: string; browser: boolean }[] };
  const mine = list.sessions.filter((s) => s.browser);
  expect(mine.length).toBeGreaterThan(0);
  const closed = await app.request("/api/me/sessions/close-others", { method: "POST", headers: { Authorization: `Bearer ${device}` } });
  expect(closed.status).toBe(200);
  expect((await app.request("/web/probe", { headers: { Cookie: `maurice_session=${session}` } })).status).toBe(401);
});

test("opening the link again keeps the browser's session; a browser still holding the token is given a session", async () => {
  const { rawToken } = await createApiToken(MEMBER, "wsess-again", "mcp", true);
  const { session } = await openLink(rawToken);
  const before = browsers(MEMBER);
  const again = await openLink(rawToken, `maurice_session=${session}`);
  expect(again.session).toBeNull();
  expect(browsers(MEMBER)).toBe(before);

  // A cookie set before browser sessions: the token itself.
  const res = await app.request("/web/probe", { headers: { Cookie: `maurice_session=${rawToken}` } });
  expect(res.status).toBe(200);
  const swapped = webCookie(res);
  expect(swapped).toBeTruthy();
  expect(swapped).not.toContain("maur_");
  expect(await (await app.request("/web/probe", { headers: { Cookie: `maurice_session=${swapped}` } })).json()).toEqual({ user: MEMBER, token: true });
});

test("INV-ISO-13: neither the token nor the browser session it opened erases the member or brings an archive in", async () => {
  const { rawToken } = await createApiToken(MEMBER, "wsess-erase", "full", true);
  const { session } = await openLink(rawToken);
  const body = JSON.stringify({ scope: "data", confirm: "wsessmember", password: "x" });
  for (const headers of [
    { Authorization: `Bearer ${rawToken}` },
    { Authorization: `Bearer ${session}` },
    { Cookie: `maurice_session=${session}` },
  ]) {
    const erase = await app.request("/api/me/erase", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body });
    expect([401, 403]).toContain(erase.status);
    const imp = await app.request("/api/me/import", { method: "POST", headers: { ...headers, "Content-Type": "application/gzip" }, body: new Uint8Array([0x1f, 0x8b]) });
    expect([401, 403]).toContain(imp.status);
  }
  // Refused: 403 to a token or a session it opened, 401 to the cookie, which the API does not read at all.
  // The member is still there.
  expect(db.query(`SELECT 1 FROM users WHERE id = ?`).get(MEMBER)).toBeTruthy();
});
