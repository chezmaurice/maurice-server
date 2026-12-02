// INV-AUTH-12 — an app opens the garden in the system browser without putting
// its lasting token in the address: it asks, with the token in a header, for a
// code that opens one browser session, once, within a minute.

import { beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";

const db = (await import("../src/db")).default;
const { createApiToken } = await import("../src/middleware/auth");
const web = await import("../src/routes/web-login");
const webLogin = web.default;

let token = "";
let tokenId = "";

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('wc-lea', 'wc-lea', 'Léa', 'standard')`);
  const t = await createApiToken("wc-lea", "web-code test");
  token = t.rawToken;
  tokenId = (db.query(`SELECT id FROM api_tokens WHERE label = 'web-code test' AND user_id = 'wc-lea'`).get() as { id: string }).id;
});

beforeEach(() => {
  web._clearWebCodes();
  setSystemTime();
});

async function askCode(auth = `Bearer ${token}`): Promise<Response> {
  return webLogin.request("/code", { method: "POST", headers: auth ? { Authorization: auth } : {} });
}

const sessionsOfToken = () =>
  (db.query(`SELECT COUNT(*) AS n FROM sessions WHERE api_token_id = ?`).get(tokenId) as { n: number }).n;

test("a code asked with the token opens a browser session, and the address carries no token", async () => {
  const res = await askCode();
  expect(res.status).toBe(200);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const { code, expires_in } = (await res.json()) as { code: string; expires_in: number };
  expect(expires_in).toBe(60);
  expect(code).not.toContain("maur_");
  expect(code).not.toContain(token.slice(5, 20));

  const before = sessionsOfToken();
  const land = await webLogin.request(`/?code=${code}&to=%2Fg%2Fwc-lea%2Fnotes%2Fhello`);
  expect(land.status).toBe(302);
  expect(land.headers.get("location")).toBe("/g/wc-lea/notes/hello");
  expect(land.headers.get("set-cookie")).toContain("maurice_session=");
  expect(land.headers.get("set-cookie")).not.toContain(token);
  expect(land.headers.get("referrer-policy")).toBe("no-referrer");
  expect(sessionsOfToken()).toBe(before + 1);
});

test("a code works once", async () => {
  const { code } = (await (await askCode()).json()) as { code: string };
  expect((await webLogin.request(`/?code=${code}`)).status).toBe(302);
  const again = await webLogin.request(`/?code=${code}`);
  expect(again.status).toBe(401);
  expect(again.headers.get("set-cookie")).toBeNull();
});

test("a code is worth nothing after a minute", async () => {
  const { code } = (await (await askCode()).json()) as { code: string };
  setSystemTime(new Date(Date.now() + 61_000));
  expect((await webLogin.request(`/?code=${code}`)).status).toBe(401);
});

test("a code dies with its token", async () => {
  const t = await createApiToken("wc-lea", "web-code revoked");
  const { code } = (await (await askCode(`Bearer ${t.rawToken}`)).json()) as { code: string };
  db.run(`DELETE FROM api_tokens WHERE label = 'web-code revoked' AND user_id = 'wc-lea'`);
  expect((await webLogin.request(`/?code=${code}`)).status).toBe(401);
});

test("no code without a member's token in the header; a made-up code opens nothing", async () => {
  expect((await askCode("")).status).toBe(401);
  expect((await askCode("Bearer maur_nope")).status).toBe(401);
  expect((await webLogin.request(`/code?token=${token}`, { method: "POST" })).status).toBe(401);
  const res = await webLogin.request(`/?code=invented-code`);
  expect(res.status).toBe(401);
  expect(res.headers.get("set-cookie")).toBeNull();
});
