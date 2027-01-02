/**
 * The address a request really came from — the key of the brake on guesses.
 *
 * It is the socket's peer, not a header: a header is whatever the client
 * wrote. The one exception is a request handed over by a proxy on this
 * machine or in the container network (the tunnel at home, the edge in front
 * of a hosted household): the peer is then the proxy, and the client is the
 * LAST entry of X-Forwarded-For — the one the proxy appended itself. Entries
 * before it, and every other "real IP" header, are the client's to forge.
 *
 * A test harness that drives a route without a server has no socket; there
 * the header is all there is, and it is taken as given.
 */

import { isIP } from "node:net";

type PeerLookup = { requestIP?: (req: Request) => { address: string } | null };

function v4(address: string): string {
  return address.startsWith("::ffff:") ? address.slice(7) : address;
}

/** Loopback, or the private ranges a container network hands out. */
function isLocalProxy(address: string): boolean {
  if (address === "::1") return true;
  const a = v4(address);
  if (a.startsWith("127.") || a.startsWith("10.")) return true;
  const m = /^172\.(\d{1,3})\./.exec(a);
  return !!m && Number(m[1]) >= 16 && Number(m[1]) <= 31;
}

function lastForwarded(forwardedFor: string | undefined): string | null {
  const parts = (forwardedFor ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1]! : null;
}

/** `peer` is the socket's address; `undefined` when there is no server to ask. */
export function resolveClientAddress(peer: string | null | undefined, forwardedFor: string | undefined): string {
  if (peer === undefined) return (forwardedFor ?? "").split(",")[0]?.trim() || "unknown";
  if (!peer) return "unknown";
  if (isLocalProxy(peer)) return lastForwarded(forwardedFor) ?? v4(peer);
  return v4(peer);
}

/** An address one can name to a member, or null: not a proxy's, nor none. */
const nameable = (a: string): string | null => (isIP(a) && !isLocalProxy(a) ? a : null);

/** The network an address is in, as far as one address tells: an IPv4 is a
 *  whole home's, an IPv6 is one device's, its first half the home's. */
function network(a: string): string {
  if (isIP(a) === 4) return a;
  const [head, tail] = a.toLowerCase().split("%")[0]!.split("::") as [string, string | undefined];
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const all = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return all.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(":");
}

/** Where `asked` came from, said to whoever calls from `here`: its address,
 *  and whether both are on one internet connection (null: cannot tell, one
 *  being IPv4 and the other IPv6, or an address unknown). */
export function origin(asked: string, here: string): { address: string | null; same_network: boolean | null } {
  const a = nameable(asked), b = nameable(here);
  return { address: a, same_network: a && b && isIP(a) === isIP(b) ? network(a) === network(b) : null };
}

export function clientAddress(c: { env?: unknown; req: { raw: Request; header(name: string): string | undefined } }): string {
  const env = c.env as PeerLookup | undefined;
  let peer: string | null | undefined;
  if (env && typeof env.requestIP === "function") {
    try {
      peer = env.requestIP(c.req.raw)?.address ?? null;
    } catch {
      peer = null;
    }
  }
  return resolveClientAddress(peer, c.req.header("x-forwarded-for"));
}
