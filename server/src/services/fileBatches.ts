// What Maurice moved and renamed in one go, kept thirty days so that it can be
// undone in one go — by the member, or by him when they ask.
import db from "../db";
import { change, clearEmpty, itemNow, restoreItem, taught, QuotaExceeded, DiskRefused } from "./files";

export type Kind = "folder" | "file";
export type Done =
  | { did: "made"; kind: "folder"; id: string }
  | { did: "cleared"; kind: "folder"; id: string }
  | { did: "changed"; kind: Kind; id: string; from: { name: string; up: string | null }; to: { name: string; up: string | null } };

/** `into`: the batch the same request already made, which these steps join —
 *  a sorting done in several calls is undone in one go. */
export function keepBatch(memberId: string, steps: Done[], into?: string): string | null {
  if (!steps.length) return null;
  const open = into && db.query(`SELECT steps FROM library_batches WHERE id = ? AND member_id = ? AND undone_at IS NULL`).get(into, memberId) as { steps: string } | null;
  if (into && open) {
    db.run(`UPDATE library_batches SET steps = ? WHERE id = ?`, [JSON.stringify([...JSON.parse(open.steps), ...steps]), into]);
    return into;
  }
  const id = crypto.randomUUID().slice(0, 13);
  db.run(`INSERT INTO library_batches (id, member_id, steps) VALUES (?, ?, ?)`, [id, memberId, JSON.stringify(steps)]);
  return id;
}

export interface Batch { id: string; created_at: string; undone_at: string | null; items: number }
export function listBatches(memberId: string): Batch[] {
  return (db.query(`SELECT id, created_at, undone_at, json_array_length(steps) AS items FROM library_batches WHERE member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100`).all(memberId) as Batch[]);
}

/** Last step first. What has been moved, renamed or filed elsewhere since is
 *  left as it is and named in `left`. Null when there is no such batch. */
export function undoBatch(memberId: string, id: string): { undone: number; left: string[] } | null {
  const b = db.query(`SELECT steps FROM library_batches WHERE id = ? AND member_id = ? AND undone_at IS NULL`).get(id, memberId) as { steps: string } | null;
  if (!b) return null;
  const left: string[] = [];
  let undone = 0;
  for (const s of (JSON.parse(b.steps) as Done[]).reverse()) {
    const now = itemNow(memberId, s.kind, s.id);
    try {
      if (s.did === "cleared") { if (restoreItem(memberId, s.id)) undone++; else left.push("a folder that was empty"); continue; }
      if (!now) { left.push(s.did === "changed" ? s.to.name : "a folder made then"); continue; }
      // A folder made then goes only when nothing was put in it since.
      if (s.did === "made") { if (clearEmpty(memberId, s.id)) undone++; else left.push(now.name); continue; }
      if (now.name !== s.to.name || now.up !== s.to.up || taught(now.up, now.name) || taught(s.from.up, s.from.name)) { left.push(now.name); continue; }
      if (change(memberId, s.kind, s.id, { name: s.from.name, to: s.from.up })) undone++; else left.push(now.name);
    } catch (e) {
      if (!(e instanceof QuotaExceeded || e instanceof DiskRefused)) throw e;
      left.push(now?.name ?? "a folder");
    }
  }
  db.run(`UPDATE library_batches SET undone_at = datetime('now') WHERE id = ?`, [id]);
  return { undone, left };
}
