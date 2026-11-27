/**
 * The `email` tool's way to a member's accounts, passwords included.
 *
 * Two locks, both required (middleware/gatewayOnly.ts): loopback only, and
 * the gateway's own key in `X-Maurice-Tool-Token` — unlike an ancillary turn,
 * this route hands out mail passwords, and "any process on the machine" is a
 * wider circle than "the gateway".
 *
 * The member is named in the path by the gateway, which took it from the
 * request it is serving; the tool asks for exactly that member and no one else.
 */
import { Hono } from "hono";
import { gatewayOnly } from "../middleware/gatewayOnly";
import { accountsForTool } from "../services/mailAccounts";

const local = new Hono();

local.use("/*", gatewayOnly);

local.get("/:memberId", (c) => c.json({ accounts: accountsForTool(c.req.param("memberId")) }));

export default local;
