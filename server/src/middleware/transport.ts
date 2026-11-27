// What every response says to the browser that receives it, and how the
// session cookie travels.
//
// The household is one origin: the API, the gardens, the admin, the readers
// and what members publish all answer under one name, with the reader's
// session. Four statements go on every response, whoever produced it — a
// route here, the garden engine or Calibre-Web behind the proxy:
//
// - `X-Content-Type-Options: nosniff` — a file is what its type says, never a
//   script the browser guessed in it;
// - `Referrer-Policy: same-origin` — a link followed out of a garden does not
//   tell the other site where it was followed from;
// - `X-Frame-Options: SAMEORIGIN` — no other site shows a page of the
//   household inside its own;
// - `Strict-Transport-Security`, when the request came over HTTPS — the
//   browser does not come back in clear to a name it has reached encrypted.
//
// A route that stated one of these itself (a stricter referrer policy on a
// one-time link, say) keeps what it said.
import type { Context, MiddlewareHandler } from "hono";

type Req = { req: { url: string; header(name: string): string | undefined } };

/**
 * Did the browser reach the household over HTTPS? The door in front of the
 * server says so (Caddy and the Cloudflare tunnel both set
 * `X-Forwarded-Proto`; Cloudflare adds `CF-Visitor`); a request straight to
 * the port, on the home network, is in clear.
 */
export function viaHttps(c: Req): boolean {
  const forwarded = (c.req.header("x-forwarded-proto") ?? "").split(",")[0]!.trim().toLowerCase();
  if (forwarded) return forwarded === "https";
  if (/"scheme"\s*:\s*"https"/i.test(c.req.header("cf-visitor") ?? "")) return true;
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

/** Six months: long enough to cover a browser that comes back rarely. */
export const HSTS = "max-age=15552000";

export const transportHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  const said = c.res.headers;
  const missing: Array<[string, string]> = [];
  if (!said.has("x-content-type-options")) missing.push(["X-Content-Type-Options", "nosniff"]);
  if (!said.has("referrer-policy")) missing.push(["Referrer-Policy", "same-origin"]);
  if (!said.has("x-frame-options")) missing.push(["X-Frame-Options", "SAMEORIGIN"]);
  if (viaHttps(c) && !said.has("strict-transport-security")) missing.push(["Strict-Transport-Security", HSTS]);
  // `c.header` copies a response whose headers cannot be written (one that
  // came back from a fetch to the engine).
  for (const [name, value] of missing) c.header(name, value);
};

/**
 * The attributes of a session cookie: not readable by a script, not sent with
 * another site's request, and — when the household was reached over HTTPS —
 * never sent in clear. On the home network, over plain HTTP, `Secure` would
 * keep the browser from sending the cookie at all.
 */
export function sessionCookie(c: Context, path: string) {
  return { path, httpOnly: true, sameSite: "Lax" as const, secure: viaHttps(c), maxAge: 60 * 60 * 24 * 30 };
}
