import db from "../db";
import { sweepLiveSockets } from "./roomBus";
import type { ApiTokenScope } from "../middleware/auth";

/**
 * Said by whoever just ended sessions. What stood on them goes with them: the
 * live sockets opened with them (services/liveSockets.ts), and the devices
 * that registered for notifications under them — a device signed out, or
 * closed from another, is not sent the member's messages any more.
 */
function sessionsEnded(): void {
  db.run(`DELETE FROM device_tokens WHERE session IS NOT NULL AND session NOT IN (SELECT id FROM sessions)`);
  sweepLiveSockets();
}

// ── Activity throttling (avoid unnecessary writes) ──────────────

const ACTIVITY_THROTTLE_MS = 5 * 60 * 1000; // 5 minutes
const lastSessionTouch = new Map<string, number>();
const lastUserTouch = new Map<string, number>();

// ── What the database keeps of a session ────────────────────────
// A session token is a secret the device holds; the database keeps its
// SHA-256, under a prefix that tells a kept key from a token. Whoever reads
// maurice.db — a backup, a copy of the volume — finds no session to use.
// (26 November 2026; until then `sessions.id` was the token itself.)

const KEY_PREFIX = "s256:";

/** The key a session token is kept under. */
export function sessionKey(token: string): string {
  return KEY_PREFIX + new Bun.CryptoHasher("sha256").update(token).digest("hex");
}

/** Rows written before the change — by an earlier version, or poured in with
 *  a household's database — are rekeyed once, in place: the devices holding
 *  those tokens stay signed in. Returns how many were. */
export function rekeySessions(): number {
  const rows = db.query(`SELECT id FROM sessions WHERE id NOT LIKE '${KEY_PREFIX}%'`).all() as { id: string }[];
  if (!rows.length) return 0;
  db.transaction(() => {
    for (const { id } of rows) db.run(`UPDATE OR REPLACE sessions SET id = ? WHERE id = ?`, [sessionKey(id), id]);
  })();
  return rows.length;
}
{
  const n = rekeySessions();
  if (n) console.log(`[auth] ${n} session(s) rekeyed: the database no longer holds their tokens`);
}

function touchSessionActivity(token: string): void {
  const now = Date.now();
  const last = lastSessionTouch.get(token) ?? 0;
  if (now - last < ACTIVITY_THROTTLE_MS) return;
  lastSessionTouch.set(token, now);
  db.run(
    `UPDATE sessions SET last_used_at = datetime('now') WHERE id = ?`,
    [sessionKey(token)]
  );
}

export function touchUserActivityThrottled(userId: string): void {
  const now = Date.now();
  const last = lastUserTouch.get(userId) ?? 0;
  if (now - last < ACTIVITY_THROTTLE_MS) return;
  lastUserTouch.set(userId, now);
  db.run(
    `UPDATE users SET last_active_at = datetime('now') WHERE id = ?`,
    [userId]
  );
}

// ── Password hashing ────────────────────────────────────────────

export async function hashPassword(plain: string): Promise<string> {
  return await Bun.password.hash(plain, { algorithm: "bcrypt", cost: 10 });
}

export async function verifyPassword(
  plain: string,
  hash: string
): Promise<boolean> {
  return await Bun.password.verify(plain, hash);
}

// ── PIN hashing (same mechanism, shorter input) ─────────────────

export async function hashPin(pin: string): Promise<string> {
  return await Bun.password.hash(pin, { algorithm: "bcrypt", cost: 10 });
}

export async function verifyPin(
  pin: string,
  hash: string
): Promise<boolean> {
  return await Bun.password.verify(pin, hash);
}

// ── Invite codes (device enrollment) ────────────────────────────
// A short, human-friendly code an admin hands to a member so they can enroll a
// new device without the admin password. Good for one device, one per member.

