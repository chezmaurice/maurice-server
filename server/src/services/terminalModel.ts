/**
 * The household's model, lent to a terminal (docs/terminal.md): what Maurice
 * CLI calls when the person working chose their Maurice's budget over a key of
 * their own. The provider's key stays here; the terminal has its own token.
 *
 * Coding reads far more than talking does, so this has a ceiling apart, within
 * the household's budget and never beyond it: nothing until the admin sets it,
 * and nothing at all on a free trial. A guest spends their own household's
 * budget, not this one's.
 *
 * It passes text on and keeps none of it. Only the fields named here go
 * through: one more could cost something, or make the provider fetch an address.
 */
import { createHash } from "node:crypto";
import db from "../db";
import { aiAllowed, providerInfo } from "./aiConsent";
import { verdict } from "./budget";
import { getHouseholdConfig, isOpenAIStyle, openaiStyleBaseUrl, openaiStyleKey } from "./claude";
import { t, userLocale } from "./i18n";
import { allowedModelIds, everyonesModel } from "./modelAccess";
import { configuredProviders, getModel, type Model } from "./models";
import { PROMPT_CACHE_KEY_PROVIDERS } from "./openaiChat";
import { newUsage, priceFactor, priceFor, priceListed } from "./pricing";
import { isUnmetered } from "./providerPlugins";
import { getUser } from "./users";

// ── What it may spend ───────────────────────────────────────────────────────

/** Anything a host writes for a household it pays the thinking of. Several,
 *  since a container may have been made before one of them was passed to it. */
const HOSTED = ["MAURICE_HOSTED", "MAURICE_TOWER", "MAURICE_STORE_ACCOUNT", "MAURICE_SPEND_CAP_USD", "MAURICE_PRICE_FACTOR"];
/** A hosted household is on a free trial until its host says somebody
 *  subscribed (MAURICE_PAID). Unsaid, it is a trial: the host's key is not lent
 *  by mistake. */
export const inForce = (): boolean => process.env.MAURICE_PAID?.trim() === "1" || !HOSTED.some((k) => process.env[k]?.trim());

/** Euros a month at the provider's price, or null: not opened. */
export function terminalBudget(): number | null {
  const eur = (db.query(`SELECT terminal_budget_eur AS eur FROM households WHERE id = 'default'`).get() as { eur: number | null } | null)?.eur;
  return typeof eur === "number" && Number.isFinite(eur) && eur > 0 ? eur : null;
}
export const setTerminalBudget = (eur: number | null): void => void db.run(`UPDATE households SET terminal_budget_eur = ? WHERE id = 'default'`, [eur]);
export const spentByTerminals = (): number =>
  (db.query(`SELECT sum(cost_usd + coalesce(own_key_eur, 0)) AS n FROM spend_ledger WHERE purpose = 'terminal' AND at >= datetime('now', 'start of month')`).get() as { n: number | null }).n ?? 0;

/** Calls under way, by member. Each may ask much, and is held in memory. */
const AT_ONCE = 6;
const under = new Map<string, number>();

export type Refusal = { code: "guest" | "trial" | "off" | "spent" | "budget" | "consent" | "no_model"; message: string };

/** The models a member's terminal may call, the household's own first. */
export function terminalModels(member: string): Model[] {
  const ready = configuredProviders(), first = everyonesModel();
  return allowedModelIds(member).map((id) => getModel(id)!)
    .filter((m) => m.tier === "cloud" && ready.has(m.provider) && isOpenAIStyle(m.provider) && priceFor(m.id) && m.ctx >= 32)
    .sort((a, b) => Number(b.id === first) - Number(a.id === first));
}

/** Why this member's terminal may not call now, or null. */
export function refusal(member: string, model?: Model, pending = 0): Refusal | null {
  const no = (code: "guest" | "trial" | "off" | "spent"): Refusal => ({ code, message: t(userLocale(member), `terminal.${code}`) });
  if (getUser(member)?.role === "guest") return no("guest");
  if (!inForce()) return no("trial");
  const ceiling = terminalBudget();
  if (ceiling === null) return no("off");
  const m = model ?? terminalModels(member)[0];
  if (!m) return { code: "no_model", message: "This household has no model a terminal can use." };
  if (!aiAllowed(member, m.provider)) return { code: "consent", message: t(userLocale(member), "chat.ai_consent_required", providerInfo(m.provider).name) };
  if (!(spentByTerminals() + pending < ceiling)) return no("spent");
  const v = verdict(m.provider, m.id, pending, member);
  return v.ok ? null : { code: "budget", message: v.reason ?? "" };
}

/** How much of its month is left, 0…1: a member never reads euros. */
export const share = (): number => { const c = terminalBudget(); return c === null ? 0 : Math.max(0, Math.min(1, 1 - spentByTerminals() / c)); };

// ── A call ──────────────────────────────────────────────────────────────────

