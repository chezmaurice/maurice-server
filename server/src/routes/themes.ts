import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { setLetters, wantsLetters } from "../services/themeTelling";
import { evolutionItems, evolutionView, evolve, renameTheme } from "../services/themeEvolution";

// How the caller's themes moved over their history (services/
// themeEvolution.ts). The themes they adopted, and the proposals, stay under
// /api/domains; nothing here changes one.

const themes = new Hono<{ Variables: { userId: string } }>();
themes.use("/*", requireAuth);

// GET /api/themes/evolution — `state`: `ready` with the quarters, the themes
// and the map; `too_little` or `pending` or `running` with what history there
// is; `unavailable` for a child or a guest. `letters`: whether Maurice writes
// to the member when their themes moved.
themes.get("/evolution", (c) => c.json({ ...evolutionView(c.get("userId")), letters: wantsLetters(c.get("userId")) }));

// PUT /api/themes/evolution/letters — `{ on }`.
themes.put("/evolution/letters", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (typeof body?.on !== "boolean") return c.json({ error: "on: true or false" }, 400);
  return c.json({ letters: setLetters(c.get("userId"), body.on) });
});

// POST /api/themes/evolution — the first run, without waiting for the night.
// Later ones follow their own rhythm, so it does nothing once there is one.
themes.post("/evolution", (c) => {
  const uid = c.get("userId");
  if (evolutionView(uid).state === "pending") void evolve(uid);
  return c.json({ state: evolutionView(uid).state }, 202);
});

// GET /api/themes/evolution/items?node=|topic=&year=&quarter= — the
// conversations, readings and mail a figure of the view rests on.
themes.get("/evolution/items", (c) => {
  const int = (k: string) => (/^\d{1,4}$/.test(c.req.query(k) ?? "") ? Number(c.req.query(k)) : undefined);
  const by = { node: c.req.query("node") || undefined, topic: int("topic"), year: int("year"), quarter: int("quarter") };
  if (!by.node && by.topic === undefined) return c.json({ error: "Expected `node` or `topic`" }, 400);
  return c.json(evolutionItems(c.get("userId"), by));
});

// PATCH /api/themes/:id — `{ name }`: the member's own name for it, which no
// later run changes.
themes.patch("/:id", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!renameTheme(c.get("userId"), c.req.param("id"), typeof body?.name === "string" ? body.name : "")) return c.json({ error: "Not found" }, 404);
  return c.json({ ok: true });
});

export default themes;