// Unambiguous alphabet (no I/O/0/1) for codes read aloud or texted.
const INVITE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateInviteCode(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => INVITE_ALPHABET[b % INVITE_ALPHABET.length]).join("");
}

/** A code free in every invitation table — a code means one thing. */
export function freshInviteCode(): string {
  const taken = (c: string) =>
    db.query(`SELECT 1 FROM invite_codes WHERE code = ?`).get(c) ||
    db.query(`SELECT 1 FROM household_invites WHERE code = ?`).get(c) ||
    db.query(`SELECT 1 FROM device_link_codes WHERE code = ?`).get(c);
  let code = generateInviteCode();
  while (taken(code)) code = generateInviteCode();
  return code;
}

/** Canonicalize user input: uppercase, drop everything but A–Z/2–9. */
export function normalizeInviteCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Display form: GROUP-GROUP. */
export function formatInviteCode(code: string): string {
  return code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
}

/** `why`: what the admin said when making it — asked for by the member, or
 *  the admin's own way into the account, with the reason. It travels with the
 *  code to the line its use leaves (services/accountEvents.ts). */
export function createInviteCode(
  userId: string,
  days = 7,
  why: { purpose?: "member_request" | "admin_entry" | null; reason?: string | null } = {},
): { code: string; expiresAt: string } {
  db.run(`DELETE FROM invite_codes WHERE user_id = ?`, [userId]); // one active code per member
  const code = freshInviteCode();
  const expiresAt = new Date(Date.now() + days * 86400000).toISOString();
  db.run(`INSERT INTO invite_codes (code, user_id, expires_at, purpose, reason) VALUES (?, ?, ?, ?, ?)`,
    [code, userId, expiresAt, why.purpose ?? null, why.reason ?? null]);
  return { code, expiresAt };
}

/** Redeem a code → the member id and what the admin said when making it, or
 *  null if unknown, expired or spent. A code lets one device in: the first
 *  redemption spends it and remembers the device; that same device may redeem
 *  it again within the window (the companion app on the same phone), nobody
 *  else. A first redemption that names no device spends it for good. The one
 *  exception is a code the operator marked for several devices
 *  (setInviteCodeSeveralDevices): it stays good until its date. */
export function redeemInviteCode(
  raw: string,
  deviceId?: string | null,
): { userId: string; purpose: "member_request" | "admin_entry" | null; reason: string | null } | null {
  const code = normalizeInviteCode(raw);
  const device = typeof deviceId === "string" && deviceId ? deviceId : null;
  const row = db.query(`SELECT user_id, expires_at, purpose, reason, used_at, device_id, several_devices FROM invite_codes WHERE code = ?`).get(code) as
    | { user_id: string; expires_at: string; purpose: string | null; reason: string | null; used_at: string | null; device_id: string | null; several_devices: number }
    | undefined;
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) return null;
  if (row.several_devices) {
    // Kept open by the operator: nothing is spent.
  } else if (row.used_at) {
    if (!device || row.device_id !== device) return null;
  } else {
    // Spent only if still unspent: of two devices racing, one gets in.
    const spent = db.run(
      `UPDATE invite_codes SET used_at = datetime('now'), device_id = ? WHERE code = ? AND used_at IS NULL`,
      [device, code],
    );
    if (spent.changes !== 1) return null;
  }
  const purpose = row.purpose === "member_request" || row.purpose === "admin_entry" ? row.purpose : null;
  return { userId: row.user_id, purpose, reason: row.reason };
}

/** The operator keeps a member's current code open to several devices, or
 *  closes it again. False when the member has no code. Never called by a
 *  route: a code made in the console or the app lets one device in. */
export function setInviteCodeSeveralDevices(userId: string, on: boolean): boolean {
  return db.run(`UPDATE invite_codes SET several_devices = ? WHERE user_id = ?`, [on ? 1 : 0, userId]).changes > 0;
}

