// A link's card (services/linkCards.ts), under /api/v1/links:
//   POST /preview        { url, html? } → the card, read once by the household; with
//                        html (Safari's page), drawn from it and kept as the caller's own
//   GET  /carnet?url=    → { in_carnet: { ref, web_path } | null }
//   POST /carnet         { url, conversation_id? } → 201 { in_carnet }, 409 when it is there
//                        already; saved from a page the caller shared, or one sent in that
//                        conversation when they are in it, else from the server's reading

import { Hono } from "hono";
import { linkCard, linkInCarnet, addLinkToCarnet, LinkError } from "../services/linkCards";

const links = new Hono<{ Variables: { userId: string } }>();

function refused(c: any, e: unknown) {
  if (e instanceof LinkError) return c.json({ error: e.message }, e.status);
  console.error("[links]", e);
  return c.json({ error: "Failed" }, 500);
}

links.post("/preview", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { url?: unknown; html?: unknown };
  try {
    return c.json(await linkCard(String(body.url ?? ""), typeof body.html === "string" ? body.html : null, c.get("userId")));
  } catch (e) {
    return refused(c, e);
  }
});

links.get("/carnet", (c) => {
  try {
    return c.json({ in_carnet: linkInCarnet(c.get("userId"), c.req.query("url") ?? "") });
  } catch (e) {
    return refused(c, e);
  }
});

links.post("/carnet", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { url?: unknown; conversation_id?: unknown };
  const cid = typeof body.conversation_id === "string" ? body.conversation_id : null;
  try {
    return c.json({ in_carnet: await addLinkToCarnet(c.get("userId"), String(body.url ?? ""), cid) }, 201);
  } catch (e) {
    if (e instanceof LinkError && e.status === 409) {
      return c.json({ error: "already", in_carnet: linkInCarnet(c.get("userId"), String(body.url ?? "")) }, 409);
    }
    return refused(c, e);
  }
});

export default links;
