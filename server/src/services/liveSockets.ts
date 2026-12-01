// What a live socket stands on.
//
// A room socket and a member's own socket are opened once and then only
// listen. The session or the token shown at the opening is checked there —
// and, until 28 November 2026, never again: a device signed out from another
// one, or a member removed, kept hearing what was said until the connection
// dropped by itself. A socket now remembers what it was opened with, and is
// closed when that no longer stands: at once when a session is ended here
// (roomBus.sweepLiveSockets, called by whoever ends one), and at the next
// keepalive otherwise (a session that reached its date, a row removed some
// other way).
import db from "../db";
import { SESSION_IDLE_DAYS, sessionKey } from "./auth";
import { hashToken } from "../middleware/auth";

export type SocketCredential = { kind: "session"; key: string } | { kind: "token"; hash: string };

/** What to remember of the token a socket was opened with: never the token. */
export async function socketCredential(token: string): Promise<SocketCredential> {
  return token.startsWith("maur_") ? { kind: "token", hash: await hashToken(token) } : { kind: "session", key: sessionKey(token) };
}

const IDLE = `COALESCE(s.last_used_at, s.created_at) < datetime('now', '-${SESSION_IDLE_DAYS} days')`;

/**
 * Does it still stand? Read only: looking does not count as using the
 * session, so a socket left open does not keep an unused session alive.
 */
export function credentialStands(c: SocketCredential): boolean {
  if (c.kind === "session") {
    return !!db
      .query(
        `SELECT 1 FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND NOT (${IDLE}) AND (s.expires_at IS NULL OR s.expires_at > datetime('now'))
           AND (s.api_token_id IS NULL OR EXISTS (
             SELECT 1 FROM api_tokens t WHERE t.id = s.api_token_id AND t.user_id = s.user_id AND t.scope IN ('mcp', 'full')))`,
      )
      .get(c.key);
  }
  return !!db.query(`SELECT 1 FROM api_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`).get(c.hash);
}
