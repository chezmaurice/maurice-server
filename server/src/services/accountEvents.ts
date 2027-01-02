/**
 * The register of interventions: what the admin, or the operator, did that
 * reached into a member's account — told to the member, with the reason.
 *
 * It is a register, not an alarm (22 November 2026). Whoever holds the machine
 * can read its database without writing a line here; what this keeps is the
 * rule of conduct — when we look, we say so, and why. The app shows it as a
 * quiet list under Settings → My data, with an orange dot while a line has not
 * been read; no alert, no push.
 *
 * The admin of a household keeps two powers over the others (27 October 2026,
 * the owner's rule: a Maurice belongs to whoever opens it, and that is said,
 * not hidden):
 *
 *  - a code the admin made for a member (POST /api/users/:id/invite, or the
 *    console) brought a new device into an account that was already in use.
 *    The admin says why when making the code:
 *      · `member_request` — the member asked (a new phone, a forgotten PIN).
 *        Written as `device_at_request`, born read: a line in the list, no
 *        dot. The server cannot tell who typed the code, so the line stays —
 *        a member who asked for nothing can find it.
 *      · `admin_entry` — the admin goes into the account, with a reason in
 *        their words. Written as `device_by_code`, unread.
 *      · nothing said (an app older than the question): `device_by_code`,
 *        unread, without a reason.
 *    Not written at all: the first device of a new member (nothing of theirs
 *    is in the account yet), a device that already holds a session of the
 *    account (an app that redeemed the code twice, the companion app on the
 *    same phone), a code for the admin's own account (the founder of a hosted
 *    household was told of their own first phone, 21 November 2026), and a
 *    device the member added themselves (POST /api/me/device-code).
 *  - `household_export`: the whole household — every member's notes and
 *    conversations — left as one archive (scripts/export-household.ts, the
 *    console's /admin/export), with the reason given.
 *
 * The operator — whoever runs the machine a hosted household lives on — has
 * two more lines, written by server/scripts/operator-look.ts before the look
 * itself (ops/household-look.sh):
 *
 *  - `operator_logs`: the household's logs were read (routes, errors, timings;
 *    not what was said).
 *  - `operator_data`: its data was read (the database, the gardens: what was
 *    said and written).
 *
 * The row is written before the session is handed out, the archive made or
 * the logs opened.
 *
 * One line is not an intervention of somebody else's but is kept here all the
 * same (2 January 2027): `tool_server_added`, a server of tools added to the
 * account (services/memberTools.ts), named with its host. It stays in place
 * when the password changes, and is handed what Maurice asks of it: whoever
 * has come in with a stolen password could leave one behind. That one is also
 * told at once to the member's devices — a line alone could be opened, and so
 * marked read, by the one who added it.
 *
 * Every function takes the database handle: the scripts run as a second
 * process and must not import src/db.ts (it would run the migrations beside
 * the live server; see services/archive.ts).
 */

import type { Database } from "bun:sqlite";

export type AccountEventKind =
  | "device_by_code"
  | "device_at_request"
  | "device_by_mail"
  | "pin_by_mail"
  | "household_export"
  | "operator_logs"
  | "operator_data"
  | "tool_server_added";

/** The kinds an app from before the register knows how to word. */
export const LEGACY_KINDS: AccountEventKind[] = ["device_by_code", "household_export"];

/** What an app says it can word (`?v=` of GET /api/me/events): 1 from before
 *  the register, 2 the register, 3 the tool servers too. A kind an app does not
 *  know it words as a device that came in, so it is not given it. */
const SINCE: Partial<Record<AccountEventKind, number>> = { tool_server_added: 3 };
const known = (kind: AccountEventKind, v: number) => (v < 2 ? LEGACY_KINDS.includes(kind) : (SINCE[kind] ?? 2) <= v);

export type AccountEvent = {
  id: number;
  kind: AccountEventKind;
  created_at: string;
  seen_at: string | null;
  reason: string | null;
  /** What it is about, when the kind does not say it all. */
  subject: string | null;
};

/** Why the admin makes a code for someone else's account. */
export type InvitePurpose = "member_request" | "admin_entry";

export const REASON_MAX = 300;

/** A reason as it is kept: one line, trimmed, bounded; null when empty. */
export function cleanReason(raw: unknown): string | null {
  const s = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, REASON_MAX);
  return s || null;
}

