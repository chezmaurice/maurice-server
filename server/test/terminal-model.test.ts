// The household's model lent to a terminal: who may call it, what goes through,
// and what it costs the household. The provider is a made-up one on this
// machine; every name is invented.
import { afterAll, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { Hono } from "hono";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-terminal-model-"));
const db = (await import("../src/db")).default;
const T = await import("../src/services/terminals");
const L = await import("../src/services/terminalModel");
const { OPENAI_STYLE_BASE_URL } = await import("../src/services/claude");
const { addModel, getModel } = await import("../src/services/models");
const { setConsent } = await import("../src/services/aiConsent");
const { createSession } = await import("../src/services/auth");
const { createApiToken, proxyAuth, validateApiTokenRaw } = await import("../src/middleware/auth");

const app = new Hono();
app.use("*", proxyAuth);
app.route("/api/auth", (await import("../src/routes/auth")).default);
app.route("/api/me", (await import("../src/routes/me")).default);
app.route("/api/admin", (await import("../src/routes/admin")).default);
app.route("/api/workshop", (await import("../src/routes/workshop")).default);

const MODEL = "deepseek/deepseek-v4.1-flash", ANNA = "tm-anna", BEN = "tm-ben", GUS = "tm-gus", ALL = [ANNA, BEN, GUS];
const USAGE = { prompt_tokens: 1_000_000, completion_tokens: 100_000, prompt_tokens_details: { cached_tokens: 900_000 } };
// 0.1 M read at 0.30, 0.9 M read again at 0.03, 0.1 M written at 1.20.
const COST = 0.03 + 0.027 + 0.12;
let seen: Array<{ key: string | null; body: any }> = [], answer: (body: any) => Response | Promise<Response>;
const stream = (wait = 0) => new Response(new ReadableStream({ async start(c) {
  const say = (x: unknown) => c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(x)}\n\n`));
  say({ choices: [{ delta: { content: "hello" } }] });
  await Bun.sleep(wait);
  say({ choices: [], usage: USAGE }); c.enqueue(new TextEncoder().encode("data: [DONE]\n\n")); c.close();
} }), { headers: { "Content-Type": "text/event-stream" } });
const provider = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(r) { const body = await r.json(); seen.push({ key: r.headers.get("authorization"), body }); return answer(body); } });
const house = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (r) => app.fetch(r) });

const before = { url: OPENAI_STYLE_BASE_URL.lyceum!, household: db.query(`SELECT default_model, lyceum_api_key, terminal_budget_eur, budget_monthly_eur FROM households WHERE id = 'default'`).get() as any, had: !!getModel(MODEL) };
const ENV = ["MAURICE_TOWER", "MAURICE_PAID", "MAURICE_STORE_ACCOUNT", "MAURICE_STORE_URL", "MAURICE_PRICE_FACTOR", "MAURICE_SPEND_CAP_USD"], env = ENV.map((k) => process.env[k]);
const wipe = () => {
  T._forget(); db.run(`DELETE FROM login_brake`); db.run(`DELETE FROM spend_ledger WHERE purpose = 'terminal'`);
  for (const u of ALL) db.run(`DELETE FROM users WHERE id = ?`, [u]);
  ENV.forEach((k, i) => { if (env[i] === undefined) delete process.env[k]; else process.env[k] = env[i]; });
};
afterAll(() => {
  wipe(); provider.stop(true); house.stop(true); OPENAI_STYLE_BASE_URL.lyceum = before.url;
  const h = before.household;
  if (h) db.run(`UPDATE households SET default_model = ?, lyceum_api_key = ?, terminal_budget_eur = ?, budget_monthly_eur = ? WHERE id = 'default'`, [h.default_model, h.lyceum_api_key, h.terminal_budget_eur, h.budget_monthly_eur]);
  if (!before.had) db.run(`DELETE FROM models WHERE id = ?`, [MODEL]);
});

const call = (method: string, url: string, token: string, body?: unknown, signal?: AbortSignal) =>
  fetch(`http://127.0.0.1:${house.port}${url}`, { method, signal, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const terminal = async (member: string) => {
  const asked = (await (await call("POST", "/api/auth/terminal", "", { name: "Mac" })).json()) as any;
  T.letIn(member, asked.code);
  return ((await (await call("POST", "/api/auth/terminal/token", "", { poll: asked.poll })).json()) as any).token as string;
};
const ask = (more: object = {}) => ({ model: MODEL, stream: true, messages: [{ role: "user", content: "hi" }], ...more });
const turn = (token: string, more: object = {}) => call("POST", "/api/workshop/model/chat/completions", token, ask(more));
const code = async (r: Response) => [r.status, ((await r.json()) as any).error?.code];
const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await Bun.sleep(20); };
let anna = "", ben = "", gus = "";

beforeEach(async () => {
  wipe(); seen = []; answer = () => stream();
  OPENAI_STYLE_BASE_URL.lyceum = `http://127.0.0.1:${provider.port}`;
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  if (!getModel(MODEL)) addModel({ id: MODEL, name: "DeepSeek", tier: "cloud", provider: "lyceum", ctx: 1000 });
  db.run(`UPDATE households SET default_model = ?, lyceum_api_key = 'household-key', terminal_budget_eur = 5, budget_monthly_eur = NULL WHERE id = 'default'`, [MODEL]);
  for (const u of ENV) delete process.env[u];
  for (const [u, role] of [[ANNA, "admin"], [BEN, "standard"], [GUS, "guest"]] as const) {
    db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, ?)`, [u, u, u.slice(3), role]);
    setConsent(u, "accepted", ["lyceum"]);
  }
  anna = await terminal(ANNA); ben = await terminal(BEN); gus = await terminal(GUS);
});

test("a terminal is let in with a code, its token opens the workshop alone, and is ended", async () => {
  expect((await call("GET", "/api/workshop", ben)).status).toBe(200);
  expect((await call("GET", "/api/me/sessions", ben)).status).toBe(401);
  expect(await validateApiTokenRaw(ben)).toBeNull();
  const full = (await createApiToken(BEN, "x", "full")).rawToken;
  for (const t of ["", full, createSession(BEN).token]) expect((await turn(t)).status).toBe(401);
  expect((await call("DELETE", "/api/workshop/session", ben)).status).toBe(200);
  expect((await turn(ben)).status).toBe(401);
  expect(seen).toEqual([]);
});

test("a turn goes to the provider with the household's key, and its cost in the ledger", async () => {
  const about = (await (await call("GET", "/api/workshop/model", ben)).json()) as any;
  expect(about).toMatchObject({ open: true, left: 1 });
  expect(about.models[0].id).toBe(MODEL);
  expect(about.models[0].context).toBeGreaterThan(32_000);
  const r = await turn(ben);
  expect(await r.text()).toContain("hello");
  expect(seen[0]!.key).toBe("Bearer household-key");
  const row = db.query(`SELECT user_id, model, cost_usd FROM spend_ledger WHERE purpose = 'terminal'`).all() as any[];
  expect(row).toHaveLength(1);
  expect(row[0]).toMatchObject({ user_id: BEN, model: MODEL });
  expect(row[0].cost_usd).toBeCloseTo(COST, 6);
  const left = ((await (await call("GET", "/api/workshop/model", ben)).json()) as any).left;
  expect(left).toBeCloseTo(1 - COST / 5, 4);
});

test("only text goes through, and only what is known", async () => {
  await (await turn(ben, { max_tokens: 9e9, n: 8, web_search_options: {}, store: true, messages: [{ role: "user", content: [{ type: "text", text: "a", extra: 1 }], odd: 1 }] })).text();
  expect(seen[0]!.body).toEqual({ model: MODEL, stream: true, stream_options: { include_usage: true }, max_tokens: 65_536, messages: [{ role: "user", content: [{ type: "text", text: "a" }] }] });
  for (const bad of [{ messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://x" } }] }] }, { messages: [] }, { tools: [{ type: "web_search" }] }]) expect((await turn(ben, bad)).status).toBe(400);
  expect((await turn(ben, { model: "another" })).status).toBe(404);
  expect(seen).toHaveLength(1);
  // Mistral refuses what it does not know, and reads again cheaply only what is named.
  const m = (L.cleaned(ask({ seed: 1, messages: [{ role: "assistant", content: "a", reasoning_content: "b" }] }), { id: "mistral-large-4-0", provider: "mistral" }) as any).body;
  expect(m.seed ?? m.messages[0].reasoning_content).toBeUndefined();
  expect(m.prompt_cache_key).toHaveLength(32);
});

test("closed to a guest, without the member's consent, and until the admin opens it", async () => {
  expect(await code(await turn(gus))).toEqual([403, "guest"]);
  setConsent(BEN, "declined", []);
  expect(await code(await turn(ben))).toEqual([403, "consent"]);
  L.setTerminalBudget(null);
  expect(await code(await turn(anna))).toEqual([403, "off"]);
  expect((await (await call("GET", "/api/workshop/model", anna)).json())).toMatchObject({ open: false, why: "off", models: [] });
  expect(seen).toEqual([]);
});

test("closed on a free trial, whatever was set, until the host says somebody paid", async () => {
  const me = createSession(ANNA).token, set = (monthly_eur: unknown) => call("PUT", "/api/admin/terminal-budget", me, { monthly_eur });
  Object.assign(process.env, { MAURICE_STORE_ACCOUNT: "a", MAURICE_STORE_URL: "https://h.test" });
  expect(L.inForce()).toBe(false);
  delete process.env.MAURICE_STORE_URL;
  process.env.MAURICE_TOWER = "1";
  expect(await code(await turn(anna))).toEqual([403, "trial"]);
  expect((await set(10)).status).toBe(409);
  expect((await (await call("GET", "/api/admin/terminal-budget", me)).json())).toMatchObject({ available: false });
  process.env.MAURICE_PAID = "1"; process.env.MAURICE_PRICE_FACTOR = "2";
  expect((await (await set(10)).json())).toEqual({ available: true, monthly_eur: 10, spent_eur: 0 });
  expect(L.terminalBudget()).toBe(5);   // kept at the provider's price
  await (await turn(anna)).text();
  expect(((await (await call("GET", "/api/admin/terminal-budget", me)).json()) as any).spent_eur).toBe(Math.round(COST * 200) / 100);
  for (const bad of [0, -1, "5", 1e9, undefined]) expect((await set(bad)).status).toBe(400);
  expect((await (await set(null)).json())).toMatchObject({ monthly_eur: null });
  // Nobody but the admin, and not the terminal itself.
  for (const t of [createSession(BEN).token, ben, anna]) expect([401, 403]).toContain((await call("PUT", "/api/admin/terminal-budget", t, { monthly_eur: 5 })).status);
});

test("stops at its ceiling, and at the household's own budget", async () => {
  L.setTerminalBudget(COST + 0.005);
  await (await turn(ben)).text();
  expect(await code(await turn(ben))).toEqual([402, "spent"]);
  L.setTerminalBudget(100);
  db.run(`UPDATE households SET budget_monthly_eur = ? WHERE id = 'default'`, [COST / 2]);
  expect(await code(await turn(ben))).toEqual([402, "budget"]);
  expect(seen).toHaveLength(1);
});

test("several calls at once do not pass the ceiling together", async () => {
  answer = () => stream(200);
  L.setTerminalBudget(0.03);   // room for three at about a cent each
  const all = await Promise.all(Array.from({ length: 8 }, () => turn(ben)));
  const done = all.filter((r) => r.status === 200).length;
  expect(done).toBeGreaterThan(0);
  expect(done).toBeLessThan(5);
  await Promise.all(all.map((r) => r.text()));
});

test("a call the terminal gives up is counted at its real cost, and holds nothing after", async () => {
  answer = () => stream(300);
  const c = new AbortController(), r = await call("POST", "/api/workshop/model/chat/completions", ben, ask(), c.signal);
  await r.body!.getReader().read(); c.abort();
  await until(() => L.spentByTerminals() > 0);
  expect(L.spentByTerminals()).toBeCloseTo(COST, 6);
  // Given up before the provider has said a word.
  answer = async () => { await Bun.sleep(300); return stream(); };
  const d = new AbortController(), p = call("POST", "/api/workshop/model/chat/completions", ben, ask(), d.signal).catch(() => null);
  await Bun.sleep(100); d.abort(); await p;
  await until(() => L.spentByTerminals() > 1.5 * COST);
  expect(L.spentByTerminals()).toBeCloseTo(2 * COST, 6);
  L.setTerminalBudget(2 * COST + 0.011);   // only if nothing is held any more
  answer = () => stream();
  expect((await turn(ben)).status).toBe(200);
});

test("what the provider refuses costs nothing, and its key's troubles are not the terminal's", async () => {
  answer = () => Response.json({ error: "too long" }, { status: 400 });
  const r = await turn(ben);
  expect([r.status, await r.text()]).toEqual([400, expect.stringContaining("too long")]);
  for (const [s, want] of [[401, 502], [402, 502], [429, 429], [500, 502]] as const) {
    answer = () => new Response("household-key", { status: s });
    const e = await turn(ben);
    expect(e.status).toBe(want);
    expect(await e.text()).not.toContain("household-key");
  }
  expect(L.spentByTerminals()).toBe(0);
  // No count at all: written down rather than free.
  answer = () => new Response("data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
  await (await turn(ben)).text();
  expect(L.spentByTerminals()).toBeGreaterThan(0);
});
