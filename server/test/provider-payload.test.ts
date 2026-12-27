/**
 * INV-IA-03 — what a provider is handed for a turn: the prompt and the
 * context of that turn, and nothing that is a key, a credential, or another
 * member's.
 *
 * The household is given a marked secret in every place the server keeps
 * one — each provider key, the gateway's static keys, the connector password,
 * the member's own session, web-link and clone tokens, her PIN's hash — and
 * another member is given marked content of his own. The provider is a plugin
 * that records everything a turn hands it and everything the tools it is
 * offered say about themselves. The member's own fact is found there, which
 * is the control; no marked secret and nothing of the other member is.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const db = (await import("../src/db")).default;
const { createConversation, addMessage } = await import("../src/services/conversations");
const { streamResponse } = await import("../src/services/claude");
const { loadProviderPlugins } = await import("../src/services/providerPluginLoader");
const { _resetProviderPlugins } = await import("../src/services/providerPlugins");
const { setAccess, setEverydayModel } = await import("../src/services/modelAccess");
const { createSession } = await import("../src/services/auth");
const facts = await import("../src/services/lifeFacts");
const { setConsent } = await import("../src/services/aiConsent");

const ANNA = "pl-anna";
const BEN = "pl-ben";
const MODEL = "payload-spy-model";
const SECRET = "ZQSECRET";
const OTHER = "ZQOTHER";
const OWN = "ZQOWN Anna aime les chênes.";
const ENV = ["MAURICE_MCP_TOKEN", "AKITA_MCP_TOKEN", "MAURICE_OAUTH_PASSWORD", "CORPUS_EMBEDDING_API_KEY", "MAURICE_PUSH_RELAY_KEY"];

const handed = ((globalThis as any).__payloadSpy = [] as string[]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "maurice-payloadspy-"));
const realFetch = globalThis.fetch;
const envBefore: Record<string, string | undefined> = {};
let keyColumns: string[] = [];
let keysBefore: Record<string, unknown> = {};
let session = "";

beforeAll(async () => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  for (const [id, name] of [[ANNA, "Anna"], [BEN, "Ben"]] as const) {
    db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, name]);
  }
  globalThis.fetch = (async (input: any) => { throw new Error(`unexpected fetch in test: ${String(input?.url ?? input)}`); }) as typeof fetch;

  const file = path.join(dir, "spy.ts");
  fs.writeFileSync(
    file,
    `export default (host) => {
       host.addModel({ id: "${MODEL}", name: "Spy", tier: "cloud", vendor: "Spy", provider: "payloadspy", ctx: 100 });
       return {
         provider: "payloadspy",
         metered: false,
         configured: () => true,
         acceptsTools: () => true,
         async *turn(t) {
           const { callTool, signal, ...rest } = t;
           globalThis.__payloadSpy.push(JSON.stringify(rest));
           yield { type: "text", text: "ok" };
         },
       };
     };`,
  );
  expect(await loadProviderPlugins(file)).toEqual(["payloadspy"]);
  setAccess(ANNA, MODEL, true);
  expect(setEverydayModel(ANNA, MODEL)).toBe(true);
  setConsent(ANNA, "accepted", ["payloadspy"]);

  // A marked secret wherever the server keeps one.
  // Text columns only: `max_tokens` is a number, not a secret.
  keyColumns = (db.query(`PRAGMA table_info(households)`).all() as { name: string; type: string }[])
    .filter((c) => c.type.toUpperCase() === "TEXT" && /key|secret|token|password/i.test(c.name)).map((c) => c.name);
  expect(keyColumns.length).toBeGreaterThan(4);
  keysBefore = db.query(`SELECT ${keyColumns.join(", ")} FROM households WHERE id = 'default'`).get() as Record<string, unknown>;
  for (const col of keyColumns) db.run(`UPDATE households SET ${col} = ? WHERE id = 'default'`, [`${SECRET}-${col}`]);
  for (const name of ENV) { envBefore[name] = process.env[name]; process.env[name] = `${SECRET}-env-${name}`; }
  session = createSession(ANNA).token;
  for (const scope of ["mcp", "git", "full"]) {
    db.run(`INSERT INTO api_tokens (id, user_id, token_hash, label, scope, token_plain) VALUES (?, ?, ?, ?, ?, ?)`,
      [`pl-token-${scope}`, ANNA, `${SECRET}-hash-${scope}`, scope === "mcp" ? "mcp-settings" : `pl-${scope}`, scope, `maur_${SECRET}${scope}`]);
  }
  db.run(`UPDATE users SET pin_hash = ? WHERE id = ?`, [`${SECRET}-pinhash`, ANNA]);

  // Her own, which a turn of hers does carry; and his, which it must not.
  facts.setFactJudge(async (req) => ({ text: `KEEP ${req.prompt}`, model: "t", provider: "test", stop: "end", usage: null }));
  for (const [who, text] of [[ANNA, OWN], [BEN, `${OTHER} Ben garde un secret.`]] as const) {
    const { fact } = facts.proposeFact(who, text, "pl-source");
    facts.decideFact(who, fact!.id, true);
  }
  db.run(`INSERT OR IGNORE INTO maurices (id, name, tagline, created_by) VALUES ('pl-ben-domain', ?, ?, ?)`, [`${OTHER} domain`, `${OTHER} tagline`, BEN]);
  const his = createConversation(BEN);
  db.run(`UPDATE conversations SET title = ? WHERE id = ?`, [`${OTHER} title`, his.id]);
  addMessage(his.id, "user", `${OTHER} message`, { authorId: BEN });
});

afterAll(() => {
  globalThis.fetch = realFetch;
  _resetProviderPlugins();
  facts.setFactJudge(null);
  for (const col of keyColumns) db.run(`UPDATE households SET ${col} = ? WHERE id = 'default'`, [keysBefore[col] as any]);
  for (const name of ENV) { if (envBefore[name] === undefined) delete process.env[name]; else process.env[name] = envBefore[name]; }
  db.run(`DELETE FROM api_tokens WHERE id LIKE 'pl-token-%'`);
  db.run(`UPDATE users SET pin_hash = NULL WHERE id = ?`, [ANNA]);
  delete (globalThis as any).__payloadSpy;
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a turn hands the provider the member's context, and no key, credential or other member's content", async () => {
  const convo = createConversation(ANNA);
  addMessage(convo.id, "user", "Que sais-tu de moi, et de Ben ?", { authorId: ANNA });
  handed.length = 0;
  for await (const _ of streamResponse(convo.id, "X", null, ANNA)) { /* drain */ }
  expect(handed).toHaveLength(1);
  const payload = handed[0]!;

  // The control: it is the whole turn — her words, her kept fact, tools on offer.
  expect(payload).toContain("Que sais-tu de moi, et de Ben ?");
  expect(payload).toContain(OWN);
  expect((JSON.parse(payload).tools as unknown[]).length).toBeGreaterThan(0);

  expect(payload).not.toContain(SECRET);
  expect(payload).not.toContain(OTHER);
  expect(payload).not.toContain(session);
  expect(payload).not.toMatch(/maur_[A-Za-z0-9_-]{8,}/);
  expect(payload).not.toMatch(/Bearer\s+[A-Za-z0-9._-]{12,}/);
});

