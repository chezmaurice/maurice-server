// A hosted household changes the provider it thinks with.
//
// The keys are its host's: a household cannot give itself another provider, it
// asks. The host is where its account is kept (MAURICE_STORE_URL), which knows
// it by the token it also shows the host's relay
// (MAURICE_METADATA_RELAY_TOKEN). The host answers 202, then writes the new
// provider's key and models into this household's database and takes the
// former provider's key away; nothing is restarted. This file asks, then
// watches the default model until its provider is the one asked for, and
// brings the pins nobody chose in line with it (ancillary.ts advises the
// provider of the default model first).
//
// A household that runs on its own machine has no host to ask: it sets its
// keys in its console, and `hostedProviderChange()` is null.
//
// One kind of provider does not go through the host: those the admin brings
// their own key for (host.ts, OWN_KEY_PROVIDERS). The app gives the key to this
// household and to nobody else; it is tried, then written here, and what it
// pays for stays out of the host's allowance. The host is not told: it still
// has the household on the provider it had, whose key stays in place, and
// coming back to that one is done here too.

import db from "../db";
import { hostedProviderChange, isOwnKeyProvider, type OwnKeyProvider } from "./host";
import { configuredProviders, getModel, householdDefaultModel } from "./models";
import { refreshAutoPins } from "./ancillary";

/** The providers a host offers, in the order they are shown: alphabetical, none ahead. */
export const HOSTED_PROVIDERS = ["lyceum", "mistral", "scaleway"] as const;
export type HostedProvider = (typeof HOSTED_PROVIDERS)[number];

export function isHostedProvider(v: unknown): v is HostedProvider {
  return typeof v === "string" && (HOSTED_PROVIDERS as readonly string[]).includes(v);
}

export { hostedProviderChange };

/** The provider of the household's default model. */
export function currentProvider(): string | null {
  return getModel(householdDefaultModel())?.provider ?? null;
}

/**
 * The provider this household can actually think with: the default model's,
 * when the household holds its key. Null on a household that was just made
 * (docs/entry-by-mail.md): nothing is chosen for anyone, and the default
 * model then names a provider nobody gave a key for.
 */
export function chosenProvider(): string | null {
  const p = currentProvider();
  return p && configuredProviders().has(p) ? p : null;
}

/** A hosted household whose owner has not chosen yet: Maurice answers nobody
 *  until they have. A household on its own machine sets its keys in its
 *  console and is never asked. */
export function providerToChoose(): boolean {
  return hostedProviderChange() !== null && chosenProvider() === null;
}

// One change at a time. It lives in memory: a restart in the middle loses the
// watch, not the change, and a start refreshes the pins anyway.
let pending: { provider: HostedProvider; since: number; timer: ReturnType<typeof setInterval> } | null = null;

const WATCH_EVERY_MS = 2_000;
const WATCH_FOR_MS = 3 * 60_000;

/** The provider being moved to, while the host has not finished. */
export function pendingProvider(): HostedProvider | null {
  settle();
  dropOwnKeyLeftBehind();
  return pending?.provider ?? null;
}

/** Close the watch when the change has arrived, or when it has taken too long. */
function settle(): void {
  if (!pending) return;
  if (chosenProvider() === pending.provider) {
    clearInterval(pending.timer);
    const provider = pending.provider;
    pending = null;
    forgetOwnKeys();
    const moved = refreshAutoPins();
    console.log(`[provider] this household now thinks with ${provider}` + (moved.length ? `; pins moved: ${moved.join(", ")}` : ""));
  } else if (Date.now() - pending.since > WATCH_FOR_MS) {
    clearInterval(pending.timer);
    console.warn(`[provider] the change to ${pending.provider} did not arrive; the household stays on ${currentProvider()}`);
    pending = null;
  }
}

