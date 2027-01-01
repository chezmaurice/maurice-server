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
const { closeSessionsAfterPinReset, createSession } = await import("../src/services/auth");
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

const before = { url: OPENAI_STYLE_BASE_URL.lyceum!, household: db.query(`SELECT default_model, lyceum_api_key, terminal_budget_eur, budget_monthly_eur FROM households WHERE id = 'default'`).get() as any, had: !!getModel(MODEL),
  spent: (db.query(`SELECT coalesce(sum(cost_usd), 0) AS n FROM spend_ledger`).get() as { n: number }).n };
const ENV = ["MAURICE_HOSTED", "MAURICE_TOWER", "MAURICE_PAID", "MAURICE_STORE_ACCOUNT", "MAURICE_STORE_URL", "MAURICE_PRICE_FACTOR", "MAURICE_SPEND_CAP_USD", "MAURICE_METADATA_RELAY_TOKEN"], env = ENV.map((k) => process.env[k]);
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
  expect(seen[0]!.body).toEqual({ model: MODEL, stream: true, stream_options: { include_usage: true }, max_tokens: 32_000, messages: [{ role: "user", content: [{ type: "text", text: "a" }] }] });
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
  // Whichever of the host's lines reached the container, and the older ones alone.
  for (const [k, v] of [["MAURICE_HOSTED", "1"], ["MAURICE_STORE_ACCOUNT", "a"], ["MAURICE_SPEND_CAP_USD", "50"], ["MAURICE_PRICE_FACTOR", "1.4"]] as const) { process.env[k] = v; expect(L.inForce()).toBe(false); delete process.env[k]; }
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
  L.setTerminalBudget(COST + 0.005);   // less than one more call may cost
  await (await turn(ben)).text();
  expect(await code(await turn(ben))).toEqual([402, "spent"]);
  L.setTerminalBudget(100);
  db.run(`UPDATE households SET budget_monthly_eur = ? WHERE id = 'default'`, [COST / 2]);
  expect(await code(await turn(ben))).toEqual([402, "budget"]);
  expect(seen).toHaveLength(1);
});

/** An answer of `out` tokens, all at once. */
const big = (out: number, wait = 0) => async () => { await Bun.sleep(wait); return new Response(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: out } })}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } }); };
const MOST = 32_000 * 1.2 / 1e6;

test("calls made together do not pass a ceiling, however much each asks", async () => {
  const ceilings = [() => L.setTerminalBudget(0.1), () => db.run(`UPDATE households SET budget_monthly_eur = 0.1 WHERE id = 'default'`), () => { process.env.MAURICE_SPEND_CAP_USD = String(0.1 + before.spent); process.env.MAURICE_PAID = "1"; }];
  for (const set of ceilings) {
    L.setTerminalBudget(100); set();
    answer = big(32_000, 200);
    const all = await Promise.all([ben, anna].flatMap((t) => Array.from({ length: 20 }, () => turn(t, { max_tokens: 65_536 }))));
    await Promise.all(all.map((r) => r.text()));
    expect(all.filter((r) => r.status === 200)).toHaveLength(2);   // the third might have gone past 0.10
    expect(L.spentByTerminals()).toBeLessThanOrEqual(0.1);
    db.run(`DELETE FROM spend_ledger WHERE purpose = 'terminal'`); db.run(`UPDATE households SET budget_monthly_eur = NULL WHERE id = 'default'`);
  }
});

test("a member has six calls at once, and the place is given back", async () => {
  L.setTerminalBudget(100); answer = big(10, 200);
  for (let round = 0; round < 2; round++) {
    const all = await Promise.all(Array.from({ length: 10 }, () => turn(ben)));
    await Promise.all(all.map((r) => r.text()));
    expect(all.map((r) => r.status).sort()).toEqual([...Array(6).fill(200), ...Array(4).fill(429)]);
  }
  // Refused ones too: nothing is kept by what never reached the provider.
  for (let n = 0; n < 8; n++) expect((await turn(ben, { messages: [] })).status).toBe(400);
});

