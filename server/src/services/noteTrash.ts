/**
 * The notes a member deleted, kept thirty days so that a deletion can be
 * undone (30 December 2026).
 *
 * Every deletion the server makes goes through `trashing`: the app's, the
 * site's, and Maurice's when the member asked for it. A note removed by a git
 * push or straight from the disk was removed by other means, and is not here.
 *
 * The files are kept as they were — the note, its picture, its fragments — and
 * who read it, in maurice.db rather than in the garden: a garden is versioned,
 * published, cloned and searched, and what was thrown away belongs in none of
 * those. The rows are the member's own and go with them (memberErase.ts).
 */
import fs from "node:fs";
import path from "node:path";
import db from "../db";
import { autoCommit, gardenFor, type GardenRef } from "../../data-api/services/gardenFiche";
import { indexGardenPaths } from "../../data-api/services/gardenIndex";
import { staysInside } from "../../lib/pathInside";
import { getNote, invalidateNotes, textPlace } from "./composer/notes";
import { forgetNote } from "./conversationNotes";
import { addShare, sharesFor, writersOf } from "./gardens";
import { getUser, isGuest } from "./users";

export const TRASH_DAYS = 30;

db.run(`
  CREATE TABLE IF NOT EXISTS note_trash (
    id         TEXT PRIMARY KEY,
    member_id  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    slug       TEXT NOT NULL,
    locale     TEXT NOT NULL,
    title      TEXT NOT NULL,
    -- [{ path, data }]: relative to the garden, base64
    files      TEXT NOT NULL,
    -- [{ member_id, can_write }]
    shares     TEXT NOT NULL,
    deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`);
db.run(`CREATE INDEX IF NOT EXISTS idx_note_trash_member ON note_trash(member_id, deleted_at)`);

type Kept = { path: string; data: string };
type Share = { member_id: string; can_write: boolean };
type Row = { id: string; slug: string; locale: string; title: string; files: string; shares: string; deleted_at: string };

const PICTURES = [".jpg", ".png", ".svg", ".webp"];

