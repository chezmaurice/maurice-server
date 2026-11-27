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
// back. The other pages of this origin (the admin, the dashboards, the
// readers, Calibre-Web, a member's published pages) are not covered here.
import { randomBytes } from "node:crypto";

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
