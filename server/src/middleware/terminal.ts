import { createMiddleware } from "hono/factory";
import { memberOfTerminal } from "../services/terminals";
import { getUser } from "../services/users";

/** A terminal's token (scope `projects`), and no other credential. */
export const requireTerminal = createMiddleware(async (c, next) => {
  const auth = c.req.header("Authorization") ?? "", who = auth.startsWith("Bearer ") ? await memberOfTerminal(auth.slice(7)) : null;
  const user = who && getUser(who.member);
  if (!who || !user) return c.json({ error: "sign in again" }, 401);
  c.set("userId", who.member); c.set("userRole", user.role as "admin" | "standard" | "guest"); c.set("deviceId", null); c.set("apiTokenScope", "projects");
  c.header("Cache-Control", "no-store");
  await next();
});
