// Web search: which provider answers, what leaves the house, what the model
// is handed back, and that each search is counted in the household's budget.

import { test, expect, beforeEach, afterEach } from "bun:test";
import { webSearch, webSearchProvider, webSearchRelay, hasWebSearch, staanMarket, formatWebSearch } from "../src/services/webSearch";

const ENV = ["STAAN_API_KEY", "TAVILY_API_KEY", "MAURICE_WEB_SEARCH_VIA_RELAY", "MAURICE_METADATA_RELAY_URL", "MAURICE_METADATA_RELAY_TOKEN"] as const;
const saved: Record<string, string | undefined> = {};
const realFetch = globalThis.fetch;

let sent: { url: string; headers: Record<string, string>; body: any }[] = [];

function answerWith(status: number, payload: unknown) {
  globalThis.fetch = (async (url: any, init: any) => {
    sent.push({ url: String(url), headers: init?.headers ?? {}, body: JSON.parse(init?.body ?? "{}") });
    return new Response(JSON.stringify(payload), { status });
  }) as typeof fetch;
}

beforeEach(() => {
  for (const k of ENV) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  sent = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k]!;
  }
});

test("no key, no web search", async () => {
  expect(webSearchProvider()).toBeNull();
  expect(hasWebSearch()).toBe(false);
  await expect(webSearch("anything")).rejects.toThrow();
});

test("Staan answers as soon as it has a key, Tavily only without one", () => {
  process.env.TAVILY_API_KEY = "t";
  expect(webSearchProvider()).toBe("tavily");
  process.env.STAAN_API_KEY = "s";
  expect(webSearchProvider()).toBe("staan");
});

test("a member's locale picks one of Staan's three markets", () => {
  expect(staanMarket("fr")).toBe("fr-fr");
  expect(staanMarket("fr-BE")).toBe("fr-fr");
  expect(staanMarket("de")).toBe("de-de");
  expect(staanMarket("en")).toBe("en-us");
  // No Dutch, Italian, Spanish or Portuguese index: the English one.
  expect(staanMarket("nl")).toBe("en-us");
  expect(staanMarket(null)).toBe("en-us");
});

test("Staan: the query and the market leave, passages come back, no answer of its own", async () => {
  process.env.STAAN_API_KEY = "secret-key";
  process.env.TAVILY_API_KEY = "unused";
  answerWith(200, {
    search_id: "x",
    web: {
      results: [
        {
          title: "Page one",
          url: "https://one.example/a",
          snippet: "the engine's preview",
          extra_snippets: [{ chunk: "First passage.", score: 0.9 }, { chunk: "Second passage.", score: 0.5 }],
        },
        // A page that could not be fetched: no passage, the preview stands in.
        { title: "Page two", url: "https://two.example/b", snippet: "preview two", extra_snippets: [] },
        ...Array.from({ length: 8 }, (_, i) => ({ title: `More ${i}`, url: `https://more.example/${i}`, snippet: "s" })),
      ],
    },
  });

  const res = await webSearch("x".repeat(500), { locale: "fr" });

  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe("https://api.staan.ai/v2/search/web");
  expect(sent[0]!.headers.Authorization).toBe("Bearer secret-key");
  expect(sent[0]!.body.market).toBe("fr-fr");
  expect(sent[0]!.body.extra_snippets).toBe(true);
  // Staan refuses a query over 400 characters.
  expect(sent[0]!.body.q).toHaveLength(400);
  // The key travels in the header only.
  expect(JSON.stringify(sent[0]!.body)).not.toContain("secret-key");

  expect(res.provider).toBe("staan");
  expect(res.answer).toBeUndefined();
  expect(res.costEur).toBeCloseTo(0.004, 6);
  // Ten come back; the model is handed five, as before.
  expect(res.results).toHaveLength(5);
  expect(res.results[0]).toEqual({ title: "Page one", url: "https://one.example/a", content: "First passage.\n…\nSecond passage." });
  expect(res.results[1]!.content).toBe("preview two");
  expect(formatWebSearch(res)).toContain("[1] Page one\nhttps://one.example/a\nFirst passage.");
});

test("Staan: a long page does not flood the model", async () => {
  process.env.STAAN_API_KEY = "k";
  answerWith(200, { web: { results: [{ title: "T", url: "https://t.example", extra_snippets: [{ chunk: "a".repeat(1800) }, { chunk: "b".repeat(1800) }] }] } });
  const res = await webSearch("q");
  expect(res.results[0]!.content.length).toBe(1500);
});

