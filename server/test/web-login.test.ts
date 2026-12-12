// Where the app's garden button lands a member (6 October 2026). The garden
// is one site per locale, English at its root: a member whose notes are all
// French landed on an empty garden. `/login` now sends them to their own
// language's side; a deep link (`to`) is followed as before.

import { beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { createApiToken } = await import("../src/middleware/auth");
const webLogin = (await import("../src/routes/web-login")).default;

let token = "";

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('wl-lea', 'wl-lea', 'Léa', 'standard')`);
  token = (await createApiToken("wl-lea", "web-login test")).rawToken;
});

function setLocale(locale: string | null) {
  db.run(
    `INSERT INTO user_preferences (user_id, locale) VALUES ('wl-lea', ?) ON CONFLICT(user_id) DO UPDATE SET locale = excluded.locale`,
    [locale],
  );
}

async function land(query = ""): Promise<string | null> {
  const res = await webLogin.request(`/?token=${token}${query}`);
  expect(res.status).toBe(302);
  return res.headers.get("location");
}

test("a member who reads in French lands on the French side of their garden", async () => {
  setLocale("fr");
  expect(await land()).toBe("/g/wl-lea/fr/");
  expect(await land("&theme=manuscript")).toBe("/g/wl-lea/fr/?theme=manuscript");
  setLocale("fr-BE");
  expect(await land()).toBe("/g/wl-lea/fr/");
});

test("English, no choice, or a language the garden has no side for: the root", async () => {
  setLocale("en");
  expect(await land()).toBe("/g/wl-lea/");
  setLocale(null);
  expect(await land("&theme=manuscript")).toBe("/g/wl-lea/?theme=manuscript");
  setLocale("de");
  expect(await land()).toBe("/g/wl-lea/");
});

// 12 December 2026: a member whose phone speaks English had asked for eleven
// recipes, written in French as she had asked for them, and opened an empty
// garden. Where the notes are decides, when the language she reads in has none.
test("notes in one language only: the garden opens where they are", async () => {
  const fs = await import("fs");
  const path = await import("path");
  const { gardensRoot } = await import("../src/services/gardensRoot");
  const { invalidateNotes } = await import("../src/services/composer/notes");
  const notes = path.join(gardensRoot(), "wl-lea", "notes");
  const write = (locale: string, slug: string) => {
    fs.mkdirSync(path.join(notes, locale), { recursive: true });
    fs.writeFileSync(path.join(notes, locale, `${slug}.md`), `---\ntitle: ${slug}\ndate: 2026-12-09\nflags: []\nlocale: ${locale}\n---\n\nBody.\n`);
    invalidateNotes("wl-lea");
  };
  try {
    write("fr", "moussaka");
    setLocale("en");
    expect(await land()).toBe("/g/wl-lea/fr/");
    setLocale(null);
    expect(await land("&theme=manuscript")).toBe("/g/wl-lea/fr/?theme=manuscript");
    // A note in the language she reads in: that side has something to show.
    write("en", "hello");
    setLocale("en");
    expect(await land()).toBe("/g/wl-lea/");
    setLocale("fr");
    expect(await land()).toBe("/g/wl-lea/fr/");
    // And the other way round: French reader, English notes only.
    fs.rmSync(path.join(notes, "fr"), { recursive: true });
    invalidateNotes("wl-lea");
    expect(await land()).toBe("/g/wl-lea/");
  } finally {
    fs.rmSync(path.join(gardensRoot(), "wl-lea"), { recursive: true, force: true });
    invalidateNotes("wl-lea");
  }
});

test("a deep link is followed as it is, whatever the language", async () => {
  setLocale("fr");
  expect(await land("&to=%2Fg%2Fwl-lea%2Fnotes%2Fhello")).toBe("/g/wl-lea/notes/hello");
  // Never off the server.
  expect(await land("&to=%2F%2Fevil.example")).toBe("/g/wl-lea/fr/");
});

test("a link that is not a member's token is refused", async () => {
  expect((await webLogin.request(`/?token=nope`)).status).toBe(400);
  expect((await webLogin.request(`/?token=maur_nope`)).status).toBe(401);
});

test("a stale cookie does not stand in the way of a fresh link", async () => {
  // Through the global middleware, as in index.ts: the cookie used to be
  // checked first and answered a JSON 401 before the link was read.
  const { Hono } = await import("hono");
  const { proxyAuth } = await import("../src/middleware/auth");
  const app = new Hono();
  app.use("/*", proxyAuth);
  app.route("/login", webLogin);
  setLocale("en");
  for (const stale of ["maur_revoked", "0".repeat(64)]) {
    const res = await app.request(`/login?token=${token}`, { headers: { Cookie: `maurice_session=${stale}` } });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/g/wl-lea/");
    // A fresh browser session, not the token itself (web-session.test.ts).
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/maurice_session=[0-9a-f]{64};/);
    expect(cookie).not.toContain(token);
  }
});
