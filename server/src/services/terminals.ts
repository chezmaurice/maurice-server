/**
 * A terminal signed in from elsewhere: the `maurice` command on somebody's own
 * machine, working on the projects they have here (docs/terminal.md).
 *
 * It types no password. It asks for a code, shows it, and waits; the member
 * types that code in the app, where they are signed in already, and the
 * terminal is handed a token the next time it asks. That token (scope
 * `projects`) opens /api/workshop and nothing else of the household, and is
 * worth nothing once it has not been used for ninety days.
 */
import { randomBytes, randomInt } from "node:crypto";
import db from "../db";
import { createApiToken, hashToken, revokeApiToken } from "../middleware/auth";

export const CODE_MS = 10 * 60_000;
const DAYS = 90, MOST = 500;
// No vowel, so that no code is a word; nothing one reads for something else.
const LETTERS = "BCDFGHJKLMNPQRSTVWXZ";

interface Asked { name: string; secret: string; until: number; from: string; member?: string }
/** By code. In memory: a restart costs a second try, and there is nothing to steal from a disk. */
const waiting = new Map<string, Asked>();
const sweep = (now: number) => { for (const [k, v] of waiting) if (v.until <= now) waiting.delete(k); };
export const _forget = () => waiting.clear();

/** What it calls itself: one plain line, shown to whoever lets it in. */
export const terminalName = (v: unknown) => String(v ?? "").replace(/[\p{C}\p{Zl}\p{Zp}\s]+/gu, " ").trim().slice(0, 60) || "Terminal";
/** As it was typed: lower case, with or without the dash. */
const typed = (v: unknown) => { const s = String(v ?? "").toUpperCase().replace(/[^A-Z]/g, ""); return s.length === 8 ? s : ""; };

export function ask(name: unknown, from = "", now = Date.now()): { code: string; poll: string; expires_in: number } | null {
  sweep(now);
  if (waiting.size >= MOST) return null;
  let code: string;
  do code = Array.from({ length: 8 }, () => LETTERS[randomInt(LETTERS.length)]).join(""); while (waiting.has(code));
  const secret = randomBytes(32).toString("base64url");
  waiting.set(code, { name: terminalName(name), secret, from, until: now + CODE_MS });
  return { code: `${code.slice(0, 4)}-${code.slice(4)}`, poll: secret, expires_in: CODE_MS / 1000 };
}

/** What the member is about to let in, or null: what it calls itself, the
 *  address it asked from, and how long ago. The name is the asker's to choose;
 *  the other two are not. */
export function askedBy(code: unknown, now = Date.now()): { name: string; from: string; seconds: number } | null {
  sweep(now);
  const a = waiting.get(typed(code));
  return a && !a.member ? { name: a.name, from: a.from, seconds: Math.max(0, Math.round((now - a.until + CODE_MS) / 1000)) } : null;
}
export function letIn(memberId: string, code: unknown, now = Date.now()): boolean {
  if (!askedBy(code, now)) return false;
  waiting.get(typed(code))!.member = memberId;
  return true;
}

/** The terminal asks again: still waiting, over, or its token, once. */
export async function collect(poll: unknown, now = Date.now()): Promise<"waiting" | "over" | { token: string; member: string }> {
  sweep(now);
  const hit = typeof poll === "string" && poll ? [...waiting].find(([, a]) => a.secret === poll) : undefined;
  if (!hit) return "over";
  const [code, { member, name }] = hit;
  if (!member) return "waiting";
  waiting.delete(code);
  if (!db.query(`SELECT 1 FROM users WHERE id = ?`).get(member)) return "over";
  return { token: (await createApiToken(member, name, "projects")).rawToken, member };
}

export interface Terminal { id: string; name: string; created_at: string; last_used_at: string | null }
const LIVE = `scope = 'projects' AND COALESCE(last_used_at, created_at) > datetime('now', '-${DAYS} days')`;
export const terminalsOf = (memberId: string): Terminal[] =>
  db.query(`SELECT id, label AS name, created_at, last_used_at FROM api_tokens WHERE user_id = ? AND ${LIVE} ORDER BY created_at DESC`).all(memberId) as Terminal[];
export const endTerminal = (memberId: string, id: string): boolean => terminalsOf(memberId).some((x) => x.id === id) && revokeApiToken(id, memberId);

/** The member whose terminal this is, or null. */
export async function memberOfTerminal(raw: string): Promise<{ id: string; member: string } | null> {
  if (!raw.startsWith("maur_")) return null;
  const row = db.query(`SELECT id, user_id AS member FROM api_tokens WHERE token_hash = ? AND ${LIVE}`).get(await hashToken(raw)) as { id: string; member: string } | null;
  if (row) db.run(`UPDATE api_tokens SET last_used_at = datetime('now') WHERE id = ?`, [row.id]);
  return row;
}
