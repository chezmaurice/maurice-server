// What the request log may say: the route, the status, the time — not what
// was asked. The query string is dropped whole (it carries sign-in tokens,
// invitation codes, searches, page addresses), and the path segments that are
// themselves a secret are written as "…".

const SECRET_SEGMENT = [
  /^(\/export\/)[^/]+/,
  /^(\/api\/me\/device-code\/)[^/]+/,
  /^(\/api\/me\/guest-invites\/)[^/]+/,
  /^(\/api\/users\/invites\/)[^/]+/,
  /^(\/api\/users\/me\/device-token\/)[^/]+/,
];

/** A request path as it may be logged. */
export function loggablePath(path: string): string {
  const cut = path.search(/[?#]/);
  let p = cut === -1 ? path : path.slice(0, cut);
  for (const re of SECRET_SEGMENT) p = p.replace(re, "$1…");
  return p;
}

/** One line of Hono's logger ("<-- GET /path?query", "--> GET /path?query 200 3ms"),
 *  with its path made loggable. */
export function redactRequestLine(line: string): string {
  const m = /^(<--|-->) (\S+) (\S+)(.*)$/s.exec(line);
  return m ? `${m[1]} ${m[2]} ${loggablePath(m[3]!)}${m[4]}` : line;
}
