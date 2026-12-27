/**
 * A hosted household changes the provider it thinks with: it asks its host
 * with the token the host knows it by, waits for the host to write the new
 * default model, then brings its automatic pins in line. A household with no
 * host has nothing to ask.
 */

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { chosenProvider, providerToChoose, currentProvider, hostedProviderChange, pendingProvider, requestProviderChange, resetProviderChange, dropOwnKeyLeftBehind, useOwnKey } = await import("../src/services/providerChange");
const { pinnedModel, setPinnedModel } = await import("../src/services/ancillary");

const { verdict } = await import("../src/services/budget");
const { newUsage, priceUsage } = await import("../src/services/pricing");

const realFetch = globalThis.fetch;
const env = { url: process.env.MAURICE_STORE_URL, token: process.env.MAURICE_METADATA_RELAY_TOKEN };
let before: any;
let pins: any[];
let calls: Array<{ url: string; auth: string; body: any }> = [];

function host(status: number) {
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), auth: init.headers.Authorization, body: JSON.parse(init.body) });
    return new Response("{}", { status });
  }) as typeof fetch;
}

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  before = db.query(`SELECT default_model, ancillary_model, scaleway_api_key, lyceum_api_key, mistral_api_key FROM households WHERE id = 'default'`).get();
  pins = db.query(`SELECT * FROM ancillary_models`).all();
  db.run(`DELETE FROM ancillary_models`);
  db.run(`UPDATE households SET default_model = 'deepseek-v4.1-flash', scaleway_api_key = 'k', lyceum_api_key = NULL, mistral_api_key = NULL WHERE id = 'default'`);
});

afterEach(() => {
  resetProviderChange();
  globalThis.fetch = realFetch;
  calls = [];
});

afterAll(() => {
  db.run(
    `UPDATE households SET default_model = ?, ancillary_model = ?, scaleway_api_key = ?, lyceum_api_key = ?, mistral_api_key = ? WHERE id = 'default'`,
    [before.default_model, before.ancillary_model, before.scaleway_api_key, before.lyceum_api_key, before.mistral_api_key],
  );
  db.run(`UPDATE households SET inference_coop_api_key = NULL, provider_before_own_key = NULL WHERE id = 'default'`);
  db.run(`DELETE FROM ancillary_models`);
  for (const p of pins) db.run(`INSERT INTO ancillary_models (invocation, model_id, updated_at, source) VALUES (?, ?, ?, ?)`, [p.invocation, p.model_id, p.updated_at, p.source]);
  for (const [k, v] of [["MAURICE_STORE_URL", env.url], ["MAURICE_METADATA_RELAY_TOKEN", env.token]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

test("a household with no host has nobody to ask", async () => {
  delete process.env.MAURICE_STORE_URL;
  delete process.env.MAURICE_METADATA_RELAY_TOKEN;
  host(202);
  expect(hostedProviderChange()).toBeNull();
  expect(await requestProviderChange("lyceum")).toEqual({ status: "refused", code: "not_hosted", http: 409 });
  expect(calls).toEqual([]);
});

test("it asks its host under its own token, and the change is pending until the default model has moved", async () => {
  process.env.MAURICE_STORE_URL = "https://account.example/";
  process.env.MAURICE_METADATA_RELAY_TOKEN = "maison.abc";
  setPinnedModel("conversation_summary", "deepseek-v4.1-flash", "auto");
  host(202);

  expect(currentProvider()).toBe("scaleway");
  expect(await requestProviderChange("scaleway")).toEqual({ status: "unchanged", provider: "scaleway" });
  expect(calls).toEqual([]);

  expect(await requestProviderChange("lyceum")).toEqual({ status: "pending", provider: "lyceum" });
  expect(calls).toEqual([{ url: "https://account.example/api/household/provider", auth: "Bearer maison.abc", body: { provider: "lyceum" } }]);
  expect(pendingProvider()).toBe("lyceum");
  // Asking for another one meanwhile is refused without a second call.
  expect(await requestProviderChange("mistral")).toEqual({ status: "refused", code: "busy", http: 409 });
  expect(calls.length).toBe(1);

  // What the host then does in this household's database.
  db.run(`UPDATE households SET lyceum_api_key = 'k', default_model = 'deepseek/deepseek-v4.1-flash', ancillary_model = 'deepseek/deepseek-v4.1-flash' WHERE id = 'default'`);
  expect(pendingProvider()).toBeNull();
  expect(currentProvider()).toBe("lyceum");
  // The pin nobody chose followed the household to its new provider.
  expect(pinnedModel("conversation_summary")).toBe("deepseek/deepseek-v4.1-flash");
});

test("what the host refuses is said as it is", async () => {
  process.env.MAURICE_STORE_URL = "https://account.example";
  process.env.MAURICE_METADATA_RELAY_TOKEN = "maison.abc";
  host(503);
  expect(await requestProviderChange("mistral")).toEqual({ status: "refused", code: "unavailable", http: 503 });
  host(429);
  expect(await requestProviderChange("mistral")).toEqual({ status: "refused", code: "too_many", http: 429 });
  host(401);
  expect(await requestProviderChange("mistral")).toEqual({ status: "refused", code: "host_error", http: 502 });
  expect(pendingProvider()).toBeNull();
});

test("a hosted household born without a provider waits for its owner's choice", async () => {
  process.env.MAURICE_STORE_URL = "https://account.example";
  process.env.MAURICE_METADATA_RELAY_TOKEN = "maison.abc";
  // As the host now makes it: a default model that names a provider nobody gave a key for.
  db.run(`UPDATE households SET lyceum_api_key = NULL, scaleway_api_key = NULL, mistral_api_key = NULL, default_model = 'deepseek/deepseek-v4.1-flash' WHERE id = 'default'`);
  expect(chosenProvider()).toBeNull();
  expect(providerToChoose()).toBe(true);
  host(202);
  // Choosing the provider the default model happens to name is still a choice to make.
  expect(await requestProviderChange("lyceum")).toEqual({ status: "pending", provider: "lyceum" });
  expect(pendingProvider()).toBe("lyceum");
  db.run(`UPDATE households SET lyceum_api_key = 'k' WHERE id = 'default'`);
  expect(pendingProvider()).toBeNull();
  expect(chosenProvider()).toBe("lyceum");
  expect(providerToChoose()).toBe(false);

  // A household on its own machine is never asked: it sets its keys in its console.
  db.run(`UPDATE households SET lyceum_api_key = NULL WHERE id = 'default'`);
  delete process.env.MAURICE_STORE_URL;
  expect(providerToChoose()).toBe(false);
});

// ── On the admin's own key ──────────────────────────────────────────────────

const COOP = "greenpt/deepseek-v4.1-flash";
const row = () => db.query(`SELECT default_model, ancillary_model, inference_coop_api_key AS own, lyceum_api_key AS lyceum FROM households WHERE id = 'default'`).get() as any;

/** The cooperative's gateway answers `status`; the host answers 202. */
function gateway(status: number, models: string[] = [COOP]) {
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), auth: init.headers.Authorization, body: init.body ? JSON.parse(init.body) : null });
    if (String(url).includes("inference.coop")) return new Response(JSON.stringify({ data: models.map((id) => ({ id })) }), { status });
    return new Response("{}", { status: 202 });
  }) as typeof fetch;
}

