import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { sessionCookie } from "../middleware/transport";
import { validateApiTokenRaw } from "../middleware/auth";
import { createBrowserSession, revokeSession, sessionKey, validateSession } from "../services/auth";
import db from "../db";
import { getUser } from "../services/users";
import { userLocale } from "../services/i18n";
import { scanNotes } from "../services/composer/notes";

const webLogin = new Hono();

// ── One-time codes ──────────────────────────────────────────────────────────
//
// An app opens the garden in the system browser. Putting its maur_* token in
// that address left a lasting credential in the browser's history and in any
// log of the request (INV-AUTH-12). Instead the app asks, with the token in its
// Authorization header, for a code that opens one browser session: it works
// once, within a minute, and is worth nothing after. Kept in memory: a restart
// only costs a member a second tap.

const CODE_TTL_MS = 60_000;
const codes = new Map<string, { userId: string; tokenId: string; expires: number }>();

async function codeKey(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return Buffer.from(digest).toString("hex");
}

function newCode(): string {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString("base64url");
}

/** Test seam: forget every code. */
export function _clearWebCodes(): void {
  codes.clear();
}

/**
 * POST /login/code — Authorization: Bearer maur_xxx
 *
 * Returns `{ code, expires_in }`. The app then opens `/login?code=…` (with
 * `to` and `theme` as before) in the system browser.
 */
webLogin.post("/code", async (c) => {
  const auth = c.req.header("Authorization") ?? "";
  const raw = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!raw.startsWith("maur_")) return c.json({ error: "A member's API token is required" }, 401);
  const result = await validateApiTokenRaw(raw);
  if (!result) return c.json({ error: "Invalid API token" }, 401);
  const now = Date.now();
  for (const [k, v] of codes) if (v.expires <= now) codes.delete(k);
  const code = newCode();
  codes.set(await codeKey(code), { userId: result.userId, tokenId: result.id, expires: now + CODE_TTL_MS });
  c.header("Cache-Control", "no-store");
  return c.json({ code, expires_in: CODE_TTL_MS / 1000 });
});

/** The token a code stands for, once: the code is spent whether it is still good or not. */
async function spendCode(code: string): Promise<{ id: string; userId: string } | null> {
  const key = await codeKey(code);
  const entry = codes.get(key);
  if (!entry) return null;
  codes.delete(key);
  if (entry.expires <= Date.now()) return null;
  // The token may have been revoked within the minute.
  const live = db
    .query(`SELECT 1 FROM api_tokens WHERE id = ? AND user_id = ? AND scope NOT IN ('health', 'git')`)
    .get(entry.tokenId, entry.userId);
  return live ? { id: entry.tokenId, userId: entry.userId } : null;
}

/**
 * GET /login?code=xxx  (and, for apps not yet updated, GET /login?token=maur_xxx)
 *
 * Opens a browser session (services/auth.createBrowserSession) for the token
 * the code stands for: the maurice_session cookie holds that session, never
 * the token. The session reaches what the token reaches, ends with it, and is
 * closed from the member's list of sessions like any other.
 */
webLogin.get("/", async (c) => {
  const code = c.req.query("code") ?? "";
  const token = c.req.query("token") ?? "";

  let result: { id: string; userId: string } | null;
  if (code) {
    result = await spendCode(code);
    if (!result) {
      return c.html(errorPage("This link has expired. Please open it again from the Maurice app."), 401);
    }
  } else {
    if (!token.startsWith("maur_")) {
      return c.html(errorPage("Invalid link. Please generate a new one from the Maurice app."), 400);
    }
    result = await validateApiTokenRaw(token);
    if (!result) {
      return c.html(errorPage("This link is invalid or has expired. Please generate a new one from the Maurice app."), 401);
    }
  }
  // Nothing of this address is worth keeping: not in a cache, not as a referrer.
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");

  // The browser keeps the session it already has from this same token; any
  // other session it holds (another member, another token) ends here.
  const held = getCookie(c, "maurice_session");
  if (held && !held.startsWith("maur_")) {
    const prev = validateSession(held);
    const same = prev && prev.userId === result.userId && sessionTokenId(held) === result.id;
    if (!same) {
      if (prev && prev.scope) revokeSession(held);
      setCookie(c, "maurice_session", createBrowserSession(result.userId, result.id), sessionCookie(c, "/"));
    }
  } else {
    setCookie(c, "maurice_session", createBrowserSession(result.userId, result.id), sessionCookie(c, "/"));
  }

  // Land the member in their own garden (carrying the app's chosen web theme),
  // or wherever `to` points — a server-local path only (no open redirect), so
  // the app's ↗ buttons can deep-link a shared garden or a single note.
  const user = getUser(result.userId);
  if (!user) return c.redirect("/");
  const theme = (c.req.query("theme") ?? "").trim();
  const q = theme ? `?theme=${encodeURIComponent(theme)}` : "";
  const to = c.req.query("to") ?? "";
  if (to.startsWith("/") && !to.startsWith("//") && !to.includes("\\")) {
    return c.redirect(`${to}${to.includes("?") ? "" : q}`);
  }
  // In the language the member reads in: the garden is one site per locale,
  // English at its root, and a member whose notes are all French landed on an
  // empty garden, their notes one language link away (6 October 2026).
  //
  // Where the notes are comes first, though: a member whose phone speaks
  // English and whose notes are all French was English to this line, and
  // opened an empty garden with eleven recipes behind it (12 December 2026).
  const home = gardenHomeLocale(user.id) === "fr" ? "fr/" : "";
  return c.redirect(`/g/${user.username}/${home}${q}`);
});

/**
 * The language a member's garden opens in: the one they read in, unless they
 * have no note in it and some in the other — a garden is one site per
 * language, and the one to open is the one that has something to show.
 */
export function gardenHomeLocale(userId: string): "en" | "fr" {
  const reads = userLocale(userId) === "fr" ? "fr" : "en";
  const other = reads === "fr" ? "en" : "fr";
  let here = 0, there = 0;
  for (const note of scanNotes(userId).values()) {
    if (note.locale === reads) here++;
    else if (note.locale === other) there++;
  }
  return here === 0 && there > 0 ? other : reads;
}

/** The API token a browser session was opened with, if it is one. */
function sessionTokenId(token: string): string | null {
  const row = db.query(`SELECT api_token_id FROM sessions WHERE id = ?`).get(sessionKey(token)) as { api_token_id: string | null } | null;
  return row?.api_token_id ?? null;
}

function errorPage(message: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Maurice — Login</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 400px; margin: 80px auto; padding: 0 20px; background: #f5f5f5; color: #333; }
    .card { background: #fff; border-radius: 8px; padding: 24px; box-shadow: 0 1px 3px rgba(0,0,0,.12); }
    p { margin: 0; font-size: 0.95em; color: #c00; }
  </style>
</head>
<body>
  <div class="card">
    <p>${message}</p>
  </div>
</body>
</html>`;
}

export default webLogin;
