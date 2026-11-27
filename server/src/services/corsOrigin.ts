// Which browser origins may call the API with the member's cookie.
//
// The origin is parsed and its host compared whole: a name that merely ends
// like an allowed one ("notchezmaurice.eu"), starts like one
// ("http://localhost.example.com") or contains one ("x.ts.net.example.com") is
// not that name. A household's own pages are same-origin and need nothing
// here; another household on the same domain is another origin, and gets
// nothing either. No third-party site is on the list: the Claude.ai connector
// talks to the tool gateway server to server, which CORS does not govern.

const PRIVATE_V4 = /^192\.168\.\d{1,3}\.\d{1,3}$/;

function parse(origin: string): URL | null {
  try {
    const u = new URL(origin);
    // An origin is scheme + host (+ port), nothing after it.
    return u.origin === origin ? u : null;
  } catch {
    return null;
  }
}

/** The value for Access-Control-Allow-Origin: the origin itself when it is
 *  allowed, "*" when the request names none (not a browser), "" otherwise.
 *  `host` is the Host header of the request being answered. */
export function corsOrigin(origin: string | undefined, host?: string): string {
  if (!origin) return "*";
  const u = parse(origin);
  if (!u) return "";
  const name = u.hostname;
  if (u.protocol === "https:") {
    if (name === "chezmaurice.eu" || name === "www.chezmaurice.eu") return origin;
    if (name.endsWith(".ts.net")) return origin;
    // The household itself, reached under its own name on another port.
    if (host && name === host.split(":")[0]) return origin;
  }
  if (u.protocol === "http:") {
    if (name === "localhost" || name === "127.0.0.1" || PRIVATE_V4.test(name) || name.endsWith(".ts.net")) return origin;
  }
  return "";
}

/**
 * May this WebSocket upgrade ride the browser's cookie?
 *
 * A browser sends the household's cookie with a socket opened by any page it
 * shows, and CORS does not govern sockets: the page of another site — another
 * household on the same domain, which `SameSite` counts as the same site —
 * would otherwise listen as the reader. So a socket that has only the cookie
 * to show must be opened by a page of this household: its `Origin` names the
 * host the request was sent to. No `Origin` at all is not a browser page (the
 * apps, a script) and has no cookie of someone else's to borrow.
 */
export function socketOriginIsOurs(origin: string | null | undefined, host: string | null | undefined): boolean {
  if (!origin) return true;
  const u = parse(origin);
  if (!u || !host) return false;
  if (u.protocol !== "https:" && u.protocol !== "http:") return false;
  return u.host.toLowerCase() === host.toLowerCase() || u.hostname.toLowerCase() === host.split(":")[0]!.toLowerCase();
}