test("a call under way is in the ledger at the most it may cost, then at what it did", async () => {
  answer = () => stream(200);
  const r = await turn(ben, { max_tokens: 32_000 });
  expect(L.spentByTerminals()).toBeGreaterThanOrEqual(MOST);
  await r.text();
  expect(L.spentByTerminals()).toBeCloseTo(COST, 6);
});

test("a call the terminal gives up is counted at its real cost", async () => {
  answer = () => stream(300);
  const rows = () => (db.query(`SELECT count(*) AS n FROM spend_ledger WHERE purpose = 'terminal' AND abs(cost_usd - ${COST}) < 1e-6`).get() as { n: number }).n;
  const c = new AbortController(), r = await call("POST", "/api/workshop/model/chat/completions", ben, ask(), c.signal);
  await r.body!.getReader().read(); c.abort();
  await until(() => rows() === 1);
  // Given up before the provider has said a word.
  answer = async () => { await Bun.sleep(300); return stream(); };
  const d = new AbortController(), p = call("POST", "/api/workshop/model/chat/completions", ben, ask(), d.signal).catch(() => null);
  await Bun.sleep(100); d.abort(); await p;
  await until(() => rows() === 2);
  expect(L.spentByTerminals()).toBeCloseTo(2 * COST, 6);
});

test("a provider that goes quiet is given up, and the call stays written at its most", async () => {
  const was = L.QUIET.ms; L.QUIET.ms = 150;
  try {
    answer = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("data: {}\n\n")); } }), { headers: { "Content-Type": "text/event-stream" } });
    await (await turn(ben, { max_tokens: 32_000 })).text().catch(() => "");
    await until(() => L.spentByTerminals() > 0);
    expect(L.spentByTerminals()).toBeGreaterThanOrEqual(MOST);
    answer = async () => { await Bun.sleep(600); return stream(); };
    expect((await turn(ben, { max_tokens: 32_000 })).status).toBe(502);
    expect(L.spentByTerminals()).toBeGreaterThanOrEqual(2 * MOST);
  } finally { L.QUIET.ms = was; }
});

test("on the admin's own key: the household is billed nothing, the ceiling counts, and no other line is touched", async () => {
  const OWN = "greenpt/deepseek-v4.1-flash", had = !!getModel(OWN), url = OPENAI_STYLE_BASE_URL["inference-coop"]!;
  const old = (db.query(`SELECT inference_coop_api_key AS k FROM households WHERE id = 'default'`).get() as any).k;
  const others = () => db.query(`SELECT count(*) AS n, sum(cost_usd) AS eur FROM spend_ledger WHERE provider = 'zz-staan'`).get();
  try {
    if (!had) addModel({ id: OWN, name: "Coop", tier: "cloud", provider: "inference-coop", ctx: 1000 });
    OPENAI_STYLE_BASE_URL["inference-coop"] = `http://127.0.0.1:${provider.port}`;
    db.run(`UPDATE households SET default_model = ?, inference_coop_api_key = 'own-key' WHERE id = 'default'`, [OWN]);
    Object.assign(process.env, { MAURICE_STORE_ACCOUNT: "a", MAURICE_STORE_URL: "https://h.test", MAURICE_METADATA_RELAY_TOKEN: "t", MAURICE_PAID: "1", MAURICE_PRICE_FACTOR: "2" });
    setConsent(BEN, "accepted", ["inference-coop"]);
    for (let i = 0; i < 3; i++) db.run(`INSERT INTO spend_ledger (provider, model, cost_usd, purpose) VALUES ('zz-staan', 'web-search', 1, 'search')`);
    answer = big(10_000);
    L.setTerminalBudget(0.05);
    const got: number[] = [];
    for (let i = 0; i < 8; i++) { const r = await turn(ben, { model: OWN, max_tokens: 10_000 }); got.push(r.status); await r.text(); }
    expect(seen[0]!.key).toBe("Bearer own-key");
    expect(got.slice(0, 3)).toEqual([200, 200, 200]);
    expect(got.at(-1)).toBe(402);
    expect(others()).toEqual({ n: 3, eur: 3 });
    const sums = db.query(`SELECT sum(cost_usd) AS billed, sum(own_key_eur) AS own FROM spend_ledger WHERE purpose = 'terminal'`).get() as any;
    expect(sums.billed).toBe(0);
    // Shown times the factor, it is what the provider asks: 10 000 tokens at 1.45 a call.
    expect(sums.own * 2).toBeCloseTo(got.filter((x) => x === 200).length * 0.0145, 3);
  } finally {
    db.run(`DELETE FROM spend_ledger WHERE provider = 'zz-staan'`);
    db.run(`UPDATE households SET inference_coop_api_key = ?, default_model = ? WHERE id = 'default'`, [old, MODEL]);
    OPENAI_STYLE_BASE_URL["inference-coop"] = url; if (!had) db.run(`DELETE FROM models WHERE id = ?`, [OWN]);
  }
});