/** `quiet`: a line for the list only — born read, so no dot and no old alert. */
export function recordAccountEvent(
  db: Database,
  userId: string,
  kind: AccountEventKind,
  opts: { reason?: string | null; subject?: string | null; quiet?: boolean } = {},
): void {
  db.run(
    `INSERT INTO account_events (user_id, kind, reason, subject, seen_at) VALUES (?, ?, ?, ?, ${opts.quiet ? "datetime('now')" : "NULL"})`,
    [userId, kind, cleanReason(opts.reason), cleanReason(opts.subject)],
  );
}

/** One line of `kind` for every member, in one transaction. */
function recordForEveryone(db: Database, kind: AccountEventKind, reason?: string | null): number {
  const ids = (db.query(`SELECT id FROM users`).all() as { id: string }[]).map((r) => r.id);
  db.transaction(() => {
    for (const id of ids) recordAccountEvent(db, id, kind, { reason });
  })();
  return ids.length;
}

/** One `household_export` line for every member. */
export function recordHouseholdExport(db: Database, reason?: string | null): number {
  return recordForEveryone(db, "household_export", reason);
}

/** The operator looked: one line for the member who asked for it (by
 *  username), or for everyone when nobody in particular did. Returns how many
 *  lines were written; throws when the reason is empty or the member unknown —
 *  the look does not happen untold. */
export function recordOperatorLook(
  db: Database,
  kind: "operator_logs" | "operator_data",
  reason: string,
  member?: string | null,
): number {
  const why = cleanReason(reason);
  if (!why) throw new Error("a reason is required");
  if (member) {
    const row = db.query(`SELECT id FROM users WHERE username = ? COLLATE NOCASE`).get(member) as { id: string } | null;
    if (!row) throw new Error(`no member named ${member}`);
    recordAccountEvent(db, row.id, kind, { reason: why });
    return 1;
  }
  return recordForEveryone(db, kind, why);
}

/** Whether an account is in use: a PIN set, or a session already open. A code
 *  redeemed on such an account is told to its member. */
export function accountInUse(db: Database, userId: string): boolean {
  const pin = db.query(`SELECT 1 FROM users WHERE id = ? AND pin_hash IS NOT NULL`).get(userId);
  if (pin) return true;
  return !!db.query(`SELECT 1 FROM sessions WHERE user_id = ? LIMIT 1`).get(userId);
}

/** Whether a code the admin made, redeemed now from `deviceId`, is told to
 *  the member it lets into: an account in use, not the admin's own, and a
 *  device that is not already in it. */
export function deviceByCodeIsTold(db: Database, user: { id: string; role: string }, deviceId?: string | null): boolean {
  if (user.role === "admin") return false;
  if (!accountInUse(db, user.id)) return false;
  if (deviceId && db.query(`SELECT 1 FROM sessions WHERE user_id = ? AND device_id = ? LIMIT 1`).get(user.id, deviceId)) return false;
  return true;
}

/** The line a redeemed admin code leaves, from what the admin said when
 *  making it. */
export function recordDeviceByCode(
  db: Database,
  userId: string,
  why: { purpose: InvitePurpose | null; reason: string | null },
): void {
  if (why.purpose === "member_request") recordAccountEvent(db, userId, "device_at_request", { reason: why.reason, quiet: true });
  else recordAccountEvent(db, userId, "device_by_code", { reason: why.reason });
}

/** The member's events, newest first: the last 90 days, and any older one not
 *  yet read. Without the kinds an app of version `v` cannot word. */
export function listAccountEvents(db: Database, userId: string, v = Infinity): AccountEvent[] {
  const rows = db
    .query(
      `SELECT id, kind, created_at, seen_at, reason, subject FROM account_events
        WHERE user_id = ? AND (seen_at IS NULL OR created_at >= datetime('now', '-90 days'))
        ORDER BY created_at DESC, id DESC LIMIT 50`,
    )
    .all(userId) as AccountEvent[];
  return rows.filter((r) => known(r.kind, v));
}

/** Mark the member's unread lines read — only those an app of version `v` could show. */
export function markAccountEventsSeen(db: Database, userId: string, v = Infinity): void {
  const unread = db.query(`SELECT id, kind FROM account_events WHERE user_id = ? AND seen_at IS NULL`).all(userId) as Pick<AccountEvent, "id" | "kind">[];
  for (const e of unread) if (known(e.kind, v)) db.run(`UPDATE account_events SET seen_at = datetime('now') WHERE id = ?`, [e.id]);
}
