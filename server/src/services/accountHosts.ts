// Where an account a member connects may point.
//
// A member gives the address of their contacts server, or the host of their
// mailbox, and the server then calls it — with the member's password. Left
// free, that address is a way to make the server knock on what only it can
// reach: its own loopback, the home network, the host's metadata service; to
// learn which ports answer there; and, through a redirect, to hand the
// password to a third host.
//
// So an account's host is a public one. A household that really has a server
// of its own on the home network, or a mail bridge on the machine itself,
// says so once, as its operator: `MAURICE_PRIVATE_ACCOUNT_HOSTS`, a
// comma-separated list of host names or addresses that may be private.
import { assertPublicHttpUrl } from "../../data-api/services/articleExtract";

export class AccountHostError extends Error {
  constructor() { super("that address is not one this household may call"); }
}

/** The hosts the operator allowed to be private. Read when asked. */
function allowedPrivateHosts(): Set<string> {
  return new Set(
    (process.env.MAURICE_PRIVATE_ACCOUNT_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
  );
}

export function privateHostAllowed(host: string): boolean {
  return allowedPrivateHosts().has(host.replace(/^\[|\]$/g, "").toLowerCase());
}

/** Refuses (AccountHostError) a web address whose host is not public, unless
 *  the operator allowed that host. Says nothing of why: what resolved, what
 *  answered and what did not are the caller's to keep. */
export async function assertAccountUrl(raw: string): Promise<void> {
  let host: string;
  try { host = new URL(raw).hostname; } catch { throw new AccountHostError(); }
  if (privateHostAllowed(host)) return;
  try { await assertPublicHttpUrl(raw); } catch { throw new AccountHostError(); }
}

/** The same for a bare host (a mail server). */
export async function assertAccountHost(host: string): Promise<void> {
  if (!/^[a-z0-9.:\[\]-]{1,255}$/i.test(host)) throw new AccountHostError();
  await assertAccountUrl(`https://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}/`);
}

/**
 * Do two hosts belong to the same site — the same registrable name? Used to
 * decide whether a login may follow a redirect. Without the public-suffix
 * list this is a rule of thumb, kept on the closed side: the last two labels,
 * or three when the last two look like a country's second level (`co.uk`).
 */
export function sameSite(a: string, b: string): boolean {
  const site = (h: string) => {
    const labels = h.toLowerCase().replace(/\.$/, "").split(".");
    if (labels.length <= 2) return labels.join(".");
    const [sld, tld] = labels.slice(-2);
    const take = tld!.length === 2 && sld!.length <= 3 ? 3 : 2;
    return labels.slice(-take).join(".");
  };
  if (a.toLowerCase() === b.toLowerCase()) return true;
  // An address is only ever itself.
  if (/^[\d.]+$/.test(a) || a.includes(":") || /^[\d.]+$/.test(b) || b.includes(":")) return false;
  return site(a) === site(b) && site(a).includes(".");
}
