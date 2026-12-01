import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { sessionCookie } from "../middleware/transport";
import { validateApiTokenRaw } from "../middleware/auth";
import { createBrowserSession, revokeSession, sessionKey, validateSession } from "../services/auth";
import db from "../db";
import { getUser } from "../services/users";
import { userLocale } from "../services/i18n";

const webLogin = new Hono();

/**
 * GET /login?token=maur_xxx
 *
 * Validates a member's maur_* API token and opens a browser session with it
 * (services/auth.createBrowserSession): the maurice_session cookie holds that
 * session, never the token. The session reaches what the token reaches, ends
 * with it, and is closed from the member's list of sessions like any other.
 */
webLogin.get("/", async (c) => {
  const token = c.req.query("token") ?? "";

  if (!token.startsWith("maur_")) {
    return c.html(errorPage("Invalid link. Please generate a new one from the Maurice app."), 400);
  }

  const result = await validateApiTokenRaw(token);
  if (!result) {
    return c.html(errorPage("This link is invalid or has expired. Please generate a new one from the Maurice app."), 401);
  }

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
  const home = userLocale(user.id) === "fr" ? "fr/" : "";
  return c.redirect(`/g/${user.username}/${home}${q}`);
});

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