function hostedOnLyceum() {
  process.env.MAURICE_STORE_URL = "https://account.example";
  process.env.MAURICE_METADATA_RELAY_TOKEN = "maison.abc";
  db.run(`UPDATE households SET lyceum_api_key = 'k', mistral_api_key = NULL, inference_coop_api_key = NULL, provider_before_own_key = NULL,
          default_model = 'deepseek/deepseek-v4.1-flash', ancillary_model = 'deepseek/deepseek-v4.1-flash' WHERE id = 'default'`);
}

test("a key the provider refuses, or that could not be tried, changes nothing", async () => {
  hostedOnLyceum();
  const was = row();
  gateway(401);
  expect(await useOwnKey("inference-coop", "sk-wrong-key")).toEqual({ status: "refused", code: "key_refused", http: 422 });
  gateway(200, ["greenpt/other"]);
  expect(await useOwnKey("inference-coop", "sk-narrow-key")).toEqual({ status: "refused", code: "key_refused", http: 422 });
  gateway(500);
  expect(await useOwnKey("inference-coop", "sk-some-key")).toEqual({ status: "refused", code: "key_unchecked", http: 502 });
  calls = [];
  expect(await useOwnKey("inference-coop", "  ")).toEqual({ status: "refused", code: "key_missing", http: 400 });
  expect(await useOwnKey("inference-coop", "sk-with a space")).toEqual({ status: "refused", code: "key_refused", http: 422 });
  expect(calls).toEqual([]);
  expect(row()).toEqual(was);
  delete process.env.MAURICE_STORE_URL;
  expect(await useOwnKey("inference-coop", "sk-some-key")).toEqual({ status: "refused", code: "not_hosted", http: 409 });
});