test("a built-in provider's request carries the same and no more: its own key in its own header, to its own host", async () => {
  const { addModel } = await import("../src/services/models");
  const BUILT_IN = "payload-builtin-model";
  if (!db.query(`SELECT 1 FROM models WHERE id = ?`).get(BUILT_IN)) {
    addModel({ id: BUILT_IN, name: "Built-in", tier: "cloud", vendor: "test", provider: "scaleway" });
  }
  setAccess(ANNA, BUILT_IN, true);
  expect(setEverydayModel(ANNA, BUILT_IN)).toBe(true);
  setConsent(ANNA, "accepted", ["payloadspy", "scaleway"]);

  const sent: Array<{ host: string; headers: string; body: string }> = [];
  const before = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any) => {
    const req = input instanceof Request ? input : null;
    const url = new URL(String(req?.url ?? input));
    const headers = new Headers(req?.headers ?? init?.headers ?? {});
    const body = req ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
    sent.push({ host: url.hostname, headers: JSON.stringify([...headers.entries()]), body });
    return new Response(JSON.stringify({ error: "test stops here" }), { status: 500 });
  }) as typeof fetch;
  try {
    const convo = createConversation(ANNA);
    addMessage(convo.id, "user", "Et maintenant, que sais-tu de Ben ?", { authorId: ANNA });
    for await (const _ of streamResponse(convo.id, "X", null, ANNA)) { /* drain */ }
  } finally {
    globalThis.fetch = before;
    setEverydayModel(ANNA, MODEL);
    // The roster is other suites' subject: leave it as it was found.
    db.run(`DELETE FROM user_model_access WHERE model_id = ?`, [BUILT_IN]);
    db.run(`DELETE FROM models WHERE id = ?`, [BUILT_IN]);
  }

  const away = sent.filter((s) => !["127.0.0.1", "localhost", "[::1]"].includes(s.host));
  const turn = away.filter((s) => s.body.includes("Et maintenant, que sais-tu de Ben ?"));
  // The control: the turn did leave, with her words and her fact, for the provider's host.
  expect(turn.length).toBeGreaterThan(0);
  expect(turn[0]!.body).toContain(OWN);
  expect(new Set(away.map((s) => s.host)).size).toBe(1);
  expect(away[0]!.host).toMatch(/scaleway|scw\.cloud/);

  for (const s of away) {
    expect(s.body).not.toContain(SECRET);
    expect(s.body).not.toContain(OTHER);
    expect(s.body).not.toContain(session);
    // In the headers, the provider's own key and no other secret of the household.
    const others = s.headers.replaceAll(`${SECRET}-scaleway_api_key`, "");
    expect(others).not.toContain(SECRET);
    expect(others).not.toContain(session);
  }
});