/** The files a deletion takes, as they are now; null when there is no such note. */
function snapshot(garden: GardenRef, slug: string, locale: string): Kept[] | null {
  const kept: Kept[] = [];
  const keep = (rel: string) => {
    const file = path.join(garden.root, rel);
    if (!staysInside(garden.root, file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
    kept.push({ path: rel, data: fs.readFileSync(file).toString("base64") });
    return true;
  };
  const at = textPlace(slug, locale);
  if (![".md", ".mdx"].some((ext) => keep(path.join(at.folder, at.locale, at.name + ext)))) return null;
  if (at.folder === "notes") for (const ext of PICTURES) keep(path.join("images", "notes", slug + ext));
  const fragments = path.join(at.folder, at.locale, at.name, "_fragments");
  try {
    for (const name of fs.readdirSync(path.join(garden.root, fragments))) if (name.endsWith(".frag")) keep(path.join(fragments, name));
  } catch { /* it has none */ }
  return kept;
}

/** Runs a deletion with a copy put aside first. The copy goes when nothing
 *  was deleted after all; when it cannot be made, nothing is deleted. */
export async function trashing<T>(ownerId: string, slug: string, locale: string, remove: () => T | Promise<T>, done: (r: T) => boolean): Promise<T> {
  const garden = gardenFor(ownerId);
  const plain = /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug) && !slug.includes("..") && /^[a-z]{2}$/.test(locale);
  const files = garden && plain ? snapshot(garden, slug, locale) : null;
  let id: string | null = null;
  if (files) {
    const writers = new Set(writersOf(ownerId, slug));
    const shares: Share[] = sharesFor(ownerId, slug).map((m) => ({ member_id: m, can_write: writers.has(m) }));
    const text = Buffer.from(files[0]!.data, "base64").toString("utf8");
    const title = text.match(/^---\n[\s\S]*?^title:[ \t]*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "") || slug;
    id = crypto.randomUUID();
    db.run(`INSERT INTO note_trash (id, member_id, slug, locale, title, files, shares) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, ownerId, slug, locale, title, JSON.stringify(files), JSON.stringify(shares)]);
  }
  const forget = () => { if (id) db.run(`DELETE FROM note_trash WHERE id = ?`, [id]); };
  try {
    const r = await remove();
    if (!done(r)) forget();
    else forgetNote(ownerId, slug);
    return r;
  } catch (err) {
    forget();
    throw err;
  }
}

export function purgeNoteTrash(): number {
  return db.run(`DELETE FROM note_trash WHERE deleted_at <= datetime('now', ?)`, [`-${TRASH_DAYS} days`]).changes;
}

/** What waits there, last deleted first. */
export function trashedNotes(memberId: string): Array<{ id: string; title: string; deleted_at: string; days_left: number; shared: boolean }> {
  purgeNoteTrash();
  return (db.query(
    `SELECT id, title, deleted_at, shares, julianday('now') - julianday(deleted_at) AS age FROM note_trash WHERE member_id = ? ORDER BY deleted_at DESC, rowid DESC`,
  ).all(memberId) as Array<{ id: string; title: string; deleted_at: string; shares: string; age: number }>).map((r) => ({
    id: r.id, title: r.title, deleted_at: r.deleted_at,
    days_left: Math.max(1, Math.ceil(TRASH_DAYS - r.age)), shared: r.shares !== "[]",
  }));
}

export function trashCount(memberId: string): number {
  return (db.query(`SELECT COUNT(*) AS n FROM note_trash WHERE member_id = ? AND deleted_at > datetime('now', ?)`)
    .get(memberId, `-${TRASH_DAYS} days`) as { n: number }).n;
}

/** Back where it was, for those who were reading it. A name taken since is
 *  left to the note that took it: this one comes back beside it. */
export function restoreNote(memberId: string, id: string): { slug: string; locale: string; title: string } | null {
  const row = db.query(`SELECT * FROM note_trash WHERE id = ? AND member_id = ?`).get(id, memberId) as Row | undefined;
  const garden = gardenFor(memberId);
  if (!row || !garden) return null;
  const files = JSON.parse(row.files) as Kept[];
  invalidateNotes(memberId);
  const was = textPlace(row.slug, row.locale), within = path.join(was.folder, was.locale);
  const taken = (s: string) => !!getNote(memberId, s) || [".md", ".mdx", ""].some((ext) => fs.existsSync(path.join(garden.root, within, textPlace(s, row.locale).name + ext)));
  let slug = row.slug;
  for (let n = 2; taken(slug); n++) slug = `${row.slug}-${n}`;

  const name = textPlace(slug, row.locale).name;
  const written: string[] = [];
  try {
    for (const f of files) {
      // The note and its fragments carry its name; a picture keeps its own,
      // which the note's front matter may give.
      const dir = path.dirname(f.path), base = path.basename(f.path), ext = path.extname(base);
      const rel = dir === within ? path.join(dir, name + ext)
        : dir === path.join(within, was.name, "_fragments") ? path.join(within, name, "_fragments", base) : f.path;
      const file = path.join(garden.root, rel);
      if (!staysInside(garden.root, file)) throw new Error("a restored file would leave the garden");
      if (fs.existsSync(file)) continue; // a newer note's picture
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, Buffer.from(f.data, "base64"));
      fs.renameSync(tmp, file);
      written.push(file);
    }
  } catch (err) {
    for (const file of written) fs.rmSync(file, { force: true });
    throw err;
  }
  for (const s of JSON.parse(row.shares) as Share[]) {
    if (getUser(s.member_id) && !isGuest(s.member_id)) addShare(memberId, slug, s.member_id, s.can_write);
  }
  db.run(`DELETE FROM note_trash WHERE id = ?`, [id]);
  invalidateNotes(memberId);
  autoCommit(garden, written, `Restore note: ${slug}`);
  indexGardenPaths(memberId, written);
  return { slug, locale: row.locale, title: row.title };
}

/** For good: one of them, or all. */
export function emptyNoteTrash(memberId: string, id?: string): number {
  return (id ? db.run(`DELETE FROM note_trash WHERE member_id = ? AND id = ?`, [memberId, id])
    : db.run(`DELETE FROM note_trash WHERE member_id = ?`, [memberId])).changes;
}

/** Thirty days is a promise about when it goes, too: not only when someone looks. */
export function scheduleNoteTrashPurge(): void {
  const run = () => { try { purgeNoteTrash(); } catch (err) { console.error("[notes] the trash could not be purged:", (err as Error).message); } };
  setTimeout(run, 9000).unref?.();
  setInterval(run, 6 * 3_600_000).unref?.();
}