test("a count given as it goes is not the count, and a line cut is not free", async () => {
  const was = L.QUIET.ms; L.QUIET.ms = 200;
  try {
    answer = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 1 } })}\n\n`)); } }), { headers: { "Content-Type": "text/event-stream" } });
    const c = new AbortController(), r = await call("POST", "/api/workshop/model/chat/completions", ben, ask({ max_tokens: 32_000 }), c.signal);
    await r.body!.getReader().read(); c.abort(); await Bun.sleep(500);
    expect(L.spentByTerminals()).toBeGreaterThanOrEqual(MOST);
  } finally { L.QUIET.ms = was; }
  db.run(`DELETE FROM spend_ledger WHERE purpose = 'terminal'`);
  // Cut before a word: it may have worked. Nobody there: it has not.
  const net = await import("node:net"), cut = net.createServer((s) => void s.once("data", () => s.destroy())).listen(0, "127.0.0.1");
  await new Promise((ok) => cut.once("listening", ok));
  OPENAI_STYLE_BASE_URL.lyceum = `http://127.0.0.1:${(cut.address() as any).port}`;
  expect((await turn(ben, { max_tokens: 32_000 })).status).toBe(502);
  const after = L.spentByTerminals();
  expect(after).toBeGreaterThanOrEqual(MOST);
  cut.close(); OPENAI_STYLE_BASE_URL.lyceum = "http://127.0.0.1:1";
  expect((await turn(ben)).status).toBe(502);
  expect(L.spentByTerminals()).toBe(after);
});

test("a closed door does not read the body", async () => {
  let read = 0; const body = async () => { read++; return ask(); };
  expect((await L.callModel(GUS, body)).status).toBe(403);
  L.setTerminalBudget(null);
  expect((await L.callModel(BEN, body)).status).toBe(403);
  expect(read).toBe(0);
});

test("a terminal goes with the member's other sessions", async () => {
  const me = createSession(BEN).token;
  expect((await call("POST", "/api/me/sessions/close-others", me)).status).toBe(200);
  expect((await turn(ben)).status).toBe(401);
  closeSessionsAfterPinReset(ANNA);
  expect((await turn(anna)).status).toBe(401);
});

test("what the provider refuses costs nothing, and its key's troubles are not the terminal's", async () => {
  answer = () => Response.json({ error: { message: "too long" }, account: "acc-1" }, { status: 400 });
  const r = await turn(ben);
  const said = await r.text();
  expect([r.status, said]).toEqual([400, expect.stringContaining("too long")]);
  expect(said).not.toContain("acc-1");
  for (const [s, want] of [[401, 502], [402, 502], [429, 429], [500, 502]] as const) {
    answer = () => new Response("household-key", { status: s });
    const e = await turn(ben);
    expect(e.status).toBe(want);
    expect(await e.text()).not.toContain("household-key");
  }
  expect(L.spentByTerminals()).toBe(0);
  // No count, or a count of nothing: written at its most rather than free.
  for (const [i, last] of ["", 'data: {"usage":{}}\n\n', 'data: {"usage":{"prompt_tokens":0}}\n\n'].entries()) {
    answer = () => new Response(`${last}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    await (await turn(ben, { max_tokens: 32_000 })).text();
    expect(L.spentByTerminals()).toBeGreaterThanOrEqual((i + 1) * MOST);
  }
});
