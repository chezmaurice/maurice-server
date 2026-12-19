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

import { configuredProviders, getModel, householdDefaultModel } from "./models";
import { refreshAutoPins } from "./ancillary";

/** The providers a host offers, in the order they are shown: alphabetical, none ahead. */
export const HOSTED_PROVIDERS = ["lyceum", "mistral", "scaleway"] as const;
export type HostedProvider = (typeof HOSTED_PROVIDERS)[number];

export function isHostedProvider(v: unknown): v is HostedProvider {
  return typeof v === "string" && (HOSTED_PROVIDERS as readonly string[]).includes(v);
}

/** Where to ask, or null when this household has no host. */
export function hostedProviderChange(): { url: string; token: string } | null {
  const base = (process.env.MAURICE_STORE_URL ?? "").trim().replace(/\/+$/, "");
  const token = (process.env.MAURICE_METADATA_RELAY_TOKEN ?? "").trim();
  if (!/^https:\/\//.test(base) || !token) return null;
  return { url: `${base}/api/household/provider`, token };
}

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
  return pending?.provider ?? null;
}

/** Close the watch when the change has arrived, or when it has taken too long. */
function settle(): void {
  if (!pending) return;
  if (chosenProvider() === pending.provider) {
    clearInterval(pending.timer);
    const provider = pending.provider;
    pending = null;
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
  if (pending) return pending.provider === provider ? { status: "pending", provider } : { status: "refused", code: "busy", http: 409 };
  if (chosenProvider() === provider) return { status: "unchanged", provider };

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

/** For tests: forget a watch in progress. */
export function resetProviderChange(): void {
  if (pending) clearInterval(pending.timer);
  pending = null;
}
