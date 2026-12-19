/**
 * What this household asks of the tower for entry by mail
 * (docs/entry-by-mail.md): record that it knows an address, have an
 * invitation mailed, forget an address, hear what became of an invitation.
 *
 * The household names itself with its identity key, not with a shared
 * secret: each request carries the public key, a date and an Ed25519
 * signature over the method, the path, the date and the body's hash. The
 * tower checks it against the key it pinned for this household.
 */
import { createHash } from "node:crypto";
import db from "../db";
import { householdPublicKey, householdSign } from "./householdKey";
import { towerIssuer } from "./entryByMail";

export type InvitationState = "sent" | "undeliverable" | "opened" | "expired";
type Refused = { ok: false; status: number; retry_after?: number };

/** A household that asked for none (`MAURICE_TOWER=off`) sends nothing. */
const off = (): boolean => (process.env.MAURICE_TOWER ?? "").trim().toLowerCase() === "off";

export function signedHeaders(method: string, path: string, body: string, date = new Date().toISOString()): Record<string, string> {
  const hash = createHash("sha256").update(body).digest("hex");
  return {
    "Maurice-Household": householdPublicKey(),
    "Maurice-Date": date,
    "Maurice-Signature": householdSign(`maurice-household-request:v1\n${method}\n${path}\n${date}\n${hash}`),
  };
}

async function ask(method: string, path: string, payload?: unknown, waitMs = 10_000): Promise<{ ok: true; data: any } | Refused> {
  if (off()) return { ok: false, status: 0 };
  const body = payload === undefined ? "" : JSON.stringify(payload);
  const full = `/api/household${path}`;
  try {
    const res = await fetch(`${towerIssuer()}${full}`, {
      method,
      headers: { ...signedHeaders(method, full, body), ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body || undefined,
      signal: AbortSignal.timeout(waitMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, status: res.status, ...(typeof data?.retry_after === "number" ? { retry_after: data.retry_after } : {}) };
    return { ok: true, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

/** The household knows this address; with `who`, the tower mails the invitation. */
export async function invite(
  email: string,
  lang: string,
  who?: { first_name: string; inviter_name: string },
): Promise<{ ok: true; id: string } | Refused> {
  const r = await ask("POST", "/addresses", { email, lang, ...(who ? { invite: who } : {}) });
  if (!r.ok) return r;
  return typeof r.data?.id === "string" ? { ok: true, id: r.data.id } : { ok: false, status: 502 };
}

/** The household no longer knows this address. */
export async function forgetAddress(fingerprint: string): Promise<boolean> {
  return (await ask("DELETE", `/addresses/${encodeURIComponent(fingerprint)}`)).ok;
}

const STATES = new Set(["sent", "undeliverable", "opened", "expired"]);

/**
 * Ask the tower about every invitation still pending: a member who has come
 * in has none. At most a few at a time, and not more than once in ten
 * seconds: the Members screen asks often.
 */
let refreshed = 0;
export async function refreshInvitations(): Promise<void> {
  db.run(`UPDATE users SET invitation_id = NULL, invitation_state = NULL WHERE invitation_id IS NOT NULL AND last_active_at IS NOT NULL`);
  if (off() || Date.now() - refreshed < 10_000) return;
  const pending = db.query(`SELECT id, invitation_id FROM users WHERE invitation_id IS NOT NULL AND invitation_state IN ('sent', 'opened') LIMIT 20`).all() as
    { id: string; invitation_id: string }[];
  if (!pending.length) return;
  refreshed = Date.now();
  await Promise.all(pending.map(async (p) => {
    // Short: the Members list waits on this, and yesterday's answer will do.
    const r = await ask("GET", `/addresses/${encodeURIComponent(p.invitation_id)}`, undefined, 3_000);
    if (r.ok && STATES.has(r.data?.state)) db.run(`UPDATE users SET invitation_state = ? WHERE id = ? AND invitation_id = ?`, [r.data.state, p.id, p.invitation_id]);
  }));
}

/** For suites. */
export function resetTowerClock(): void {
  refreshed = 0;
}
