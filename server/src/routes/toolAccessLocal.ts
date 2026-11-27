/**
 * What a member's connected client may hold — asked by the tool gateway.
 *
 * A client that connects from outside (Claude's connector, a `maur_` token in
 * another MCP client) does not pass through a conversation, so nothing here
 * picked its tools. The gateway asks, for the member the token belongs to,
 * which of the names it is about to list or call that member may hold; the
 * rule is the server's (services/toolFamilies.ts), kept in one place.
 *
 * The gateway's alone (middleware/gatewayOnly.ts). The member is named in the
 * path by the gateway, which took it from the token it validated.
 */
import { Hono } from "hono";
import { gatewayOnly } from "../middleware/gatewayOnly";
import { connectedClientMayHold } from "../services/toolFamilies";

const local = new Hono();

local.use("/*", gatewayOnly);

local.post("/:memberId", async (c) => {
  const body = await c.req.json().catch(() => null);
  const names: unknown = body?.names;
  if (!Array.isArray(names) || names.length > 2000) return c.json({ error: "names: a list of tool names" }, 400);
  const memberId = c.req.param("memberId");
  const held = names.filter((n): n is string => typeof n === "string" && connectedClientMayHold(memberId, n));
  return c.json({ held });
});

export default local;
