/**
 * Sessions: what the database keeps of them, and what a member does with
 * their own.
 *
 * INV-AUTH-02 — a session token is kept as its SHA-256: nothing in the
 * `sessions` table is a token a reader of the database could use, and rows
 * written before the change are rekeyed without signing anyone out.
 *
 * INV-AUTH-06 — a member sees the devices signed in as them and closes one,
 * or all the others; a closed session is refused at once; nobody lists or
 * closes someone else's, and an API token does neither.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";

const { default: db } = await import("../src/db");
const { createSession, validateSession, revokeSession, rekeySessions, sessionKey, closeIdleSessions, nameSessionInstall, SESSION_IDLE_DAYS, SESSION_BRIEF_IDLE_DAYS } = await import("../src/services/auth");
const { createApiToken, proxyAuth } = await import("../src/middleware/auth");
const me = (await import("../src/routes/me")).default;
const users = (await import("../src/routes/users")).default;
const auth = (await import("../src/routes/auth")).default;
const console_ = (await import("../src/routes/web-admin")).default;

const ADA = "own-sessions-ada";
const BEN = "own-sessions-ben";
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'ownsessada', 'Ada', 'standard')`, [ADA]);
db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'ownsessben', 'Ben', 'standard')`, [BEN]);

const app = new Hono();
app.use("*", proxyAuth);
app.route("/api/me", me);
app.route("/api/users", users);
app.route("/api/auth", auth);
app.route("/admin", console_);

const call = (token: string, method: string, url: string) =>
  app.request(url, { method, headers: { Authorization: `Bearer ${token}` } });
const list = async (token: string) => ((await (await call(token, "GET", "/api/me/sessions")).json()) as { sessions: any[] }).sessions;

beforeEach(() => {
  db.run(`DELETE FROM sessions WHERE user_id IN (?, ?)`, [ADA, BEN]);
});
afterAll(() => {
  db.run(`DELETE FROM api_tokens WHERE user_id IN (?, ?)`, [ADA, BEN]);
  db.run(`DELETE FROM member_devices WHERE user_id IN (?, ?)`, [ADA, BEN]);
  db.run(`DELETE FROM users WHERE id IN (?, ?)`, [ADA, BEN]);
});

describe("INV-AUTH-02: the database holds no session token", () => {
  test("a session is kept under the hash of its token", () => {
    const { token } = createSession(ADA, "device-1");
    const rows = db.query(`SELECT * FROM sessions WHERE user_id = ?`).all(ADA) as Record<string, unknown>[];
    expect(rows).toHaveLength(1);
    for (const value of Object.values(rows[0]!)) expect(String(value)).not.toContain(token);
    expect(rows[0]!.id).toBe(sessionKey(token));
    expect(validateSession(token)).toEqual({ userId: ADA, deviceId: "device-1", scope: null });
    // The key is not a credential: presenting it opens nothing.
    expect(validateSession(String(rows[0]!.id))).toBeNull();
    revokeSession(token);
    expect(validateSession(token)).toBeNull();
  });

  test("a row from before the change is rekeyed once, and its device stays signed in", () => {
    const old = "an-old-session-token-kept-in-the-clear";
    db.run(`INSERT INTO sessions (id, user_id, device_id) VALUES (?, ?, 'old-device')`, [old, ADA]);
    expect(rekeySessions()).toBe(1);
    expect(rekeySessions()).toBe(0);
    expect(db.query(`SELECT 1 FROM sessions WHERE id = ?`).get(old)).toBeNull();
    expect(validateSession(old)).toEqual({ userId: ADA, deviceId: "old-device", scope: null });
  });
});

describe("INV-AUTH-06: a member's sessions are theirs to see and to close", () => {
  test("the list names each session without being a way in, and marks the one asking", async () => {
    // The id a device paired under is not the one its app names itself by:
    // the session is the install's once the app has said what it runs on.
    const phone = createSession(ADA, "paired-as-something-else").token;
    const tablet = createSession(ADA).token;
    expect((await list(phone)).find((s) => s.current).device).toBeNull();
    const said = await app.request("/api/users/me/device", {
      method: "POST", headers: { Authorization: `Bearer ${phone}`, "Content-Type": "application/json" },
      body: JSON.stringify({ install_id: "install-phone", platform: "iOS", model: "iPhone", app: "maurice", app_version: "1.0" }),
    });
    expect(said.status).toBe(200);
    const sessions = await list(phone);
    expect(sessions).toHaveLength(2);
    expect(sessions.filter((s) => s.current)).toHaveLength(1);
    const raw = JSON.stringify(sessions);
    for (const secret of [phone, tablet, sessionKey(phone), sessionKey(tablet)]) expect(raw).not.toContain(secret);
    expect(sessions.find((s) => s.current).device).toEqual({ platform: "iOS", model: "iPhone", app: "maurice", app_version: "1.0" });
    expect(sessions.find((s) => !s.current).device).toBeNull();
    // Said with a key, the device is recorded and no sign-in is named by it.
    const key = (await createApiToken(ADA, "own-sessions-device", "full")).rawToken;
    const byKey = await app.request("/api/users/me/device", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ install_id: "install-other", platform: "macOS" }),
    });
    expect(byKey.status).toBe(200);
    expect(db.query(`SELECT COUNT(*) AS n FROM member_devices WHERE install_id = 'install-other'`).get()).toEqual({ n: 1 });
    expect(db.query(`SELECT COUNT(*) AS n FROM sessions WHERE install_id = 'install-other'`).get()).toEqual({ n: 0 });
    for (const s of sessions) expect((await call(s.id, "GET", "/api/me/sessions")).status).toBe(401);
  });

  test("closing one signs that device out at once, and only that one", async () => {
    const phone = createSession(ADA).token;
    const lost = createSession(ADA).token;
    const target = (await list(phone)).find((s) => !s.current);
    expect((await call(phone, "DELETE", `/api/me/sessions/${target.id}`)).status).toBe(200);
    expect((await call(lost, "GET", "/api/me/sessions")).status).toBe(401);
    expect((await call(phone, "GET", "/api/me/sessions")).status).toBe(200);
    expect((await call(phone, "DELETE", `/api/me/sessions/${target.id}`)).status).toBe(404);
  });

  test("closing the others leaves the session asking, and nobody else's", async () => {
    const phone = createSession(ADA).token;
    const others = [createSession(ADA).token, createSession(ADA).token];
    const bens = createSession(BEN).token;
    const res = await call(phone, "POST", "/api/me/sessions/close-others");
    expect(await res.json()).toEqual({ closed: 2 });
    for (const t of others) expect(validateSession(t)).toBeNull();
    expect(validateSession(phone)).not.toBeNull();
    expect(validateSession(bens)).not.toBeNull();
  });

  test("a PIN that replaces another signs the other devices out; a first PIN does not", async () => {
    const setPin = (token: string, pin: string) =>
      app.request("/api/auth/set-pin", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ pin }) });
    db.run(`UPDATE users SET pin_hash = NULL WHERE id = ?`, [ADA]);
    const phone = createSession(ADA).token;
    const tablet = createSession(ADA).token;
    const bens = createSession(BEN).token;
    // The first PIN: the tablet a new member enrolled by code stays signed in.
    expect((await setPin(phone, "482915")).status).toBe(200);
    expect(validateSession(tablet)).not.toBeNull();
    // A refused PIN changes nothing.
    expect((await setPin(phone, "1234")).status).toBe(400);
    expect(validateSession(tablet)).not.toBeNull();
    // The change: the tablet is out, the phone that asked and Ben are not.
    expect((await setPin(phone, "739184")).status).toBe(200);
    expect(validateSession(tablet)).toBeNull();
    expect(validateSession(phone)).not.toBeNull();
    expect(validateSession(bens)).not.toBeNull();
    db.run(`UPDATE users SET pin_hash = NULL WHERE id = ?`, [ADA]);
  });

  test("a session left unused past the limit is closed; one in use is not", async () => {
    const age = (token: string, days: number, column = "last_used_at") =>
      db.run(`UPDATE sessions SET ${column} = datetime('now', ?) WHERE id = ?`, [`-${days} days`, sessionKey(token)]);
    const drawer = createSession(ADA).token;
    const recent = createSession(ADA).token;
    const never = createSession(ADA).token; // signed in once, never used since
    const phone = createSession(ADA).token;
    age(drawer, SESSION_IDLE_DAYS + 1);
    age(recent, SESSION_IDLE_DAYS - 1);
    age(recent, 2 * SESSION_IDLE_DAYS, "created_at"); // in use well past its first day
    db.run(`UPDATE sessions SET last_used_at = NULL WHERE id = ?`, [sessionKey(never)]);
    age(never, SESSION_IDLE_DAYS + 1, "created_at");
    expect(SESSION_IDLE_DAYS).toBe(90);

    // Refused at the door, and the row is gone.
    expect((await call(drawer, "GET", "/api/me/sessions")).status).toBe(401);
    expect(db.query(`SELECT 1 FROM sessions WHERE id = ?`).get(sessionKey(drawer))).toBeNull();
    expect(validateSession(never)).toBeNull();
    // The one in use stays, and using it moves its date.
    expect(validateSession(recent)).not.toBeNull();
    // What the member is shown has none of the closed ones.
    expect(await list(phone)).toHaveLength(2);

    // The sweep closes the idle ones of everybody, and nothing else.
    const bens = createSession(BEN).token;
    const bensOld = createSession(BEN).token;
    age(bensOld, SESSION_IDLE_DAYS + 30);
    expect(closeIdleSessions()).toBe(1);
    expect(validateSession(bens)).not.toBeNull();
    expect(validateSession(bensOld)).toBeNull();
  });

  test("a sign-in that named no device and served a day only goes after the shorter limit", () => {
    const at = (token: string, created: number, used: number) =>
      db.run(`UPDATE sessions SET created_at = datetime('now', ?), last_used_at = datetime('now', ?) WHERE id = ?`,
        [`-${created} days`, `-${used} days`, sessionKey(token)]);
    expect(SESSION_BRIEF_IDLE_DAYS).toBe(30);
    const script = createSession(ADA).token;   // tried once, never again
    const fresh = createSession(ADA).token;    // tried once, not long ago
    const phone = createSession(ADA).token;    // a device that said what it is
    const kept = createSession(ADA).token;     // unnamed, but used past its first day
    const before = createSession(ADA).token;   // from before sign-ins could be named
    at(script, 40, 40);
    at(fresh, 20, 20);
    at(phone, 40, 40); nameSessionInstall(phone, "install-phone");
    at(kept, 60, 40);
    at(before, 40, 40); db.run(`UPDATE sessions SET install_id = '' WHERE id = ?`, [sessionKey(before)]);
    expect(closeIdleSessions()).toBe(1);
    expect(validateSession(script)).toBeNull();
    for (const token of [fresh, phone, kept, before]) expect(validateSession(token)).not.toBeNull();
  });

  test("a PIN set or cleared at the console signs the member's devices out; another edit does not", async () => {
    const BOSS = "own-sessions-boss";
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, 'ownsessboss', 'Boss', 'admin')`, [BOSS]);
    const boss = createSession(BOSS).token;
    const edit = (id: string, fields: Record<string, string>) => {
      const body = new FormData();
      for (const [k, v] of Object.entries({ display_name: "Ada", ...fields })) body.set(k, v);
      return app.request(`/admin/users/${id}/edit`, { method: "POST", headers: { Host: "localhost:3001", Cookie: `maurice_admin=${boss}` }, body });
    };
    try {
      const phone = createSession(ADA).token;
      const tablet = createSession(ADA).token;
      const bens = createSession(BEN).token;
      // A name changed, a PIN refused for being too easy: nobody is signed out.
      expect((await edit(ADA, {})).status).toBeLessThan(400);
      expect((await edit(ADA, { pin: "1234" })).status).toBeLessThan(400);
      expect(validateSession(phone)).not.toBeNull();
      // Cleared: every device of Ada's is out, nobody else's.
      expect((await edit(ADA, { pin: "clear" })).status).toBeLessThan(400);
      expect(validateSession(phone)).toBeNull();
      expect(validateSession(tablet)).toBeNull();
      expect(validateSession(bens)).not.toBeNull();
      // Set: the same.
      const again = createSession(ADA).token;
      expect((await edit(ADA, { pin: "739184" })).status).toBeLessThan(400);
      expect(validateSession(again)).toBeNull();
      // The administrator changing their own keeps the session doing it.
      const bossPhone = createSession(BOSS).token;
      expect((await edit(BOSS, { display_name: "Boss", pin: "615283" })).status).toBeLessThan(400);
      expect(validateSession(bossPhone)).toBeNull();
      expect(validateSession(boss)).not.toBeNull();
    } finally {
      db.run(`UPDATE users SET pin_hash = NULL WHERE id = ?`, [ADA]);
      db.run(`DELETE FROM sessions WHERE user_id = ?`, [BOSS]);
      db.run(`DELETE FROM users WHERE id = ?`, [BOSS]);
    }
  });

  test("another member neither sees nor closes them", async () => {
    const adas = createSession(ADA).token;
    const bens = createSession(BEN).token;
    const [target] = await list(adas);
    expect((await list(bens)).map((s) => s.id)).not.toContain(target.id);
    expect((await call(bens, "DELETE", `/api/me/sessions/${target.id}`)).status).toBe(404);
    for (const bad of ["%25", "s256:", "x".repeat(24), target.id.slice(0, 8)]) {
      expect((await call(bens, "DELETE", `/api/me/sessions/${bad}`)).status).toBe(404);
    }
    expect(validateSession(adas)).not.toBeNull();
  });

  test("an API token neither lists nor closes sessions", async () => {
    const adas = createSession(ADA).token;
    const key = (await createApiToken(ADA, "own-sessions", "mcp", true)).rawToken;
    const [target] = await list(adas);
    expect((await call(key, "GET", "/api/me/sessions")).status).toBe(403);
    expect((await call(key, "DELETE", `/api/me/sessions/${target.id}`)).status).toBe(403);
    expect((await call(key, "POST", "/api/me/sessions/close-others")).status).toBe(403);
    expect(validateSession(adas)).not.toBeNull();
  });
});
