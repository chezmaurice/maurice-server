/**
 * The Inference Cooperative as a provider: its members bring their own key.
 * The key column gates the provider, the seeded models are those served from
 * the European Union and all have a price, the household's background work
 * stays with it, and a spent allowance reads as one. The gateway itself is not
 * called here.
 */

import { afterAll, beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { addModel, configuredProviders, getModel, modelAllowed } = await import("../src/services/models");
const { priceFor, newUsage, priceUsage } = await import("../src/services/pricing");
const { OPENAI_STYLE_BASE_URL, getHouseholdConfig, openaiStyleKey, thinkingBody } = await import("../src/services/claude");
const { reasoningBody, recommendedModel } = await import("../src/services/ancillary");
const { consentInfo, providerInfo } = await import("../src/services/aiConsent");
const { billingErrorKind } = await import("../src/services/openaiChat");
const { docsModel } = await import("../src/services/mauriceDocs");

const FIELDS = ["default_model", "api_key", "openai_api_key", "mistral_api_key", "zai_api_key", "scaleway_api_key", "lyceum_api_key", "inference_coop_api_key"];
let before: any;

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
  before = db.query(`SELECT ${FIELDS.join(", ")} FROM households WHERE id = 'default'`).get();
  for (const f of FIELDS.slice(1)) db.run(`UPDATE households SET ${f} = NULL WHERE id = 'default'`);
});
afterAll(() => {
  for (const f of FIELDS) db.run(`UPDATE households SET ${f} = ? WHERE id = 'default'`, [before[f]]);
});

test("the provider appears only once its key is set", () => {
  expect(configuredProviders().has("inference-coop")).toBe(false);
  db.run(`UPDATE households SET inference_coop_api_key = 'sk-test' WHERE id = 'default'`);
  expect(configuredProviders().has("inference-coop")).toBe(true);
  expect(openaiStyleKey("inference-coop", getHouseholdConfig())).toBe("sk-test");
  expect(OPENAI_STYLE_BASE_URL["inference-coop"]).toBe("https://gateway.inference.coop/v1");
});

test("the seeded models run in the European Union, as the consent screen says, and all have a price", () => {
  const ids = (db.query(`SELECT id FROM models WHERE provider = 'inference-coop' ORDER BY sort`).all() as Array<{ id: string }>).map((r) => r.id);
  expect(ids[0]).toBe("greenpt/deepseek-v4.1-flash");
  expect(ids.every((id) => /^(greenpt|regolo)\//.test(id))).toBe(true);
  for (const id of ids) expect(priceFor(id)).not.toBeNull();
  expect(providerInfo("inference-coop").region).toBe("EU");
  const u = newUsage("inference-coop", "greenpt/deepseek-v4.1-flash");
  u.input = 1_000_000; u.output = 1_000_000; u.cache_read = 1_000_000;
  expect(priceUsage(u).cost).toBeCloseTo(0.36 + 1.45 + 0.04, 6);
});

test("a household that thinks there keeps its background work there, with another key beside it", () => {
  db.run(`UPDATE households SET default_model = 'greenpt/deepseek-v4.1-flash', scaleway_api_key = 'k' WHERE id = 'default'`);
  for (const inv of ["domain_brief", "article_summary", "article_cleanup"]) {
    expect(getModel(recommendedModel(inv)!)?.provider).toBe("inference-coop");
  }
  expect(docsModel()).toBe("greenpt/deepseek-v4.1-flash");
});

test("reasoning is switched off only for a recorded 'answer directly', where the model takes it", () => {
  expect(thinkingBody("inference-coop", false, "greenpt/deepseek-v4.1-flash")).toEqual({ reasoning_effort: "none" });
  expect(thinkingBody("inference-coop", false, "greenpt/kimi-k3.1-pro")).toEqual({ reasoning_effort: "none" });
  expect(thinkingBody("inference-coop", true, "greenpt/deepseek-v4.1-flash")).toBeUndefined();
  expect(thinkingBody("inference-coop", false, "greenpt/glm-5.3")).toBeUndefined();
  expect(reasoningBody("inference-coop", "greenpt/deepseek-v4.1-flash", "none")).toEqual({ reasoning_effort: "none" });
});

test("a spent allowance is told as one, not as a status code", () => {
  expect(billingErrorKind(`{"error":{"message":"Budget has been exceeded! Current cost: 15.01, Max budget: 15.0","type":"budget_exceeded"}}`)).toBe("out_of_credits");
});

test("the consent screen also says the gateway is in Switzerland, in the member's language", () => {
  expect(consentInfo("inference-coop", "en").name).toContain("Switzerland");
  expect(consentInfo("inference-coop", "fr").name).toContain("Suisse");
  expect(consentInfo("inference-coop", "fr").region).toBe("EU");
  expect(consentInfo("lyceum", "fr")).toEqual(providerInfo("lyceum"));
});

test("a model served outside the European Union, or by an alias that names no host, cannot be added", () => {
  for (const id of ["tinfoil/glm-5.3", "deepseek-flash-tee", "deepseek-flash-green", "greenpt/"]) {
    expect(modelAllowed("inference-coop", id)).toBe(false);
    expect(() => addModel({ id, name: "x", tier: "cloud", provider: "inference-coop" })).toThrow();
    expect(getModel(id)).toBeNull();
  }
  expect(modelAllowed("inference-coop", "regolo/qwen3.5-122b")).toBe(true);
  expect(modelAllowed("scaleway", "glm-5.3")).toBe(true);
});
