/**
 * How large a request body may be, by path.
 *
 * Bun accepts bodies up to `maxRequestBodySize` (4 GB, for the chat exports
 * and household archives that need it). Without a cap of its own a route that
 * reads its body — a sign-in, a token exchange, a JSON route — would hold
 * whatever it is sent in memory before deciding anything. So every request
 * passes here first: a route that takes no upload gets a body of ordinary
 * size, the routes that answer before anyone has signed in get a small one,
 * and only the routes that receive an archive, a book or a repository get more.
 *
 * Checked on `Content-Length` when there is one, and counted as the body is
 * read when there is not (hono's bodyLimit): a body sent in chunks stops at
 * the cap like any other. Answers 413.
 */
import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Before sign-in: credentials, codes, OAuth exchanges. */
export const PUBLIC_CAP = 1 * MB;
/** Any signed-in route that takes no upload: messages with their photos, notes, articles. */
export const DEFAULT_CAP = 64 * MB;

/** Path prefixes whose bodies are small whoever sends them. */
const PUBLIC_PREFIXES = [
  "/api/auth/", "/login", "/authorize", "/token", "/register", "/.well-known/",
  "/export/", "/healthz", "/api/health",
];

/** Path prefixes that receive files, longest first. */
const LARGE: Array<[prefix: string, cap: number]> = [
  ["/api/workshop/model", 16 * MB], // a terminal's turn: text, held in memory
  ["/api/import", 4 * GB],         // a ChatGPT or Claude export, with its media
  ["/api/me/import", 4 * GB],      // a member's own archive
  ["/admin", 4 * GB],              // the console: a household archive (loopback only)
  ["/git/", 1 * GB],               // a member pushing their garden
  ["/api/files", 1 * GB],
  ["/api/v1/calibre", 512 * MB],   // a book
  ["/calibre/", 512 * MB],
];

function under(path: string, prefix: string): boolean {
  if (prefix.endsWith("/")) return path.startsWith(prefix) || path === prefix.slice(0, -1);
  return path === prefix || path.startsWith(prefix + "/");
}

/** The largest body a request to `path` may carry. */
export function bodyCapFor(path: string): number {
  for (const [prefix, cap] of LARGE) if (under(path, prefix)) return cap;
  for (const prefix of PUBLIC_PREFIXES) if (under(path, prefix)) return PUBLIC_CAP;
  return DEFAULT_CAP;
}

const limiters = new Map<number, MiddlewareHandler>();
function limiter(cap: number): MiddlewareHandler {
  let l = limiters.get(cap);
  if (!l) {
    l = bodyLimit({ maxSize: cap, onError: (c) => c.json({ error: "too_large" }, 413) });
    limiters.set(cap, l);
  }
  return l;
}

export const bodyCap: MiddlewareHandler = async (c, next) => {
  const m = c.req.method;
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return next();
  return limiter(bodyCapFor(c.req.path))(c, next);
};