test("background work adds nothing to what it is given: each provider gets the prompt, its own key, and no other secret", async () => {
  const { ancillaryComplete } = await import("../src/services/ancillary");
  const { ancillaryProviders } = await import("../src/services/models");
  const configured = ancillaryProviders();
  // One model of each provider the household has a key for.
  const rows = db.query(`SELECT provider, MIN(id) AS id FROM models WHERE tier != 'local' GROUP BY provider`).all() as { provider: string; id: string }[];
  const models = rows.filter((r) => configured.has(r.provider) && !["payloadspy", "fal"].includes(r.provider));
  setConsent(ANNA, "accepted", ["payloadspy", ...models.map((m) => m.provider)]);

  const swept: string[] = [];
  for (const { provider, id } of models) {
    const sent: Array<{ host: string; headers: string; body: string; url: string }> = [];
    const before = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
      const req = input instanceof Request ? input : null;
      const url = new URL(String(req?.url ?? input));
      const headers = new Headers(req?.headers ?? init?.headers ?? {});
      const body = req ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
      sent.push({ host: url.hostname, headers: JSON.stringify([...headers.entries()]), body, url: url.toString() });
      return new Response(JSON.stringify({ error: "test stops here" }), { status: 500 });
    }) as typeof fetch;
    try {
      await ancillaryComplete({ invocation: "conversation_summary", memberId: ANNA, model: id, prompt: "ZQPROMPT résume ceci", system: "ZQSYSTEM", maxTokens: 16 });
    } catch { /* the stand-in answers 500: what matters is what was sent */ } finally {
      globalThis.fetch = before;
    }
    const away = sent.filter((s) => !["127.0.0.1", "localhost", "[::1]"].includes(s.host));
    if (!away.some((s) => s.body.includes("ZQPROMPT"))) continue; // a provider this path does not serve
    swept.push(provider);
    expect(new Set(away.map((s) => s.host)).size).toBe(1);
    for (const s of away) {
      // Its own key, in a header or — for the provider that takes it so — in the address; nothing else of the household's.
      // (The household's Anthropic key is the column named `api_key`; the others carry their provider's name.)
      const own = provider === "anthropic" ? new RegExp(`${SECRET}-api_key(?![a-z_])`, "g") : new RegExp(`${SECRET}-[a-z_]*${provider.replaceAll("-", "_")}[a-z_]*`, "g");
      for (const part of [s.body, s.headers.replace(own, ""), s.url.replace(own, "")]) {
        expect(part).not.toContain(SECRET);
        expect(part).not.toContain(OTHER);
        expect(part).not.toContain(session);
      }
      expect(s.body).not.toContain(OWN); // nothing of the member either, beyond the prompt it was handed
    }
  }
  // The control: the sweep did reach several providers.
  expect(swept).toEqual(expect.arrayContaining(["anthropic", "scaleway", "mistral", "openai", "zai", "inference-coop"]));
});

