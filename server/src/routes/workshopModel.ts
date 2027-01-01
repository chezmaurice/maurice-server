import { Hono } from "hono";
import { providerInfo } from "../services/aiConsent";
import { callModel, refusal, share, terminalModels } from "../services/terminalModel";

// The household's model, for Maurice CLI (docs/terminal.md). Mounted under
// /api/workshop, behind its guard: a terminal's token, and nothing else.

const model = new Hono();

/** Whether this member's terminal may use it, why not, and which models. */
model.get("/", (c) => {
  const me = c.get("userId"), no = refusal(me);
  return c.json({
    open: !no, why: no?.code ?? null, message: no?.message ?? null, left: no ? null : share(),
    models: no ? [] : terminalModels(me).map((m) => ({ id: m.id, name: m.name, provider: providerInfo(m.provider).name, context: m.ctx * 1000 })),
  });
});
model.post("/chat/completions", async (c) => callModel(c.get("userId"), await c.req.json().catch(() => null), c.req.raw.signal));

export default model;
