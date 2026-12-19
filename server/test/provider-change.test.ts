/**
 * A hosted household changes the provider it thinks with: it asks its host
 * with the token the host knows it by, waits for the host to write the new
 * default model, then brings its automatic pins in line. A household with no
 * host has nothing to ask.
 */

import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { chosenProvider, providerToChoose, currentProvider, hostedProviderChange, pendingProvider, requestProviderChange, resetProviderChange } = await import("../src/services/providerChange");
const { pinnedModel, setPinnedModel } = await import("../src/services/ancillary");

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