/** The member's code still waiting for its device — not one already spent. */
export function getInviteForUser(userId: string): { code: string; expires_at: string } | null {
  const row = db.query(`SELECT code, expires_at FROM invite_codes WHERE user_id = ? AND (used_at IS NULL OR several_devices = 1)`).get(userId) as
    | { code: string; expires_at: string }
    | undefined;
  if (!row || new Date(row.expires_at).getTime() < Date.now()) return null;
  return row;
}

export function revokeInvite(userId: string): void {
  db.run(`DELETE FROM invite_codes WHERE user_id = ?`, [userId]);
}

/** A code for a member's own new device: single use, a few minutes. Making
 *  one withdraws the member's earlier unused ones. */
export function createDeviceLinkCode(userId: string, minutes = 10): { code: string; expiresAt: string } {
  db.run(`DELETE FROM device_link_codes WHERE user_id = ? AND used_at IS NULL`, [userId]);
  const code = freshInviteCode();
  const expiresAt = new Date(Date.now() + minutes * 60000).toISOString();
  db.run(`INSERT INTO device_link_codes (code, user_id, expires_at) VALUES (?, ?, ?)`, [code, userId, expiresAt]);
  return { code, expiresAt };
}

/** Use a member's own device code → the member id, or null if unknown,
 *  expired or already used. Taken in one statement: of two devices scanning
 *  the same code, one gets in. */
export function redeemDeviceLinkCode(raw: string): { userId: string } | null {
  const row = db
    .query(
      `UPDATE device_link_codes SET used_at = datetime('now')
       WHERE code = ? AND used_at IS NULL AND expires_at > ? RETURNING user_id`,
    )
    .get(normalizeInviteCode(raw), new Date().toISOString()) as { user_id: string } | null;
  return row ? { userId: row.user_id } : null;
}

/** Where a member's own device code is, for the sheet that shows it:
 *  "used" once the new device got in, "expired" past its ten minutes or once
 *  a newer code replaced it, else "pending". Another member's code reads as
 *  expired. */
export function deviceLinkCodeState(userId: string, raw: string): "pending" | "used" | "expired" {
  const row = db
    .query(`SELECT expires_at, used_at FROM device_link_codes WHERE code = ? AND user_id = ?`)
    .get(normalizeInviteCode(raw), userId) as { expires_at: string; used_at: string | null } | null;
  if (!row) return "expired";
  if (row.used_at) return "used";
  return row.expires_at > new Date().toISOString() ? "pending" : "expired";
}

// ── Session tokens ──────────────────────────────────────────────

function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createSession(
  userId: string,
  deviceId?: string
): { token: string; expiresAt: string | null } {
  const token = generateToken();
  const expiresAt = null; // no fixed date: a session ends when revoked or left unused (SESSION_IDLE_DAYS)

  db.run(
    `INSERT INTO sessions (id, user_id, device_id, last_used_at)
     VALUES (?, ?, ?, datetime('now'))`,
    [sessionKey(token), userId, deviceId ?? null]
  );

  return { token, expiresAt };
}

/**
 * A session nobody has used for this long is closed: the phone left in a
 * drawer, sold or lost stops being a way in without anyone having to think of
 * it. A device in use never gets there — every request moves the date.
 */
export const SESSION_IDLE_DAYS = 90;
/**
 * The shorter limit, for a sign-in that named no device and served its first
 * day only: a script's, a browser link's, an app removed before it said what
 * it runs on. The apps name their install at every sign-in, so a member's
 * device is never one of these.
 */
export const SESSION_BRIEF_IDLE_DAYS = 30;
/** The SQL that says a session row is past its limit; `p` prefixes its columns ("s."). */
export const sessionIdleSql = (p = ""): string => {
  const last = `COALESCE(${p}last_used_at, ${p}created_at)`;
  return `(${last} < datetime('now', '-${SESSION_IDLE_DAYS} days')
    OR (${p}install_id IS NULL AND ${last} <= datetime(${p}created_at, '+1 day')
        AND ${last} < datetime('now', '-${SESSION_BRIEF_IDLE_DAYS} days')))`;
};
const IDLE = sessionIdleSql();
const IDLE_S = sessionIdleSql("s.");