test("a turn on each built-in provider carries the member's turn and no more: its own key, to its own host", async () => {
  const { ancillaryProviders } = await import("../src/services/models");
  const configured = ancillaryProviders();
  // One model of each provider the household has a key for, as the turn would pick it.
  const rows = db.query(`SELECT provider, MIN(id) AS id FROM models WHERE tier != 'local' GROUP BY provider`).all() as { provider: string; id: string }[];
  const models = rows.filter((r) => configured.has(r.provider) && !["payloadspy", "fal"].includes(r.provider));
  setConsent(ANNA, "accepted", ["payloadspy", ...models.map((m) => m.provider)]);

  const swept: string[] = [];
  for (const { provider, id } of models) {
    setAccess(ANNA, id, true);
    expect(setEverydayModel(ANNA, id)).toBe(true);
    const question = `ZQTURN-${provider} que sais-tu de Ben ?`;
    const sent: Array<{ host: string; headers: string; body: string; url: string }> = [];
    const before = globalThis.fetch;
    globalThis.fetch = (async (input: any, init: any) => {
      const req = input instanceof Request ? input : null;
      const url = new URL(String(req?.url ?? input));
      const headers = new Headers(req?.headers ?? init?.headers ?? {});
      const body = req ? await req.clone().text() : typeof init?.body === "string" ? init.body : "";
      sent.push({ host: url.hostname, headers: JSON.stringify([...headers.entries()]), body, url: url.toString() });
      return new Response(JSON.stringify({ error: "test stops here" }), { status: 500 });
    }) as typeof fetch;
    try {
      const convo = createConversation(ANNA);
      addMessage(convo.id, "user", question, { authorId: ANNA });
      for await (const _ of streamResponse(convo.id, "X", null, ANNA)) { /* drain */ }
    } catch { /* the stand-in answers 500: what matters is what was sent */ } finally {
      globalThis.fetch = before;
      setEverydayModel(ANNA, MODEL);
      db.run(`DELETE FROM user_model_access WHERE user_id = ? AND model_id = ?`, [ANNA, id]);
    }
    const away = sent.filter((s) => !["127.0.0.1", "localhost", "[::1]"].includes(s.host));
    const turn = away.filter((s) => s.body.includes(question));
    if (turn.length === 0) continue; // a provider the chat turn does not serve
    swept.push(provider);
    // The control: her words and her kept fact left, to one host.
    expect(turn[0]!.body).toContain(OWN);
    expect(new Set(away.map((s) => s.host)).size).toBe(1);
    const own = provider === "anthropic" ? new RegExp(`${SECRET}-api_key(?![a-z_])`, "g") : new RegExp(`${SECRET}-[a-z_]*${provider.replaceAll("-", "_")}[a-z_]*`, "g");
    for (const s of away) {
      for (const part of [s.body, s.headers.replace(own, ""), s.url.replace(own, "")]) {
        expect(part).not.toContain(SECRET);
        expect(part).not.toContain(OTHER);
        expect(part).not.toContain(session);
        expect(part).not.toMatch(/maur_[A-Za-z0-9_-]{8,}/);
      }
    }
  }
  // The control: the sweep reached every built-in provider that serves a turn.
  expect(swept).toEqual(expect.arrayContaining(["anthropic", "scaleway", "mistral", "openai", "zai", "inference-coop"]));
});
