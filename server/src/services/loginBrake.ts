/**
 * The brake on guesses — PINs, the administrator's password, invitation and
 * device codes. Failed attempts are counted in fixed windows (a success never
 * counts): per client address with a global backstop, and, for a login, per
 * account, so that someone with many addresses still gets only so many
 * guesses at one member's PIN.
 *
 * The counts are kept in the household's database, not in the process: a
 * restart — a deployment, a crash someone provokes — gives nobody a fresh
 * allowance.
 */
import db from "../db";

db.run(`
  CREATE TABLE IF NOT EXISTS login_brake (
    scope TEXT NOT NULL,
    key   TEXT NOT NULL,
    count INTEGER NOT NULL,
    reset INTEGER NOT NULL,
    PRIMARY KEY (scope, key)
  )
`);

type Bucket = { count: number; reset: number };

function read(scope: string, key: string): Bucket | null {
  return db.query(`SELECT count, reset FROM login_brake WHERE scope = ? AND key = ?`).get(scope, key) as Bucket | null;
}

function liveCount(b: Bucket | null, now: number): number {
  return !b || now >= b.reset ? 0 : b.count;
}

/** One more failure in this window; a window that has ended starts again. */
function bump(scope: string, key: string, windowMs: number, now: number): void {
  db.run(
    `INSERT INTO login_brake (scope, key, count, reset) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT(scope, key) DO UPDATE SET
       count = CASE WHEN ?4 >= reset THEN 1 ELSE count + 1 END,
       reset = CASE WHEN ?4 >= reset THEN ?3 ELSE reset END`,
    [scope, key, now + windowMs, now],
  );
}

/** One failure fewer in a window still running: an attempt that was counted
 *  before its answer was known, and turned out right. */
function unbump(scope: string, key: string, now: number): void {
  db.run(`UPDATE login_brake SET count = count - 1 WHERE scope = ? AND key = ? AND count > 0 AND reset > ?`, [scope, key, now]);
}

let swept = 0;
/** Windows that have ended are of no use: dropped now and then. */
function sweep(now: number): void {
  if (now - swept < 10 * 60 * 1000) return;
  swept = now;
  db.run(`DELETE FROM login_brake WHERE reset <= ?`, [now]);
}

/** A per-address failure limiter with a global backstop. `retryAfter` is the
 *  seconds to wait, or null under budget. */
export function makeLimiter(name: string, windowMs: number, perIp: number, global: number) {
  return {
    retryAfter(ip: string): number | null {
      const now = Date.now();
      const ipb = read(`${name}:ip`, ip);
      if (liveCount(ipb, now) >= perIp) return Math.ceil((ipb!.reset - now) / 1000);
      const all = read(`${name}:all`, "");
      if (liveCount(all, now) >= global) return Math.ceil((all!.reset - now) / 1000);
      return null;
    },
    recordFailure(ip: string): void {
      const now = Date.now();
      sweep(now);
      bump(`${name}:ip`, ip, windowMs, now);
      bump(`${name}:all`, "", windowMs, now);
    },
    /** Takes back one `recordFailure`: see `guess` in routes/auth.ts. */
    forgive(ip: string): void {
      const now = Date.now();
      unbump(`${name}:ip`, ip, now);
      unbump(`${name}:all`, "", now);
    },
  };
}

/** Failed logins against ONE account, whatever address they come from. The
 *  cost is that someone who knows a member's id can keep that member from
 *  signing in on a new device for a while; the sessions the member already
 *  has are untouched. */
export function makeAccountLimiter(name: string, limits: { windowMs: number; max: number }[]) {
  return {
    retryAfter(account: string): number | null {
      const now = Date.now();
      let wait: number | null = null;
      limits.forEach((l, i) => {
        const b = read(`${name}:${i}`, account);
        if (liveCount(b, now) >= l.max) wait = Math.max(wait ?? 0, Math.ceil((b!.reset - now) / 1000));
      });
      return wait;
    },
    recordFailure(account: string): void {
      const now = Date.now();
      sweep(now);
      limits.forEach((l, i) => bump(`${name}:${i}`, account, l.windowMs, now));
    },
    forgive(account: string): void {
      const now = Date.now();
      limits.forEach((_, i) => unbump(`${name}:${i}`, account, now));
    },
  };
}