/**
 * The session is used from this install: said when the app reports what it
 * runs on, so the member's list can name the device.
 */
export function nameSessionInstall(token: string, installId: string): void {
  db.run(`UPDATE sessions SET install_id = ? WHERE id = ?`, [installId, sessionKey(token)]);
}

/**
 * A session for a browser, opened by the app's link with the member's API
 * token (routes/web-login.ts). The browser keeps this session, never the
 * token: the token stays in the app and in the tools it was made for. The
 * session carries the token's scope — it reaches what the token reaches, no
 * more — ends when the token is revoked or replaced, and is listed and closed
 * with the member's other sessions.
 */
export function createBrowserSession(userId: string, apiTokenId: string): string {
  const token = generateToken();
  db.run(
    `INSERT INTO sessions (id, user_id, device_id, last_used_at, api_token_id)
     VALUES (?, ?, NULL, datetime('now'), ?)`,
    [sessionKey(token), userId, apiTokenId],
  );
  return token;
}

/** End the browser sessions an API token opened (the token was revoked). */
export function closeBrowserSessionsOf(apiTokenId: string): number {
  const n = db.run(`DELETE FROM sessions WHERE api_token_id = ?`, [apiTokenId]).changes;
  if (n) sessionsEnded();
  return n;
}

/** Delete the sessions idle past the limit. Returns how many. */
export function closeIdleSessions(): number {
  const n = db.run(`DELETE FROM sessions WHERE ${IDLE}`).changes;
  if (n) sessionsEnded();
  return n;
}

export function validateSession(
  token: string
): { userId: string; deviceId: string | null; scope: ApiTokenScope | null } | null {
  const row = db
    .query(
      `SELECT s.user_id, s.device_id, s.expires_at, s.api_token_id, t.scope AS token_scope, t.user_id AS token_user,
              ${IDLE_S} AS idle
       FROM sessions s LEFT JOIN api_tokens t ON t.id = s.api_token_id
       WHERE s.id = ?`
    )
    .get(sessionKey(token)) as any;

  if (!row) return null;

  // A browser session stands on the token that opened it: that token gone,
  // or one that never opened anything for a member, and it is gone too.
  const orphan = row.api_token_id != null &&
    (row.token_user !== row.user_id || (row.token_scope !== "mcp" && row.token_scope !== "full"));

  // Past its date, or left unused too long: gone.
  if (orphan || row.idle || (row.expires_at && new Date(row.expires_at) < new Date())) {
    db.run(`DELETE FROM sessions WHERE id = ?`, [sessionKey(token)]);
    sessionsEnded();
    return null;
  }

  // Touch last_used_at (throttled to once per 5 minutes)
  touchSessionActivity(token);

  return { userId: row.user_id, deviceId: row.device_id, scope: row.api_token_id != null ? row.token_scope : null };
}

export function revokeSession(token: string): void {
  db.run(`DELETE FROM sessions WHERE id = ?`, [sessionKey(token)]);
  sessionsEnded();
}

// ── A member's own sessions ─────────────────────────────────────
// What a member sees of the devices signed in as them, and closes: a phone
// lost or sold is signed out from another device, not by waiting.

export type OwnSession = {
  /** Names the session to close it; not a credential. */
  id: string;
  /** The install it is used from (member_devices.install_id), once the app said so. */
  install_id: string | null;
  /** Opened in a browser by the app's link (createBrowserSession). */
  browser: boolean;
  created_at: string;
  last_used_at: string | null;
  current: boolean;
};

const publicId = (key: string) => key.slice(KEY_PREFIX.length, KEY_PREFIX.length + 24);

