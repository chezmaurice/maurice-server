import { wrapThirdParty } from "./thirdParty";

// Web search — gives the assistant internet access as a tool.
//
// Two providers, one at a time. Staan (European Search Perspective, the index
// of Qwant and Ecosia, hosted in the EU) is the one a household should use:
// STAAN_API_KEY. Tavily (US) is what there was before and stays as the
// fallback while Staan is on trial: TAVILY_API_KEY, used only when no Staan
// key is set. Keys come from the repo .env (loaded by index.ts) or the
// household's environment.
//
// A hosted household holds neither key. It searches Staan through its host's
// relay (the one that answers its metadata lookups), which knows the household
// by a token of its own and holds the key: MAURICE_WEB_SEARCH_VIA_RELAY=1 with
// MAURICE_METADATA_RELAY_URL and MAURICE_METADATA_RELAY_TOKEN. A key that one
// household could carry away would be every household's; its token is only
// its own. A key of the household's own, when there is one, comes first.
//
// Only the query leaves the house, and the member's market (a language and a
// region) with it on Staan. Staan sends back pages and passages, never a text
// of its own; Tavily also writes a short answer.

export interface WebSearchResult {
  title: string;
  url: string;
  content: string;
}

export interface WebSearchResponse {
  answer?: string;
  results: WebSearchResult[];
  /** Who answered, as services/aiConsent.ts knows it. */
  provider: WebSearchProvider;
  /** What this one search is counted at in the household's budget, in euros. */
  costEur: number;
}

export type WebSearchProvider = "staan" | "tavily";

// What one search costs, in euros, as the provider bills it past its free
// allowance. Every search is counted at this price: the free thousand a month
// belongs to the account, which a fleet of households shares.
//   Staan, "Web Search for AI" (passages): 4 € per 1,000 requests.
//   Tavily, pay as you go: $0.008 per basic search, at 1.1537 $/€.
const PRICE_EUR: Record<WebSearchProvider, number> = {
  staan: 0.004,
  tavily: 0.008 / 1.1537,
};

/** The host's relay for searches, when this household is told to use it and
 *  has what it takes to be known there; null otherwise. */
export function webSearchRelay(): { url: string; token: string } | null {
  if (process.env.MAURICE_WEB_SEARCH_VIA_RELAY !== "1") return null;
  const base = (process.env.MAURICE_METADATA_RELAY_URL ?? "").trim().replace(/\/+$/, "");
  const token = (process.env.MAURICE_METADATA_RELAY_TOKEN ?? "").trim();
  if (!/^https:\/\//.test(base) || !token) return null;
  return { url: `${base}/v1/staan/v2/search/web`, token };
}

/** The provider this household searches with, or null when it has neither a
 *  key nor a relay. Through the relay it is Staan that answers. */
export function webSearchProvider(): WebSearchProvider | null {
  if (process.env.STAAN_API_KEY) return "staan";
  if (process.env.TAVILY_API_KEY) return "tavily";
  if (webSearchRelay()) return "staan";
  return null;
}

export function hasWebSearch(): boolean {
  return webSearchProvider() !== null;
}

/** Staan indexes three markets. A member's locale picks one; anyone else
 *  searches the English one, the widest. */
export function staanMarket(locale?: string | null): string {
  const lang = (locale || "").toLowerCase().slice(0, 2);
  if (lang === "fr") return "fr-fr";
  if (lang === "de") return "de-de";
  return "en-us";
}

const clampResults = (n: number | undefined) => Math.min(Math.max(n ?? 5, 1), 10);

/**
 * Run a web search. Returns the top sources, each with the passages that
 * answer the query, and a short synthesized answer when the provider writes
 * one. Throws on transport/HTTP failure so the caller can surface a tool
 * error back to the model.
 */
export async function webSearch(
  query: string,
  opts: { maxResults?: number; locale?: string | null } = {}
): Promise<WebSearchResponse> {
  const provider = webSearchProvider();
  if (!provider) throw new Error("Web search is not configured (STAAN_API_KEY)");
  return provider === "staan" ? staanSearch(query, opts) : tavilySearch(query, opts);
}

/** Staan refuses a query over 400 characters. */
const STAAN_MAX_QUERY = 400;
/** What one source may bring to the model: a page's passages run to 1,800
 *  characters each, and five sources of three would be a chapter. */
const STAAN_MAX_CONTENT = 1500;

async function staanSearch(
  query: string,
  opts: { maxResults?: number; locale?: string | null }
): Promise<WebSearchResponse> {
  // With a key of its own, straight to Staan; without one, the same request to
  // the host's relay, under the household's token. The relay is sent what
  // Staan would have been sent, and nothing that says which member asked.
  const relay = process.env.STAAN_API_KEY ? null : webSearchRelay();
  const resp = await fetch(relay ? relay.url : "https://api.staan.ai/v2/search/web", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${relay ? relay.token : process.env.STAAN_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      q: query.slice(0, STAAN_MAX_QUERY),
      market: staanMarket(opts.locale),
      // The passages of each page that answer the query, reranked: what the
      // model reads instead of an answer written by someone else.
      extra_snippets: true,
      max_snippets: 2,
      min_score: 0.2,
    }),
    // Their advice with passages on: pages are fetched on the way.
    signal: AbortSignal.timeout(10_000),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Staan ${resp.status}: ${body.slice(0, 200)}`);
  }

  const data = (await resp.json()) as any;
  // Ten come back, always, the ones with passages first.
  const results = ((data?.web?.results as any[]) || []).slice(0, clampResults(opts.maxResults)).map((r) => {
    const passages = ((r.extra_snippets as any[]) || [])
      .map((s) => (typeof s?.chunk === "string" ? s.chunk.trim() : ""))
      .filter(Boolean);
    // A page that could not be fetched has no passage: the engine's own
    // preview stands in.
    const content = (passages.length ? passages.join("\n…\n") : r.snippet || "").slice(0, STAAN_MAX_CONTENT);
    return { title: r.title || "", url: r.url || "", content };
  });
  return { results, provider: "staan", costEur: PRICE_EUR.staan };
}

async function tavilySearch(
  query: string,
  opts: { maxResults?: number }
): Promise<WebSearchResponse> {
  const resp = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: process.env.TAVILY_API_KEY,
      query,
      search_depth: "basic",
      include_answer: true,
      max_results: clampResults(opts.maxResults),
    }),
  });

  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Tavily ${resp.status}: ${body.slice(0, 200)}`);
  }

  const data = (await resp.json()) as any;
  return {
    answer: data.answer || undefined,
    results: (data.results || []).map((r: any) => ({
      title: r.title || "",
      url: r.url || "",
      content: r.content || "",
    })),
    provider: "tavily",
    costEur: PRICE_EUR.tavily,
  };
}

/**
 * Format a search response as plain text for a tool_result block.
 */
export function formatWebSearch(res: WebSearchResponse): string {
  const parts: string[] = [];
  if (res.answer) parts.push(`Answer: ${res.answer}`);
  if (res.results.length) {
    parts.push(
      "Sources:\n" +
        res.results
          .map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${r.content}`)
          .join("\n\n")
    );
  }
  return parts.length ? wrapThirdParty(parts.join("\n\n"), "WEB SEARCH RESULTS") : "No results found.";
}
