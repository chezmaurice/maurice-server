/**
 * "This request is the tool gateway's."
 *
 * Two locks, both required. **Loopback only** (middleware/loopback.ts): the
 * gateway runs on this machine or in this container, and a request that came
 * over the tunnel or the LAN is refused whatever Host it claims. **And the
 * gateway's own key** (`MAURICE_MCP_TOKEN`, which the server and the gateway
 * already share) in `X-Maurice-Tool-Token`: "any process on the machine" is a
 * wider circle than "the gateway". Not in `Authorization`, which proxyAuth
 * would read as a session token and refuse.
 */
import { timingSafeEqual } from "node:crypto";
import { isLoopbackRequest } from "./loopback";

function tokenMatches(given: string | undefined): boolean {
  const expected = process.env.MAURICE_MCP_TOKEN || "";
  if (!expected || !given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function gatewayOnly(c: any, next: () => Promise<void>) {
  if (!isLoopbackRequest(c)) return c.json({ error: "local-only" }, 403);
  if (!tokenMatches(c.req.header("X-Maurice-Tool-Token"))) return c.json({ error: "the gateway's key is required" }, 403);
  await next();
}
