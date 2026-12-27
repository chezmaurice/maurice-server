// The host of this household, when it has one: the tower that keeps its
// account and pays its provider. Read from the environment on every call, and
// importing nothing, so that both the meter and the change of provider can ask.

/** Where a hosted household asks for another provider, or null on a household
 *  that runs on its own machine. */
export function hostedProviderChange(): { url: string; token: string } | null {
  const base = (process.env.MAURICE_STORE_URL ?? "").trim().replace(/\/+$/, "");
  const token = (process.env.MAURICE_METADATA_RELAY_TOKEN ?? "").trim();
  if (!/^https:\/\//.test(base) || !token) return null;
  return { url: `${base}/api/household/provider`, token };
}

/** The providers a hosted household may think with on a key its admin brings,
 *  the host having none of its own for them. */
export const OWN_KEY_PROVIDERS = ["inference-coop"] as const;
export type OwnKeyProvider = (typeof OWN_KEY_PROVIDERS)[number];

export function isOwnKeyProvider(v: unknown): v is OwnKeyProvider {
  return typeof v === "string" && (OWN_KEY_PROVIDERS as readonly string[]).includes(v);
}

/** Paid by the household itself, straight to the provider: outside the
 *  allowance its host counts. A household on its own machine pays for
 *  everything, and its meter keeps saying what each provider costs. */
export function paidOnOwnKey(provider: string | null | undefined): boolean {
  return isOwnKeyProvider(provider) && hostedProviderChange() !== null;
}