test("a key that works moves the household at once, and the host never sees it", async () => {
  hostedOnLyceum();
  setPinnedModel("conversation_summary", "deepseek/deepseek-v4.1-flash", "auto");
  gateway(200);
  expect(await useOwnKey("inference-coop", " sk-good-key\n")).toEqual({ status: "done", provider: "inference-coop" });
  expect(calls.map((c) => [c.url, c.auth])).toEqual([["https://gateway.inference.coop/v1/models", "Bearer sk-good-key"]]);
  expect(row()).toEqual({ default_model: COOP, ancillary_model: COOP, own: "sk-good-key", lyceum: "k" });
  expect(chosenProvider()).toBe("inference-coop");
  expect(pinnedModel("conversation_summary")).toBe(COOP);
  // The same call replaces the key.
  expect(await useOwnKey("inference-coop", "sk-newer-key")).toEqual({ status: "done", provider: "inference-coop" });
  expect(row().own).toBe("sk-newer-key");

  // Back to the provider the host still has it on: done here, the key forgotten.
  calls = [];
  expect(await requestProviderChange("lyceum")).toEqual({ status: "unchanged", provider: "lyceum" });
  expect(calls).toEqual([]);
  expect(row()).toEqual({ default_model: "deepseek/deepseek-v4.1-flash", ancillary_model: "deepseek/deepseek-v4.1-flash", own: null, lyceum: "k" });
  expect(pinnedModel("conversation_summary")).toBe("deepseek/deepseek-v4.1-flash");
});

test("from its own key to a provider it never had, the host is asked and the key goes when it arrives", async () => {
  hostedOnLyceum();
  gateway(200);
  await useOwnKey("inference-coop", "sk-good-key");
  expect(await requestProviderChange("mistral")).toEqual({ status: "pending", provider: "mistral" });
  expect(row().own).toBe("sk-good-key");
  expect(await useOwnKey("inference-coop", "sk-good-key")).toEqual({ status: "refused", code: "busy", http: 409 });
  db.run(`UPDATE households SET mistral_api_key = 'k', lyceum_api_key = NULL, default_model = 'mistral-large-latest' WHERE id = 'default'`);
  expect(pendingProvider()).toBeNull();
  expect(chosenProvider()).toBe("mistral");
  expect(row().own).toBeNull();
});

test("the admin's key goes however the household comes to think with another provider", async () => {
  hostedOnLyceum();
  gateway(200);
  await useOwnKey("inference-coop", "sk-good-key");
  expect(dropOwnKeyLeftBehind()).toBe(false); // in use
  // Another default model, chosen in the settings.
  db.run(`UPDATE households SET default_model = 'deepseek/deepseek-v4.1-flash' WHERE id = 'default'`);
  expect(dropOwnKeyLeftBehind()).toBe(true);
  expect(row()).toEqual({ default_model: "deepseek/deepseek-v4.1-flash", ancillary_model: "deepseek/deepseek-v4.1-flash", own: null, lyceum: "k" });
  expect(dropOwnKeyLeftBehind()).toBe(false);
  // The host's change arrives while the server is down.
  await useOwnKey("inference-coop", "sk-good-key");
  await requestProviderChange("mistral");
  resetProviderChange();
  db.run(`UPDATE households SET mistral_api_key = 'k', lyceum_api_key = NULL, default_model = 'mistral-large-latest' WHERE id = 'default'`);
  expect(await requestProviderChange("mistral")).toEqual({ status: "unchanged", provider: "mistral" });
  expect(row()).toEqual({ default_model: "mistral-large-latest", ancillary_model: "mistral-large-latest", own: null, lyceum: null });
  // On its own machine the console's keys stay, used or not.
  db.run(`UPDATE households SET inference_coop_api_key = 'sk-mine' WHERE id = 'default'`);
  delete process.env.MAURICE_STORE_URL;
  expect(dropOwnKeyLeftBehind()).toBe(false);
  expect(row().own).toBe("sk-mine");
});

test("a household that had chosen nothing may start on its own key", async () => {
  hostedOnLyceum();
  db.run(`UPDATE households SET lyceum_api_key = NULL, scaleway_api_key = NULL WHERE id = 'default'`);
  expect(providerToChoose()).toBe(true);
  gateway(200);
  await useOwnKey("inference-coop", "sk-good-key");
  expect(providerToChoose()).toBe(false);
});

test("on its own key a hosted household is outside its host's allowance, for the model alone", async () => {
  hostedOnLyceum();
  const cap = process.env.MAURICE_SPEND_CAP_USD;
  process.env.MAURICE_SPEND_CAP_USD = "0";
  try {
    const usage = () => ({ ...newUsage("inference-coop", COOP), input: 1_000_000 });
    expect(verdict("inference-coop", COOP).ok).toBe(true);
    expect(priceUsage(usage()).cost).toBe(0);
    // Dictation and every other provider still count.
    expect(verdict("mistral", null, 0.01).ok).toBe(false);
    expect(verdict("lyceum", "deepseek/deepseek-v4.1-flash").ok).toBe(false);
    // On its own machine, a household pays for this one like the others.
    delete process.env.MAURICE_STORE_URL;
    expect(verdict("inference-coop", COOP).ok).toBe(false);
    expect(priceUsage(usage()).cost).toBeGreaterThan(0);
  } finally {
    if (cap === undefined) delete process.env.MAURICE_SPEND_CAP_USD;
    else process.env.MAURICE_SPEND_CAP_USD = cap;
  }
});
