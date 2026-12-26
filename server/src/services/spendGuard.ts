/**
 * Work done aside that suddenly costs far more than it should is stopped, and
 * the household's admins are told. Counted by invocation, over an hour: the
 * dearest honest hour of a year at home cost 1.24 euros, and on 26 December
 * 2026 a model caught in a loop spent five an hour, unseen, for six hours.
 *
 * It is no budget (budget.ts): a member is never shown it as one. A suspension
 * lasts a day, a restart included, or until an admin lifts it.
 */
import db from "../db";
import { t, userLocale } from "./i18n";
import { pushToUser } from "./push";

db.run(`CREATE TABLE IF NOT EXISTS spend_suspensions (invocation TEXT PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now')))`);

const HOUR = 3600_000;
/** Euros an hour. A mailbox read on its member's yes is long by nature. */
const limitOf = (invocation: string): number =>
  (Number(process.env.MAURICE_ASIDE_EUR_PER_HOUR) || 2) * (invocation.startsWith("mail_") ? 3 : 1);
const spent = new Map<string, { at: number; cost: number }[]>();

export const suspended = (invocation: string): boolean =>
  !!db.query(`SELECT 1 FROM spend_suspensions WHERE invocation = ? AND at > datetime('now', '-1 day')`).get(invocation);

export function lift(invocation: string): void {
  spent.delete(invocation);
  db.run(`DELETE FROM spend_suspensions WHERE invocation = ?`, [invocation]);
}

/** Count what a request cost; past the limit, the invocation is suspended. */
export function countAside(invocation: string, cost: number | null | undefined, now = Date.now(), push: typeof pushToUser = pushToUser): void {
  if (!cost || cost <= 0) return;
  const hour = [...(spent.get(invocation) ?? []).filter((s) => now - s.at < HOUR), { at: now, cost }];
  spent.set(invocation, hour);
  const sum = hour.reduce((n, s) => n + s.cost, 0);
  if (sum <= limitOf(invocation) || suspended(invocation)) return;
  spent.delete(invocation);
  db.run(`INSERT OR REPLACE INTO spend_suspensions (invocation) VALUES (?)`, [invocation]);
  console.warn(`[spend] ${invocation} suspended for a day: ${sum.toFixed(2)} euros within an hour`);
  for (const { id } of db.query(`SELECT id FROM users WHERE role = 'admin'`).all() as { id: string }[]) {
    const lang = userLocale(id);
    push(id, { title: t(lang, "alert.overspending.title"), body: t(lang, "alert.overspending.body"), app: "maurice" }).catch(() => {});
  }
}
