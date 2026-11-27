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
