/**
 * Lyceum as a provider, and Mistral brought up to date beside it: a household
 * may think on either instead of Scaleway. The roster seeds itself under ids
 * that carry the model's maker, the key column gates the provider, every
 * seeded model has a price (a capped household refuses an unpriced one), the
 * reasoning switch is sent only for a recorded "answer directly", and a
 * household that holds one of these keys alone is advised its models for the
 * small work behind the chat. The dispatch itself talks to the provider and is
 * not run here.
 */

import { beforeAll, expect, test } from "bun:test";

const db = (await import("../src/db")).default;
const { configuredProviders, getModel } = await import("../src/services/models");
const { priceFor, newUsage, priceUsage } = await import("../src/services/pricing");
const { OPENAI_STYLE_BASE_URL, isOpenAIStyle, openaiStyleKey, thinkingBody } = await import("../src/services/claude");
const { PREFERRED, reasoningBody, recommendedModel } = await import("../src/services/ancillary");
const { providerInfo } = await import("../src/services/aiConsent");

const KEYS = ["api_key", "openai_api_key", "mistral_api_key", "zai_api_key", "scaleway_api_key", "lyceum_api_key"];
function only(col: string | null) {
  for (const k of KEYS) db.run(`UPDATE households SET ${k} = ? WHERE id = 'default'`, [k === col ? "k" : null]);
}

beforeAll(() => {
  db.run(`INSERT OR IGNORE INTO households (id, name) VALUES ('default', 'Home')`);
});

test("the roster is seeded under ids that carry the maker, beside Scaleway's rows for the same weights", () => {
  const rows = db.query(`SELECT id, vision, vendor, thinking, ctx FROM models WHERE provider = 'lyceum' ORDER BY sort`).all() as any[];
  expect(rows.map((r) => r.id)).toEqual(["deepseek/deepseek-v4.1-flash", "qwen/qwen3.8-27b", "z-ai/glm-5.3"]);
  expect(rows.every((r) => r.ctx === 256)).toBe(true);
  expect(rows[0].vendor).toBe("DeepSeek"); // the maker, not the host
  expect(rows[2].vision).toBe(0);
  // GLM cannot be told not to reason without reasoning in its answer: no switch is shown.
  expect(rows.map((r) => r.thinking)).toEqual(["optional", "optional", "always"]);
  // Scaleway's DeepSeek keeps its own row and its own provider.
  expect(getModel("deepseek-v4.1-flash")?.provider).toBe("scaleway");
  expect(getModel("deepseek/deepseek-v4.1-flash")?.provider).toBe("lyceum");
});

test("Mistral's two rows now read images and have their long window", () => {
  for (const id of ["mistral-large-latest", "mistral-small-latest"]) {
    const m = getModel(id)!;
    expect(m.provider).toBe("mistral");
    expect(m.vision).toBe(true);
    expect(m.ctx).toBe(256);
  }
});

test("the provider appears only once its key is set, and has a key column of its own", () => {
  only(null);
  expect(configuredProviders().has("lyceum")).toBe(false);
  only("lyceum_api_key");
  expect(configuredProviders().has("lyceum")).toBe(true);
  expect(configuredProviders().has("scaleway")).toBe(false);
  only(null);
  expect(isOpenAIStyle("lyceum")).toBe(true);
  expect(OPENAI_STYLE_BASE_URL.lyceum).toBe("https://api.lyceum.technology/openai/v1");
  const config = {
    apiKey: null, openaiApiKey: null, mistralApiKey: null, zaiApiKey: null, scalewayApiKey: "s",
    scalewayProjectId: null, lyceumApiKey: "l", falApiKey: null, defaultModel: "", maxTokens: 1, everydayThinking: null,
  };
  expect(openaiStyleKey("lyceum", config)).toBe("l");
  expect(openaiStyleKey("scaleway", config)).toBe("s");
});

test("every model seeded for Lyceum and Mistral has a price, so a capped household can use it", () => {
  const ids = (db.query(`SELECT id FROM models WHERE provider IN ('lyceum', 'mistral')`).all() as Array<{ id: string }>).map((r) => r.id);
  expect(ids.length).toBeGreaterThanOrEqual(5);
  for (const id of ids) expect(priceFor(id)).not.toBeNull();
  // A million tokens in, a million out, a million read from the cache, in euros.
  const u = newUsage("lyceum", "deepseek/deepseek-v4.1-flash");
  u.input = 1_000_000; u.output = 1_000_000; u.cache_read = 1_000_000;
  expect(priceUsage(u).cost).toBeCloseTo(0.30 + 1.20 + 0.03, 6);
  // The same weights at Scaleway are another price.
  const s = newUsage("scaleway", "deepseek-v4.1-flash");
  s.input = 1_000_000;
  expect(priceUsage(s).cost).toBeCloseTo(0.60, 6);
});