/** The member's sessions, most recently used first. `currentToken` marks the one asking. */
export function listOwnSessions(userId: string, currentToken: string | null): OwnSession[] {
  const current = currentToken ? sessionKey(currentToken) : null;
  closeIdleSessions();
  const rows = db
    .query(`SELECT id, install_id, created_at, last_used_at, api_token_id FROM sessions WHERE user_id = ? ORDER BY COALESCE(last_used_at, created_at) DESC`)
    .all(userId) as { id: string; install_id: string | null; created_at: string; last_used_at: string | null; api_token_id: string | null }[];
  return rows.map((r) => ({ id: publicId(r.id), install_id: r.install_id || null, browser: r.api_token_id != null, created_at: r.created_at, last_used_at: r.last_used_at, current: r.id === current }));
}

/** Close one of the member's sessions by the id listOwnSessions gave. */
export function closeOwnSession(userId: string, id: string): boolean {
  if (!/^[0-9a-f]{24}$/.test(id)) return false;
  const res = db.run(`DELETE FROM sessions WHERE user_id = ? AND id LIKE ?`, [userId, `${KEY_PREFIX}${id}%`]);
  if (res.changes > 0) sessionsEnded();
  return res.changes > 0;
}

/** The terminals a member let in (services/terminals.ts) go with their other
 *  sessions: whoever is put out does not keep a way in. */
const endTerminals = (userId: string) => db.run(`DELETE FROM api_tokens WHERE user_id = ? AND scope = 'projects'`, [userId]);

/** Close every session of the member but the one asking, and their terminals. Returns how many sessions. */
export function closeOtherSessions(userId: string, currentToken: string): number {
  endTerminals(userId);
  const n = db.run(`DELETE FROM sessions WHERE user_id = ? AND id != ?`, [userId, sessionKey(currentToken)]).changes;
  if (n) sessionsEnded();
  return n;
}

/**
 * After someone else set or cleared a member's PIN — the administrator, at
 * the console: every device signed in as that member is out. A PIN is cleared
 * because it was forgotten or because someone else knew it, and the second
 * case must not leave that someone signed in. `keepToken` is the session doing
 * it, kept when it is the member's own (an administrator editing themselves).
 */
export function closeSessionsAfterPinReset(userId: string, keepToken?: string | null): number {
  const own = keepToken ? db.query(`SELECT 1 FROM sessions WHERE id = ? AND user_id = ?`).get(sessionKey(keepToken), userId) : null;
  if (own) return closeOtherSessions(userId, keepToken!);
  endTerminals(userId);
  const n = db.run(`DELETE FROM sessions WHERE user_id = ?`, [userId]).changes;
  if (n) sessionsEnded();
  return n;
}

export function revokeAllUserSessions(userId: string): void {
  endTerminals(userId);
  db.run(`DELETE FROM sessions WHERE user_id = ?`, [userId]);
  sessionsEnded();
}

// ── Device pairing ──────────────────────────────────────────────

export function createPairingToken(): {
  deviceId: string;
  pairingToken: string;
} {
  const deviceId = crypto.randomUUID();
  const pairingToken = generateToken();

  db.run(
    `INSERT INTO devices (id, pairing_token) VALUES (?, ?)`,
    [deviceId, pairingToken]
  );

  return { deviceId, pairingToken };
}

export function redeemPairingToken(
  pairingToken: string
): { deviceId: string } | null {
  const row = db
    .query(
      `SELECT id FROM devices WHERE pairing_token = ? AND paired_at IS NULL`
    )
    .get(pairingToken) as any;

  if (!row) return null;

  db.run(
    `UPDATE devices SET paired_at = datetime('now'), pairing_token = NULL WHERE id = ?`,
    [row.id]
  );

  return { deviceId: row.id };
}

// At start, the sessions left unused past the limit go: the database keeps no
// row for a device that will be refused anyway.
{
  const n = closeIdleSessions();
  if (n) console.log(`[auth] ${n} session(s) closed: left unused past the limit`);
}
