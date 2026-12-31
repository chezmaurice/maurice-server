import fs from "node:fs";
import path from "node:path";
import db from "../db";
import { getUser, listUsers, type User } from "./users";
import { isPlainNote, scanNotes, scanResources, textPlace, resourceWebPath, type NoteMeta, type GardenItemKind } from "./composer/notes";
import { gardensRoot } from "./gardensRoot";
import { MAIL_DIR, mailHub, mailNoteWebPath } from "./mailNotes";

// Shared gardens — the per-NOTE sharing model (Claude Design handoff,
// "Shared Gardens - Sidebar"). Sharing is a fact about a note: the note's
// audience = its owner + everyone it's shared with. A "garden" is the DERIVED
// set of notes that share the same audience — named by the people, never by an
// invented title. The personal garden is just the audience {me}.
//
// note_shares rows live in the DB; the notes themselves stay markdown files in
// web/gardens/<owner>/notes/. garden_settings carries the per-garden web theme
// ("every gardener sees it"), keyed by the audience key.

const GARDENS_FS = gardensRoot();

export interface GardenMember {
  member_id: string;
  username: string | null;
  display_name: string;
  avatar_color: string;
  avatar_url: string | null;
}

export interface GardenNote {
  owner_id: string;
  owner_username: string;
  slug: string;
  locale: string;
  title: string;
  updated_at: string | null;
  /** signed-in web path of the note (relative to the server origin) */
  web_path: string;
  /** note | fiche | card — a garden is all three, not only its notes */
  kind: GardenItemKind;
  /** the resource collection for a fiche or a card; null for a note */
  collection: string | null;
  /** what a note is, in its owner's words, or by its folder; absent for a plain note */
  type?: string;
  /** a post or an essay marked public; absent otherwise */
  public?: true;
  /** written by Maurice and not reviewed yet (P2-C); absent otherwise */
  unreviewed?: true;
}

export interface Garden {
  /** audience key: the sorted member ids joined with '+' */
  id: string;
  mine: boolean;
  members: GardenMember[];
  web_theme: string;
  /** signed-in web path of the garden itself */
  web_path: string;
  notes: GardenNote[];
}

/** Stable id for an audience set: sorted member ids joined with '+'. */
export function audienceKey(memberIds: Iterable<string>): string {
  return [...new Set(memberIds)].sort().join("+");
}

function memberOf(u: User): GardenMember {
  return {
    member_id: u.id,
    username: u.username,
    display_name: u.display_name,
    avatar_color: u.avatar_color,
    avatar_url: u.avatar_url,
  };
}

// ── Shares ──────────────────────────────────────────────────────────────────

/** Everyone a note is shared with (excluding its owner). */
export function sharesFor(ownerId: string, slug: string): string[] {
  return (
    db.query(`SELECT member_id FROM note_shares WHERE owner_id = ? AND slug = ?`)
      .all(ownerId, slug) as Array<{ member_id: string }>
  ).map((r) => r.member_id);
}

/** The full audience of a note: owner + shares. */
export function noteAudience(ownerId: string, slug: string): string[] {
  return [...new Set([ownerId, ...sharesFor(ownerId, slug)])].sort();
}

export function isNoteSharedWith(ownerId: string, slug: string, memberId: string): boolean {
  if (memberId === ownerId) return true;
  const shared = !!db
    .query(`SELECT 1 FROM note_shares WHERE owner_id = ? AND slug = ? AND member_id = ?`)
    .get(ownerId, slug, memberId);
  if (!shared) return false;
  // A share is of a note, not of a name: once the note is gone, so is its
  // audience, however the note went (the app, the notes tool, a git push).
  const notes = scanNotes(ownerId);
  if (notes.has(slug)) return true;
  // Gone — unless the owner's notes could not be read at all just now (an
  // empty reading says nothing about one note): then the answer is still no,
  // but nothing is forgotten on the strength of it.
  if (notes.size > 0) dropShares(ownerId, slug);
  return false;
}

/** Forget a note's whole audience: the note is gone. Returns how many. */
export function dropShares(ownerId: string, slug: string): number {
  return db.run(`DELETE FROM note_shares WHERE owner_id = ? AND slug = ?`, [ownerId, slug]).changes;
}

/**
 * Forget the audiences of the notes this owner no longer has. A note deleted
 * outside the server left its rows behind, and a new note taking the same name
 * was born shared with the old audience. Called with the owner's notes as they
 * are on disk, whenever they have just been read.
 */
export function dropSharesOfMissingNotes(ownerId: string, existing: { has(slug: string): boolean; size: number }): number {
  // An empty reading is a garden that could not be read, not a garden emptied.
  if (existing.size === 0) return 0;
  const slugs = db.query(`SELECT DISTINCT slug FROM note_shares WHERE owner_id = ?`).all(ownerId) as { slug: string }[];
  let n = 0;
  for (const { slug } of slugs) if (!existing.has(slug)) n += dropShares(ownerId, slug);
  return n;
}

