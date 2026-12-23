// What the garden engine is never asked.
//
// The engine is an Astro server, and the framework adds endpoints of its own
// to every server build: an image optimiser (/_image), server islands
// (/_server-islands/…), actions (/_actions/…). No page of ours uses them, and
// they are where the framework's published defects gather — an optimiser that
// decodes whatever image it is pointed at, bodies read without a limit. What
// is not used is not forwarded: the proxy answers 404 itself.
//
// The Host header is the other thing the engine trusts as it comes. It is
// forwarded only when it reads as a host name, with or without a port.

import { posix } from "node:path";

/** The path as the engine would route it: decoded once, slashes collapsed. */
function routed(pathname: string): string {
  let p = pathname;
  try {
    p = decodeURIComponent(pathname);
  } catch {}
  return p.replace(/[\\/]+/g, "/").toLowerCase();
}

/** True for an endpoint the framework added and no page of ours uses.
 *  `pathname` is the path the engine would receive (the /g/<member> prefix
 *  already taken off). */
export function isEngineInternal(pathname: string): boolean {
  return /^\/_(image|server-islands|actions)(\/|$)/.test(routed(pathname));
}

/** True for a garden's picture. The server answers those itself, off disk, at
 *  /images/<member>/…, where the rule about who sees them is; the engine is
 *  asked for none, whichever garden the request names. Read as a file server
 *  would find it: decoded until nothing changes, `.` and `..` resolved.
 *  `pathname` as the engine would receive it. */
export function isGardenPicture(pathname: string): boolean {
  let p = pathname;
  for (let i = 0; i < 5; i++) {
    const next = routed(p);
    if (next === p) break;
    p = next;
  }
  return /^\/images(\/|$)/.test(posix.normalize(`/${p}`));
}

/** A Host header the engine may be handed: a name or an address, an optional
 *  port, nothing else. */
export function isPlainHost(host: string | undefined | null): boolean {
  if (!host) return true; // none sent: the engine falls back on its own
  if (host.length > 255) return false;
  const m = host.match(/^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9._-]*[a-z0-9])?)(?::(\d{1,5}))?$/i);
  return !!m && (m[3] === undefined || Number(m[3]) <= 65535);
}

// ── What is asked of the engine without naming a page ────────────────────────
//
// Two decisions used to rest on what the browser said of its own request
// (`Sec-Fetch-Dest`, `Accept`): whether a member may fetch something from
// another member's garden, and whether a request with no garden in its path
// is "an asset". A client says what it likes. Both are now decided on the path
// alone, against closed lists.

/** The engine's own files, the same for every garden: its bundles, and the
 *  modules of a development engine. `pathname` as the engine would receive
 *  it. */
export function isEngineAsset(pathname: string): boolean {
  const p = routed(pathname);
  return /^\/(_astro|@vite|@id|@fs|src|node_modules)(\/|$)/.test(p) || /^\/favicon[a-z0-9.-]*\.(ico|png|svg)$/.test(p);
}

/** What the page of a shared note may pull from its owner's garden: the
 *  engine's files, and the owner's face. Never another page, a listing, the
 *  search index or any other data of that garden. Its pictures are asked at
 *  /images/<member>/…, the one route that decides who sees them
 *  (server/index.ts). `pathname` with the /g/<member> prefix taken off. */
export function isSharedReaderAsset(pathname: string): boolean {
  const p = routed(pathname);
  if (p.includes("/../") || p.endsWith("/..")) return false;
  return isEngineAsset(p) || /^\/avatars\/.+/.test(p);
}