test("reasoning is switched off only for a recorded 'answer directly'", () => {
  expect(thinkingBody("lyceum", false, "deepseek/deepseek-v4.1-flash")).toEqual({ reasoning_effort: "none" });
  expect(thinkingBody("lyceum", true, "deepseek/deepseek-v4.1-flash")).toBeUndefined();
  expect(thinkingBody("lyceum", undefined, "deepseek/deepseek-v4.1-flash")).toBeUndefined();
  expect(thinkingBody("lyceum", false, "qwen/qwen3.8-27b")).toEqual({ reasoning_effort: "none" });
  // GLM, told not to reason, reasons in its answer: nothing is sent.
  expect(thinkingBody("lyceum", false, "z-ai/glm-5.3")).toBeUndefined();
  expect(thinkingBody("mistral", false, "mistral-large-latest")).toBeUndefined();
  expect(reasoningBody("lyceum", "deepseek/deepseek-v4.1-flash", "none")).toEqual({ reasoning_effort: "none" });
  expect(reasoningBody("lyceum", "deepseek/deepseek-v4.1-flash", undefined)).toBeUndefined();
  expect(reasoningBody("lyceum", "z-ai/glm-5.3", "none")).toBeUndefined();
});

test("a household on Lyceum alone, or on Mistral alone, is advised that provider's models; Scaleway wins where it has a key", () => {
  db.run(`DELETE FROM ancillary_models`);
  only("lyceum_api_key");
  expect(recommendedModel("domain_brief")).toBe("deepseek/deepseek-v4.1-flash");
  expect(recommendedModel("article_summary")).toBe("deepseek/deepseek-v4.1-flash");
  expect(PREFERRED.light.find((id: string) => getModel(id)?.provider === "lyceum")).toBe("deepseek/deepseek-v4.1-flash");
  only("mistral_api_key");
  expect(recommendedModel("domain_brief")).toBe("mistral-large-latest");
  for (const k of ["scaleway_api_key", "lyceum_api_key", "mistral_api_key"]) db.run(`UPDATE households SET ${k} = 'k' WHERE id = 'default'`);
  expect(recommendedModel("domain_brief")).toBe("deepseek-v4.1-flash");
  expect(recommendedModel("article_summary")).toBe("deepseek-v4.1-flash");
  only(null);
});

test("the consent screen can name it", () => {
  expect(providerInfo("lyceum")).toEqual({ id: "lyceum", name: "Lyceum Technology", region: "EU", city: null });
});

test("a household that thinks on Lyceum or Mistral keeps its background work there, Scaleway key or not", () => {
  const before = (db.query(`SELECT default_model FROM households WHERE id = 'default'`).get() as any).default_model;
  const both = (col: string) => {
    only(col);
    db.run(`UPDATE households SET scaleway_api_key = 'k' WHERE id = 'default'`); // kept for dictation and embeddings
  };
  try {
    both("lyceum_api_key");
    db.run(`UPDATE households SET default_model = 'deepseek/deepseek-v4.1-flash' WHERE id = 'default'`);
    for (const inv of ["domain_brief", "conversation_title"]) {
      const id = recommendedModel(inv);
      if (id) expect(getModel(id)?.provider).toBe("lyceum");
    }
    expect(getModel(recommendedModel("domain_brief")!)?.provider).toBe("lyceum");

    both("mistral_api_key");
    db.run(`UPDATE households SET default_model = 'mistral-large-latest' WHERE id = 'default'`);
    expect(getModel(recommendedModel("domain_brief")!)?.provider).toBe("mistral");

    // A Scaleway household with another key beside it stays on Scaleway.
    both("lyceum_api_key");
    db.run(`UPDATE households SET default_model = 'deepseek-v4.1-flash' WHERE id = 'default'`);
    expect(getModel(recommendedModel("domain_brief")!)?.provider).toBe("scaleway");
  } finally {
    db.run(`UPDATE households SET default_model = ? WHERE id = 'default'`, [before]);
    only(null);
  }
});