/** The owner takes someone out of a note's audience. Returns whether a share
 *  was removed. */
export function removeShare(ownerId: string, slug: string, memberId: string): boolean {
  return db.run(`DELETE FROM note_shares WHERE owner_id = ? AND slug = ? AND member_id = ?`, [ownerId, slug, memberId]).changes > 0;
}

/** A member "tends" a note when they're in its audience (owner or shared). */
export function tendsNote(ownerId: string, slug: string, memberId: string): boolean {
  return isNoteSharedWith(ownerId, slug, memberId);
}

/** Bring someone into a note's audience, or change what they may do in it.
 *  `canWrite` left out: a new share reads, one already there is left as it is. */
export function addShare(ownerId: string, slug: string, memberId: string, canWrite?: boolean): void {
  if (memberId === ownerId) return;
  db.run(
    `INSERT INTO note_shares (owner_id, slug, member_id, can_write) VALUES (?, ?, ?, ?)
     ON CONFLICT(owner_id, slug, member_id) DO ${canWrite === undefined ? "NOTHING" : "UPDATE SET can_write = excluded.can_write"}`,
    [ownerId, slug, memberId, canWrite ? 1 : 0],
  );
}

/** Who, beside its owner, may write in a note. */
export function writersOf(ownerId: string, slug: string): string[] {
  return (db.query(`SELECT member_id FROM note_shares WHERE owner_id = ? AND slug = ? AND can_write = 1`)
    .all(ownerId, slug) as Array<{ member_id: string }>).map((r) => r.member_id);
}

/** The owner, or someone they gave the right to. Asked at every write. */
export function mayWriteNote(ownerId: string, slug: string, memberId: string): boolean {
  if (memberId === ownerId) return true;
  return isNoteSharedWith(ownerId, slug, memberId) && writersOf(ownerId, slug).includes(memberId);
}

/** Remove yourself — never others. The owner hosts the note and can't leave. */
export function removeSelf(ownerId: string, slug: string, memberId: string): boolean {
  if (memberId === ownerId) return false;
  db.run(`DELETE FROM note_shares WHERE owner_id = ? AND slug = ? AND member_id = ?`, [
    ownerId,
    slug,
    memberId,
  ]);
  return true;
}

// ── Garden settings (per-audience web theme) ────────────────────────────────

export function gardenTheme(id: string): string {
  return gardenLook(id).theme;
}

/**
 * The theme a garden's gardeners picked, and when (unix seconds; 0 when nobody
 * ever picked one). The engine needs the moment as much as the name: a reader
 * who tried a theme on keeps it in a cookie, and that cookie should hold only
 * until the garden's own look changes underneath it.
 */
export function gardenLook(id: string): { theme: string; since: number } {
  const row = db
    .query(`SELECT web_theme, updated_at FROM garden_settings WHERE id = ?`)
    .get(id) as { web_theme: string; updated_at: string } | undefined;
  // "default" is the hidden internal base; a garden with no explicit choice
  // gets a real garden theme.
  if (!row) return { theme: "manuscript", since: 0 };
  // SQLite's datetime('now') is UTC without a zone marker.
  const since = Math.floor(Date.parse(row.updated_at.replace(" ", "T") + "Z") / 1000);
  return { theme: row.web_theme, since: Number.isFinite(since) ? since : 0 };
}

export function setGardenTheme(id: string, webTheme: string): void {
  db.run(
    `INSERT INTO garden_settings (id, web_theme, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET web_theme = excluded.web_theme, updated_at = datetime('now')`,
    [id, webTheme],
  );
}

// ── Derivation ──────────────────────────────────────────────────────────────

function fileMtime(file: string): string | null {
  try {
    // Second precision — the app's parseServerDate doesn't read fractional ISO.
    return fs.statSync(file).mtime.toISOString().replace(/\.\d{3}Z$/, "Z");
  } catch {
    return null;
  }
}

function noteMtime(ownerUsername: string, note: NoteMeta): string | null {
  const at = textPlace(note.slug, note.locale);
  for (const ext of [".md", ".mdx"]) {
    const p = path.join(GARDENS_FS, ownerUsername, at.folder, at.locale, at.name + ext);
    try {
      // Second precision — the app's parseServerDate doesn't read fractional ISO.
      return fs.statSync(p).mtime.toISOString().replace(/\.\d{3}Z$/, "Z");
    } catch {}
  }
  return null;
}

export function noteWebPath(ownerUsername: string, note: Pick<NoteMeta, "locale" | "slug">): string {
  const prefix = note.locale === "en" ? "" : `/${note.locale}`;
  const at = textPlace(note.slug, note.locale);
  return `/g/${ownerUsername}${prefix}/${at.folder === "essays" && note.locale === "fr" ? "essais" : at.folder}/${at.name}`;
}

