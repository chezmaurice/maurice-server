// The content security policy of garden pages.
//
// A garden is served where /api answers, with the reader's session, and a
// garden page shows what members wrote and what Maurice copied from the web.
// The cleaning of that content (web/src/lib/sanitize.ts) is what keeps a
// script out of it; this policy is the net under the cleaning: the browser
// runs a script only if it is a file of this origin or carries the nonce drawn
// for this one response, which only the engine's templates write. A script
// that reaches the page any other way — markup that slipped through, an
// `onerror=` on an image, a `javascript:` link — is not run.
//
// The proxy draws the nonce, hands it to the engine in `X-Maurice-Csp-Nonce`
// with the request it forwards, and puts the policy on the page that comes
// back.
//
// The pages the server writes itself — the admin console, the join page, the
// private-page notice, a person's page, the book browser — get a policy of
// their own, stricter, from `ownPages` below: nothing loads unless it is named,
// and a script runs only with the nonce of the response. Two kinds of pages of
// this origin are still not covered: Calibre-Web, which is another program
// behind the proxy with inline scripts of its own, and a member's published
// pages, which are files built ahead of time and cannot carry a nonce.
import { randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import type { MiddlewareHandler } from "hono";

export const ENGINE_NONCE_HEADER = "x-maurice-csp-nonce";

export function newNonce(): string {
  return randomBytes(18).toString("base64");
}

/**
 * The policy for a garden page.
 *
 * - scripts: this origin's files and the response's nonce; no inline handler,
 *   no `javascript:` address, no eval;
 * - styles: inline styles stay (notes carry `style=`, the themes write
 *   `<style>`), plus the themes' web fonts;
 * - images and media from anywhere over https: a note shows the pictures of
 *   the pages it quotes;
 * - no plugin, no `<base>` pointing elsewhere, no form posting elsewhere, no
 *   framing by another site.
 */
export function pagePolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "media-src 'self' data: blob: https:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/**
 * The header the policy goes under. `MAURICE_CSP=report-only` makes the
 * browser report what it would refuse (in its console) without refusing it:
 * for a household whose own themes or pages have scripts that do not carry
 * the nonce yet. `MAURICE_CSP=off` sends nothing. Anything else enforces.
 */
export function policyHeaderName(mode = process.env.MAURICE_CSP): string | null {
  if (mode === "off") return null;
  return mode === "report-only" ? "Content-Security-Policy-Report-Only" : "Content-Security-Policy";
}

/** The engine's response, with the policy when it is a page. */
export function withPagePolicy(res: Response, nonce: string, mode = process.env.MAURICE_CSP): Response {
  const headers = new Headers(res.headers);
  const name = policyHeaderName(mode);
  if (name && (headers.get("content-type") || "").toLowerCase().startsWith("text/html")) {
    // Whatever the engine said on the subject does not stand: the policy is
    // the proxy's to state.
    headers.delete("content-security-policy");
    headers.delete("content-security-policy-report-only");
    headers.set(name, pagePolicy(nonce));
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

// ── The pages the server writes itself ───────────────────────────────────────

const nonceOfRequest = new AsyncLocalStorage<string>();

/**
 * The nonce of the response being written, for a template that carries a
 * script of its own. Outside a request (a test calling a template directly)
 * there is none, and the script it would have blessed does not run.
 */
export function pageNonce(): string {
  return nonceOfRequest.getStore() ?? "";
}

/**
 * The policy for a page the server writes itself.
 *
 * - nothing is allowed that is not named: `default-src 'none'`;
 * - a script runs only with the response's nonce — no inline handler, no
 *   `javascript:` address, no eval, no script file;
 * - styles: this origin's, inline ones (the templates write `<style>` and
 *   `style=`), and the web fonts the console uses;
 * - images from this origin; requests to this origin only;
 * - forms post here; no `<base>`; no framing by another site.
 */
export function serverPagePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "media-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/**
 * Every page a route writes with `c.html` leaves with `serverPagePolicy`,
 * whoever wrote the route and whenever: the policy does not depend on anyone
 * remembering it. A response that came from elsewhere (the garden engine,
 * Calibre-Web, a file) is not touched here, and a route that stated a policy
 * itself keeps it.
 */
export const ownPages: MiddlewareHandler = async (c, next) => {
  const nonce = newNonce();
  let own = false;
  const html = c.html.bind(c) as (...args: unknown[]) => unknown;
  (c as unknown as { html: (...args: unknown[]) => unknown }).html = (...args) => {
    own = true;
    return html(...args);
  };
  await nonceOfRequest.run(nonce, () => next());
  if (!own) return;
  const name = policyHeaderName();
  if (!name) return;
  const said = c.res.headers;
  if (said.has("content-security-policy") || said.has("content-security-policy-report-only")) return;
  c.header(name, serverPagePolicy(nonce));
};