test("Staan: a refusal is an error the model is told about", async () => {
  process.env.STAAN_API_KEY = "k";
  answerWith(429, { error: "rate limited" });
  await expect(webSearch("q")).rejects.toThrow(/Staan 429/);
});

test("Tavily still answers a household that has only its key", async () => {
  process.env.TAVILY_API_KEY = "tk";
  answerWith(200, { answer: "Short answer.", results: [{ title: "A", url: "https://a.example", content: "c" }] });
  const res = await webSearch("q");
  expect(sent[0]!.url).toBe("https://api.tavily.com/search");
  expect(res.provider).toBe("tavily");
  expect(res.answer).toBe("Short answer.");
  expect(res.costEur).toBeGreaterThan(0.006);
});

test("a search is a line of the household's budget, in the member's name", async () => {
  const { recordSearchSpend, spentMonthUsd } = await import("../src/services/budget");
  const db = (await import("../src/db")).default;
  db.run("DELETE FROM spend_ledger");
  db.run(`INSERT OR IGNORE INTO users (id, username, display_name, role) VALUES ('search-anna', 'search-anna', 'Anna', 'standard')`);

  recordSearchSpend("staan", 0.004, "search-anna");
  recordSearchSpend("staan", 0.004, "search-anna");
  // Nothing to count, nothing written.
  recordSearchSpend("staan", 0, "search-anna");

  expect(spentMonthUsd()).toBeCloseTo(0.008, 6);
  expect(spentMonthUsd("search-anna")).toBeCloseTo(0.008, 6);
  const rows = db.query(`SELECT provider, model, purpose FROM spend_ledger`).all() as any[];
  expect(rows).toHaveLength(2);
  expect(rows[0]).toEqual({ provider: "staan", model: "web-search", purpose: "search" });
  db.run("DELETE FROM spend_ledger");
});

// ── A hosted household: no key of the provider's, the host's relay ───────

function hostedHousehold() {
  process.env.MAURICE_WEB_SEARCH_VIA_RELAY = "1";
  process.env.MAURICE_METADATA_RELAY_URL = "https://meta.example.org/";
  process.env.MAURICE_METADATA_RELAY_TOKEN = "lobet.abc123";
}

test("through the relay: the household's token goes, the same request as Staan's, and no key", async () => {
  hostedHousehold();
  expect(webSearchProvider()).toBe("staan");
  expect(hasWebSearch()).toBe(true);
  answerWith(200, { web: { results: [{ title: "T", url: "https://example.org/", snippet: "S" }] } });
  const out = await webSearch("the weather in Lyon", { locale: "fr" });
  expect(sent.length).toBe(1);
  expect(sent[0]!.url).toBe("https://meta.example.org/v1/staan/v2/search/web");
  expect(sent[0]!.headers.Authorization).toBe("Bearer lobet.abc123");
  expect(sent[0]!.body.q).toBe("the weather in Lyon");
  expect(sent[0]!.body.market).toBe("fr-fr");
  // Nothing in the request names a member or carries anything but the search.
  expect(Object.keys(sent[0]!.body).sort()).toEqual(["extra_snippets", "market", "max_snippets", "min_score", "q"]);
  expect(Object.keys(sent[0]!.headers).sort()).toEqual(["Authorization", "Content-Type"]);
  expect(out.provider).toBe("staan");
  expect(out.results[0]!.url).toBe("https://example.org/");
  expect(out.costEur).toBeGreaterThan(0);
});

test("the relay is used only when asked for, known there, and reached over TLS", () => {
  hostedHousehold();
  delete process.env.MAURICE_WEB_SEARCH_VIA_RELAY;
  expect(webSearchRelay()).toBeNull();
  expect(webSearchProvider()).toBeNull();

  hostedHousehold();
  delete process.env.MAURICE_METADATA_RELAY_TOKEN;
  expect(webSearchRelay()).toBeNull();

  hostedHousehold();
  process.env.MAURICE_METADATA_RELAY_URL = "http://meta.example.org";
  expect(webSearchRelay()).toBeNull();
});

test("a key of the household's own comes before the relay, and never goes to it", async () => {
  hostedHousehold();
  process.env.STAAN_API_KEY = "own-key";
  answerWith(200, { web: { results: [] } });
  await webSearch("anything");
  expect(sent[0]!.url).toBe("https://api.staan.ai/v2/search/web");
  expect(sent[0]!.headers.Authorization).toBe("Bearer own-key");
});