/**
 * Every garden a member belongs to: their personal garden first (always
 * present, even empty), then the shared sets, smallest audience first.
 * Notes from different owners with the same audience belong to the same set.
 */
export function gardensFor(memberId: string): Garden[] {
  const me = getUser(memberId);
  if (!me) return [];
  const members = listUsers().filter((u) => u.role !== "guest");
  const byId = new Map(members.map((u) => [u.id, u]));

  const buckets = new Map<string, GardenNote[]>();
  const audienceIds = new Map<string, string[]>();
  const mineKey = audienceKey([memberId]);
  buckets.set(mineKey, []);
  audienceIds.set(mineKey, [memberId]);

  for (const owner of members) {
    const shared = sharedSlugsByOwner(owner.id);
    // A member only scans gardens they can see into: their own notes always,
    // another member's only when at least one of that owner's notes is shared.
    if (owner.id !== memberId && ![...shared.values()].some((a) => a.includes(memberId))) continue;
    const notes = scanNotes(owner.id);
    // The owner's notes were just read: the audiences of those that are gone
    // go now, before a new note can take one of their names.
    if (shared.size) dropSharesOfMissingNotes(owner.id, notes);
    for (const note of notes.values()) {
      const audience = [owner.id, ...(shared.get(note.slug) ?? [])].sort();
      if (!audience.includes(memberId)) continue;
      const key = audienceKey(audience);
      if (!buckets.has(key)) {
        buckets.set(key, []);
        audienceIds.set(key, audience);
      }
      buckets.get(key)!.push({
        owner_id: owner.id,
        owner_username: owner.username,
        slug: note.slug,
        locale: note.locale,
        title: note.title,
        updated_at: noteMtime(owner.username, note),
        web_path: noteWebPath(owner.username, note),
        kind: "note",
        collection: null,
        ...(note.type ? { type: note.type } : {}),
        ...(!isPlainNote(note.slug) && note.flags.includes("public") ? { public: true as const } : {}),
        ...(note.unreviewed ? { unreviewed: true as const } : {}),
      });
    }

    // Fiches and cards are the owner's alone. note_shares is keyed by slug in
    // the notes namespace, so consulting it here could hand another member a
    // card that merely shares a slug with a note shared with them.
    if (owner.id !== memberId) continue;
    // The mail's notes are not listed one by one — several hundred digests
    // nobody wrote by hand. Their hub is, and leads to all of them.
    // The root is read now, as scanNotes reads it.
    const hub = mailHub({ root: path.join(gardensRoot(), owner.username), username: owner.username });
    if (hub) {
      buckets.get(mineKey)!.push({
        owner_id: owner.id,
        owner_username: owner.username,
        slug: hub.slug,
        locale: hub.locale,
        title: hub.title,
        updated_at: fileMtime(hub.file),
        web_path: mailNoteWebPath(owner.username, hub.locale, hub.slug),
        kind: "card",
        collection: MAIL_DIR,
      });
    }
    for (const item of scanResources(owner.id)) {
      buckets.get(mineKey)!.push({
        owner_id: owner.id,
        owner_username: owner.username,
        slug: item.slug,
        locale: item.locale,
        title: item.title,
        updated_at: fileMtime(item.file),
        web_path: resourceWebPath(owner.username, item),
        kind: item.kind,
        collection: item.collection,
      });
    }
  }

  const gardens: Garden[] = [];
  for (const [key, notes] of buckets) {
    const ids = audienceIds.get(key)!;
    const mine = key === mineKey;
    notes.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
    gardens.push({
      id: key,
      mine,
      members: ids.map((id) => byId.get(id)).filter((u): u is User => !!u).map(memberOf),
      web_theme: gardenTheme(key),
      web_path: mine ? `/g/${me.username}/` : `/gardens/${encodeURIComponent(key)}`,
      notes,
    });
  }

  // My garden first, then smallest audience first, ties by member names.
  gardens.sort((a, b) => {
    if (a.mine !== b.mine) return a.mine ? -1 : 1;
    if (a.members.length !== b.members.length) return a.members.length - b.members.length;
    return a.id.localeCompare(b.id);
  });
  return gardens;
}

/** All shares for one owner, grouped by slug (one query instead of N). */
function sharedSlugsByOwner(ownerId: string): Map<string, string[]> {
  const rows = db
    .query(`SELECT slug, member_id FROM note_shares WHERE owner_id = ?`)
    .all(ownerId) as Array<{ slug: string; member_id: string }>;
  const out = new Map<string, string[]>();
  for (const r of rows) {
    if (!out.has(r.slug)) out.set(r.slug, []);
    out.get(r.slug)!.push(r.member_id);
  }
  return out;
}

/** One derived garden by audience key — null when the caller isn't in it. */
export function gardenFor(memberId: string, id: string): Garden | null {
  return gardensFor(memberId).find((g) => g.id === id) ?? null;
}