const PASSED = ["tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "stop", "seed", "frequency_penalty", "presence_penalty", "reasoning_effort", "response_format"];
const SAID = ["role", "content", "name", "tool_calls", "tool_call_id", "reasoning_content", "reasoning"];
/** What Mistral answers 422 to. */
const NOT_MISTRAL = ["seed", "reasoning", "reasoning_content"];
/** What fetch says when nothing was asked of anyone (Bun's words). */
const NO_WORK = new Set(["ConnectionRefused", "FailedToOpenSocket", "UnexpectedRedirect", "ENOTFOUND", "ECONNREFUSED"]);
const MOST_OUT = 32_000, DRAIN_MS = 60_000;
/** Nothing heard from the provider for that long: it is given up. */
export const QUIET = { ms: 180_000 };

const pick = (o: any, keys: string[]) => Object.fromEntries(keys.filter((k) => Object.hasOwn(o, k)).map((k) => [k, o[k]]));
const isText = (c: unknown) => c == null || typeof c === "string" || (Array.isArray(c) && c.every((x) => x?.type === "text" && typeof x.text === "string"));

/** The body as the provider gets it, or what is wrong with it. */
export function cleaned(body: any, m: Pick<Model, "id" | "provider">): { body: any } | { error: string } {
  if (!Array.isArray(body?.messages) || !body.messages.length || !body.messages.every((x: any) => x && typeof x === "object" && isText(x.content))) return { error: "Only text goes through" };
  if (body.tools !== undefined && !(Array.isArray(body.tools) && body.tools.every((x: any) => x?.type === "function"))) return { error: "Unknown tool" };
  const mistral = m.provider === "mistral", said = mistral ? SAID.filter((k) => !NOT_MISTRAL.includes(k)) : SAID;
  const out: any = { ...pick(body, mistral ? PASSED.filter((k) => !NOT_MISTRAL.includes(k)) : PASSED), model: m.id, stream: body.stream === true,
    messages: body.messages.map((x: any) => { const y: any = pick(x, said); if (Array.isArray(y.content)) y.content = y.content.map((z: any) => ({ type: "text", text: z.text })); return y; }) };
  const wanted = Number(body.max_completion_tokens ?? body.max_tokens);
  out[m.provider === "openai" ? "max_completion_tokens" : "max_tokens"] = wanted >= 1 ? Math.min(Math.floor(wanted), MOST_OUT) : 16_000;
  if (out.stream) out.stream_options = { include_usage: true };
  // The start of a conversation names it: what was read once is read again at the reduced price.
  if (PROMPT_CACHE_KEY_PROVIDERS.has(m.provider)) out.prompt_cache_key = createHash("sha256").update(JSON.stringify(out.messages.slice(0, 2))).digest("hex").slice(0, 32);
  return { body: out };
}

/** In the ledger's euros, whoever's key it is on. */
function costOf(m: Model, u: any): number {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
  const cached = Math.min(n(u?.prompt_tokens_details?.cached_tokens), n(u?.prompt_tokens));
  const eur = priceListed({ ...newUsage(m.provider, m.id), rounds: 1, input: n(u?.prompt_tokens) - cached, cache_read: cached, output: n(u?.completion_tokens) }).cost!;
  // Shown, every amount is multiplied by the household's factor; the admin's own key has none.
  return isUnmetered(m.provider) ? eur / priceFactor() : eur;
}

const say = (status: number, code: string, message: string) => Response.json({ error: { message, code, type: "maurice" } }, { status });

/** One call. `read` gives its body, asked for only once the door is open;
 *  `gone`: the terminal hung up, which a stream not yet begun is never told otherwise. */
export async function callModel(member: string, read: () => Promise<any>, gone?: AbortSignal): Promise<Response> {
  const shut = refusal(member);
  if (shut) return refused(shut);
  const now = under.get(member) ?? 0;
  if (now >= AT_ONCE) return say(429, "busy", "Too many calls at once");
  under.set(member, now + 1);
  let over = false;
  const end = () => { if (over) return; over = true; const n = under.get(member)! - 1; if (n) under.set(member, n); else under.delete(member); };
  let r: Response | undefined;
  // `end` is called by the answer itself when it is a stream.
  try { r = await oneCall(member, await read(), end, gone); return r; }
  finally { if (!r || r.headers.get("Content-Type") !== "text/event-stream") end(); }
}

const refused = (x: Refusal) => say(x.code === "spent" || x.code === "budget" ? 402 : 403, x.code, x.message);

async function oneCall(member: string, asked: any, end: () => void, gone?: AbortSignal): Promise<Response> {
  const m = terminalModels(member).find((x) => x.id === asked?.model);
  if (!m) return say(404, "no_model", "This household does not offer that model");
  const c = cleaned(asked, m);
  if ("error" in c) return say(400, "refused", c.error);
  const sent = JSON.stringify(c.body);

  // The most it may cost is written in the ledger before the call, and put
  // right after it. So every ceiling sees the calls under way, and one cut
  // short, by a restart or a provider that never counts, is not free.
  const most = costOf(m, { prompt_tokens: Math.ceil(Buffer.byteLength(sent) / 2), completion_tokens: c.body.max_tokens ?? c.body.max_completion_tokens });
  const stop = refusal(member, m, most);
  if (stop) return refused(stop);
  const line = hold(m, most, member);
  let settled = false;
  /** Once per call. `u`: what the provider counted; null: it said nothing; false: it did no work. */
  const settle = (u: any) => {
    if (settled) return;
    settled = true; clearTimeout(quiet); end();
    if (u && !(u.prompt_tokens > 0)) u = null;   // a count of nothing is no count
    if (u !== null) putRight(line, u === false ? 0 : costOf(m, u));
  };

  const config = getHouseholdConfig(), ctrl = new AbortController(), name = providerInfo(m.provider).name;
  let quiet: ReturnType<typeof setTimeout> | undefined;
  const heard = () => { clearTimeout(quiet); if (!settled) quiet = setTimeout(() => ctrl.abort(), QUIET.ms); };
  heard();
  let r: Response;
  try {
    r = await fetch(`${openaiStyleBaseUrl(m.provider, config)}/chat/completions`, { method: "POST", body: sent, signal: ctrl.signal, redirect: "error",
      headers: { Authorization: `Bearer ${openaiStyleKey(m.provider, config)}`, "Content-Type": "application/json" } });
  } catch (e) {
    // Never reached, or answering with another address, it did no work. Silent
    // for too long, or cut, it may have.
    settle(NO_WORK.has((e as { code?: string }).code ?? "") ? false : null);
    return say(502, "provider", `${name} did not answer`);
  }
  if (!r.ok) {
    const said = await r.text().catch(() => "");
    settle(false);
    // What is wrong with the request is the terminal's to know (a conversation
    // too long); what is wrong with the key is not, and a 401 would read as its own.
    if (r.status === 400 || r.status === 413 || r.status === 422) return say(400, "provider", reasonIn(said) ?? `${name} refused the request`);
    console.error(`[terminal-model] ${m.provider} answered ${r.status}`);
    return say(r.status === 429 ? 429 : 502, "provider", `${name} answered ${r.status}`);
  }
  if (!c.body.stream) {
    try { const d = (await r.json()) as any; settle(d?.usage ?? null); return Response.json(d); }
    catch { settle(null); return say(502, "provider", "Unreadable answer"); }
  }

  const up = r.body!.getReader(), dec = new TextDecoder();
  let rest = "", usage: any = null;
  const readLine = (line: string) => { if (line.startsWith("data:") && line.includes('"usage"')) try { usage = JSON.parse(line.slice(5)).usage ?? usage; } catch {} };
  const take = (v: Uint8Array) => { heard(); rest += dec.decode(v, { stream: true }); const lines = rest.split("\n"); rest = lines.pop()!; lines.forEach(readLine); };
  // The terminal let go: the count comes at the very end, so the answer is
  // heard out for a minute, and its cost is the real one. Only the count of an
  // answer that came to its end is one: some providers give it as they go.
  let left = false;
  const hearOut = async () => {
    if (left || settled) return;
    left = true;
    const late = setTimeout(() => ctrl.abort(), DRAIN_MS);
    let whole = false;
    try { for (;;) { const { done, value } = await up.read(); if (done) { readLine(rest); whole = true; break; } take(value); } } catch {}
    clearTimeout(late); settle(whole ? usage : null);
  };
  gone?.addEventListener("abort", () => void hearOut());
  if (gone?.aborted) void hearOut();
  return new Response(new ReadableStream({
    async pull(out) {
      try {
        const { done, value } = await up.read();
        if (!done) take(value);
        if (left) return;
        if (done) { readLine(rest); settle(usage); return out.close(); }
        out.enqueue(value);
      } catch (e) { settle(null); out.error(e); }
    },
    cancel: hearOut,
  }), { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}

/** The provider's own sentence, and nothing else of what it answered. */
function reasonIn(said: string): string | null {
  try { const d = JSON.parse(said), e = d?.error?.message ?? d?.message ?? d?.error; return typeof e === "string" && e ? e.slice(0, 500) : null; } catch { return null; }
}

/** The line of a call under way, at the most it may cost; then at what it did.
 *  On a key of the admin's own the household is billed nothing, and the amount
 *  goes beside. */
function hold(m: Model, most: number, member: string): number {
  const own = isUnmetered(m.provider);
  return Number(db.run(`INSERT INTO spend_ledger (provider, model, cost_usd, own_key_eur, user_id, purpose) VALUES (?, ?, ?, ?, ?, 'terminal')`,
    [m.provider, m.id, own ? 0 : most, own ? most : null, member]).lastInsertRowid);
}
function putRight(line: number, eur: number): void {
  if (eur > 0) db.run(`UPDATE spend_ledger SET cost_usd = iif(own_key_eur IS NULL, ?1, 0), own_key_eur = iif(own_key_eur IS NULL, NULL, ?1) WHERE id = ?2 AND purpose = 'terminal'`, [eur, line]);
  else db.run(`DELETE FROM spend_ledger WHERE id = ? AND purpose = 'terminal'`, [line]);
}