export type ProviderChangeResult =
  | { status: "unchanged" | "pending"; provider: HostedProvider }
  | { status: "refused"; code: "not_hosted" | "busy" | "too_many" | "unavailable" | "host_error"; http: number };

/** Ask the host for another provider. */
export async function requestProviderChange(provider: HostedProvider): Promise<ProviderChangeResult> {
  const host = hostedProviderChange();
  if (!host) return { status: "refused", code: "not_hosted", http: 409 };
  settle();
  dropOwnKeyLeftBehind();
  if (pending) return pending.provider === provider ? { status: "pending", provider } : { status: "refused", code: "busy", http: 409 };
  if (chosenProvider() === provider) return { status: "unchanged", provider };
  if (backFromOwnKey(provider)) return { status: "unchanged", provider };

  let res: Response;
  try {
    res = await fetch(host.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${host.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { status: "refused", code: "host_error", http: 502 };
  }
  if (res.status === 200 && chosenProvider() === provider) return { status: "unchanged", provider };
  if (res.status === 409) return { status: "refused", code: "busy", http: 409 };
  if (res.status === 429) return { status: "refused", code: "too_many", http: 429 };
  if (res.status === 503) return { status: "refused", code: "unavailable", http: 503 };
  if (res.status !== 200 && res.status !== 202) {
    console.warn(`[provider] the host answered ${res.status} to a change to ${provider}`);
    return { status: "refused", code: "host_error", http: 502 };
  }
  const timer = setInterval(settle, WATCH_EVERY_MS);
  (timer as any).unref?.();
  pending = { provider, since: Date.now(), timer };
  return { status: "pending", provider };
}

// ── On the admin's own key ──────────────────────────────────────────────────

const OWN_KEY_SETUP: Record<OwnKeyProvider, { column: string; model: string; small: string; models: string }> = {
  "inference-coop": {
    column: "inference_coop_api_key",
    model: "greenpt/deepseek-v4.1-flash",
    small: "greenpt/deepseek-v4.1-flash",
    models: "https://gateway.inference.coop/v1/models",
  },
};

export type OwnKeyResult =
  | { status: "done"; provider: OwnKeyProvider }
  | { status: "refused"; code: "not_hosted" | "busy" | "key_missing" | "key_refused" | "key_unchecked"; http: number };

/** Does the provider accept this key, and serve the model we would think with? */
async function tryKey(provider: OwnKeyProvider, key: string): Promise<"ok" | "key_refused" | "key_unchecked"> {
  const setup = OWN_KEY_SETUP[provider];
  try {
    const res = await fetch(setup.models, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
    if (res.status === 401 || res.status === 403) return "key_refused";
    if (!res.ok) return "key_unchecked";
    const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
    if (!Array.isArray(body?.data)) return "key_unchecked";
    if (body.data.some((m) => m?.id === setup.model)) return "ok";
    console.warn(`[provider] a key for ${provider} does not open ${setup.model}`);
    return "key_refused";
  } catch {
    return "key_unchecked";
  }
}

/** Think with a provider on the admin's own key, or replace that key. */
export async function useOwnKey(provider: OwnKeyProvider, given: unknown): Promise<OwnKeyResult> {
  if (!hostedProviderChange()) return { status: "refused", code: "not_hosted", http: 409 };
  settle();
  if (pending) return { status: "refused", code: "busy", http: 409 };
  const key = typeof given === "string" ? given.trim() : "";
  if (!key) return { status: "refused", code: "key_missing", http: 400 };
  // Anything a header cannot carry is no key.
  if (!/^[\x21-\x7e]{8,400}$/.test(key)) return { status: "refused", code: "key_refused", http: 422 };
  const tried = await tryKey(provider, key);
  if (tried !== "ok") return { status: "refused", code: tried, http: tried === "key_refused" ? 422 : 502 };
  // The host may have been asked for another provider while the key was tried.
  if (pending) return { status: "refused", code: "busy", http: 409 };

  const setup = OWN_KEY_SETUP[provider];
  const from = chosenProvider();
  if (from === provider) {
    db.run(`UPDATE households SET ${setup.column} = ? WHERE id = 'default'`, [key]);
    return { status: "done", provider };
  }
  const was = db.query(`SELECT default_model, ancillary_model FROM households WHERE id = 'default'`).get() as
    { default_model: string | null; ancillary_model: string | null };
  db.run(
    `UPDATE households SET ${setup.column} = ?, default_model = ?, ancillary_model = ?, provider_before_own_key = ? WHERE id = 'default'`,
    [key, setup.model, setup.small, isHostedProvider(from) ? JSON.stringify({ provider: from, ...was }) : null],
  );
  const moved = refreshAutoPins();
  console.log(`[provider] this household now thinks with ${provider}, on its own key` + (moved.length ? `; pins moved: ${moved.join(", ")}` : ""));
  return { status: "done", provider };
}

/** Back to the provider the host still has this household on, whose key never
 *  left: the models it had, and the admin's own key taken away. */
function backFromOwnKey(to: HostedProvider): boolean {
  const row = db.query(`SELECT provider_before_own_key AS was FROM households WHERE id = 'default'`).get() as { was: string | null } | null;
  if (!row?.was || !configuredProviders().has(to)) return false;
  let was: { provider?: string; default_model?: string; ancillary_model?: string | null };
  try { was = JSON.parse(row.was); } catch { return false; }
  if (was.provider !== to || !was.default_model || getModel(was.default_model)?.provider !== to) return false;
  db.run(`UPDATE households SET default_model = ?, ancillary_model = ? WHERE id = 'default'`, [was.default_model, was.ancillary_model ?? null]);
  forgetOwnKeys();
  const moved = refreshAutoPins();
  console.log(`[provider] this household is back with ${to}` + (moved.length ? `; pins moved: ${moved.join(", ")}` : ""));
  return true;
}

/** A provider left behind keeps no key here, the admin's no more than the host's. */
function forgetOwnKeys(): void {
  const sets = Object.values(OWN_KEY_SETUP).map((s) => `${s.column} = NULL`).join(", ");
  db.run(`UPDATE households SET ${sets}, provider_before_own_key = NULL WHERE id = 'default'`);
}

/**
 * The admin's own key goes when the household no longer thinks with it, however
 * it came to that: another default model chosen in the settings, or the host's
 * change arriving while this server was down and nobody watched. Asked at
 * start, every minute, and after the settings are changed. A household on its
 * own machine keeps the keys its console holds.
 */
export function dropOwnKeyLeftBehind(): boolean {
  if (!hostedProviderChange()) return false;
  const row = db.query(`SELECT * FROM households WHERE id = 'default'`).get() as Record<string, string | null> | null;
  const now = currentProvider();
  if (!row || !now || isOwnKeyProvider(now)) return false;
  if (!row.provider_before_own_key && !Object.values(OWN_KEY_SETUP).some((s) => row[s.column])) return false;
  // The small model may still be the one the key paid for.
  if (row.ancillary_model && isOwnKeyProvider(getModel(row.ancillary_model)?.provider)) {
    let was: { provider?: string; ancillary_model?: string | null } = {};
    try { was = JSON.parse(row.provider_before_own_key ?? "{}") ?? {}; } catch {}
    db.run(`UPDATE households SET ancillary_model = ? WHERE id = 'default'`, [was.provider === now && was.ancillary_model ? was.ancillary_model : row.default_model ?? null]);
  }
  forgetOwnKeys();
  const moved = refreshAutoPins();
  console.log(`[provider] the admin's own key is gone: this household thinks with ${now}` + (moved.length ? `; pins moved: ${moved.join(", ")}` : ""));
  return true;
}

/** For tests: forget a watch in progress. */
export function resetProviderChange(): void {
  if (pending) clearInterval(pending.timer);
  pending = null;
}
