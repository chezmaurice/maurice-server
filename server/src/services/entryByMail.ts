/**
 * Entering by mail, the household's side (docs/entry-by-mail.md).
 *
 * The tower attests that a mail address answered; this household decides who
 * comes in. An attestation is a compact JWS signed with Ed25519 by the tower,
 * for this household (`aud` is its identity key), for one use, for two
 * minutes, carrying a nonce this household handed out. Verifying it needs no
 * secret: the tower's public keys are built in, given by the operator, or
 * read once from the tower when an unknown `kid` turns up.
 */
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import db from "../db";
import { householdPublicKey } from "./householdKey";

export type EntryUse = "enter" | "pin" | "invite";
export type Attestation = { sub: string; use: EntryUse; jti: string; exp: number; nonce: string };

export const NONCE_MS = 5 * 60 * 1000;
/** Clocks differ: an attestation is taken this long before `iat` and after `exp`. */
const SKEW_S = 30;

/** An address as it is kept and compared: NFC, trimmed, lower case. */
export function normalizeAddress(raw: unknown): string {
  return String(raw ?? "").normalize("NFC").trim().toLowerCase();
}

/** Loose on purpose: whether mail arrives is what proves an address. */
export function looksLikeAddress(address: string): boolean {
  return address.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address);
}

/** What the tower names an address by: the app, the tower and a household compute the same value. */
export function addressFingerprint(address: string): string {
  return createHash("sha256").update(`maurice-address:v1\n${normalizeAddress(address)}`).digest("base64url");
}

/** The member whose address has this fingerprint. */
export function memberByFingerprint(fingerprint: string): { id: string; role: string; pin_hash: string | null } | null {
  const rows = db.query(`SELECT id, role, pin_hash, email FROM users WHERE email IS NOT NULL`).all() as
    { id: string; role: string; pin_hash: string | null; email: string }[];
  const hit = rows.find((r) => addressFingerprint(r.email) === fingerprint);
  return hit ? { id: hit.id, role: hit.role, pin_hash: hit.pin_hash } : null;
}

/** How many members the household has: alone, nobody is asked for a PIN.
 *  An object so a suite sharing its database with others can say. */
export const household = {
  members: (): number => (db.query(`SELECT COUNT(*) AS n FROM users`).get() as { n: number }).n,
};

// ── The tower's keys ────────────────────────────────────────────

/** Keys this server was built with: the tower's, as it serves them at
 *  /.well-known/maurice-attest.json. A later key is learned from there. */
const BUILT_IN: { kid: string; public: string }[] = [
  { kid: "20261219-43688c", public: "beIOAUxCThaclrTOF2Sn5I_NueTVBlKCmG_PHjqiF4Q" },
];

export function towerIssuer(): string {
  return (process.env.MAURICE_ATTEST_ISSUER ?? "https://account.chezmaurice.eu").trim().replace(/\/+$/, "");
}

function configuredKeys(): { kid: string; public: string }[] {
  try {
    const given = JSON.parse(process.env.MAURICE_ATTEST_KEYS ?? "[]");
    return Array.isArray(given) ? given.filter((k) => typeof k?.kid === "string" && typeof k?.public === "string") : [];
  } catch {
    return [];
  }
}

const KID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const lastAsked = new Map<string, number>();

async function towerKey(kid: string): Promise<string | null> {
  if (!KID_RE.test(kid)) return null;
  const known = [...configuredKeys(), ...BUILT_IN].find((k) => k.kid === kid)?.public
    ?? (db.query(`SELECT public FROM entry_tower_keys WHERE kid = ?`).get(kid) as { public: string } | undefined)?.public;
  if (known) return known;
  // An unknown kid is asked of the tower, at most once a minute each: anyone
  // can send a made-up one.
  const now = Date.now();
  if (now - (lastAsked.get(kid) ?? 0) < 60_000) return null;
  if (lastAsked.size > 200) lastAsked.clear();
  lastAsked.set(kid, now);
  try {
    const res = await fetch(`${towerIssuer()}/.well-known/maurice-attest.json`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const doc = (await res.json()) as { keys?: { kid?: unknown; alg?: unknown; public?: unknown }[] };
    const key = (doc.keys ?? []).find((k) => k.kid === kid && typeof k.public === "string" && (k.alg ?? "EdDSA") === "EdDSA");
    if (!key) return null;
    db.run(`INSERT OR REPLACE INTO entry_tower_keys (kid, public) VALUES (?, ?)`, [kid, key.public as string]);
    return key.public as string;
  } catch {
    return null;
  }
}

// ── Nonces ──────────────────────────────────────────────────────

export function issueNonce(): string {
  const now = Date.now();
  db.run(`DELETE FROM entry_nonces WHERE made < ?`, [now - NONCE_MS]);
  db.run(`DELETE FROM entry_spent WHERE exp < ?`, [Math.floor(now / 1000) - SKEW_S]);
  const nonce = randomBytes(24).toString("base64url");
  db.run(`INSERT INTO entry_nonces (nonce, made) VALUES (?, ?)`, [nonce, now]);
  return nonce;
}

// ── Attestations ────────────────────────────────────────────────

const json = (part: string): any => {
  try { return JSON.parse(Buffer.from(part, "base64url").toString("utf8")); } catch { return null; }
};

/**
 * The claims of an attestation this household accepts, or null. Checking
 * spends nothing: an attestation that met a PIN question may come back with
 * the answer. `spendAttestation` is called when the session opens.
 */
export async function verifyAttestation(raw: unknown): Promise<Attestation | null> {
  if (typeof raw !== "string" || raw.length > 4096) return null;
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  const header = json(parts[0]);
  const claims = json(parts[1]);
  if (!header || !claims || header.alg !== "EdDSA" || typeof header.kid !== "string") return null;
  const key = await towerKey(header.kid);
  if (!key) return null;
  try {
    const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" });
    if (!verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), pub, Buffer.from(parts[2], "base64url"))) return null;
  } catch {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  const { iss, aud, sub, use, nonce, iat, exp, jti } = claims;
  if (iss !== towerIssuer() || aud !== householdPublicKey()) return null;
  if (typeof sub !== "string" || typeof jti !== "string" || typeof nonce !== "string") return null;
  if (use !== "enter" && use !== "pin" && use !== "invite") return null;
  if (typeof iat !== "number" || typeof exp !== "number") return null;
  // No longer than the contract says, whatever the tower wrote.
  if (exp - iat > 120 || iat > now + SKEW_S || exp < now - SKEW_S) return null;
  const ours = db.query(`SELECT made FROM entry_nonces WHERE nonce = ?`).get(nonce) as { made: number } | undefined;
  if (!ours || Date.now() - ours.made > NONCE_MS + 120_000) return null;
  if (db.query(`SELECT 1 FROM entry_spent WHERE jti = ?`).get(jti)) return null;
  return { sub, use, jti, exp, nonce };
}

/** False when another request spent it first: only one session per attestation. */
export function spendAttestation(a: Attestation): boolean {
  const done = db.run(`INSERT OR IGNORE INTO entry_spent (jti, exp) VALUES (?, ?)`, [a.jti, a.exp]).changes === 1;
  if (done) db.run(`DELETE FROM entry_nonces WHERE nonce = ?`, [a.nonce]);
  return done;
}
