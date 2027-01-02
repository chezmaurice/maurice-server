// A member's file library: nestable folders and files, and what they share of
// it with other members. On the disk it is just that — folders and files under
// their own names, in a folder of the member's (services/libraryDisk.ts). The
// disk is what counts and the rows index it: every change here is made to both,
// and one made by hand, in the Finder, is taken up by syncLibrary().
//
// Ownership and sharing. Every row has one owner (`user_id`). An owner shares
// a folder — with all it holds, now and later — or a single file with other
// members, as they share a note. Whoever it is shared with reads it, adds to
// it, replaces a file and tidies inside it. What is put in a shared folder
// belongs to the folder's owner from then on, so a tree never has two owners:
// deleting a folder carries off nobody else's rows, and someone who leaves
// takes nothing away. Only the owner shares, unshares and empties the trash;
// another member sends to the trash only what they added.
//
// Nothing is lost at once. A file replaced here keeps its former content and a
// deleted one goes to the trash, both for thirty days — less if the owner's
// quota runs out, the oldest going first. The quota refuses only what the
// current files would exceed: the past never stands in the way of a new file.
// What disappears from the disk by another hand is never deleted by this one:
// its row waits thirty days for it to come back.
import { join, extname, basename, relative } from "path";
import { writeFileSync, readFileSync, unlinkSync, lstatSync, existsSync, linkSync, copyFileSync, mkdirSync, renameSync, rmSync, readdirSync } from "fs";
import db from "../db";
import {
  cleanName, factsOf, freeName, incomingPath, isIn, legacyDir, moveOnDisk, onDisk, quotaOf, rootOf, trashDir, versionPath, walk,
  DiskRefused, LibraryUnavailable, PRIVATE, type Entry,
} from "./libraryDisk";

export { cleanName, DiskRefused, LibraryUnavailable };

export const KEEP_DAYS = 30;

export function kindForName(name: string): string {
  const ext = extname(name).toLowerCase().replace(".", "");
  if (ext === "pdf") return "pdf";
  if (["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tiff", "bmp", "svg"].includes(ext)) return "img";
  if (["md", "markdown", "txt", "text", "csv", "json", "yaml", "yml", "log", "rtf"].includes(ext)) return "text";
  return "file";
}

function estimateTokens(buffer: Buffer): number {
  return Math.ceil(buffer.toString("utf8").length / 4);
}

export interface FolderRow {
  id: string; parent_id: string | null; name: string; created_at: string; updated_at: string;
  /** 1 for a folder that is one thing — a program's own, a code repository:
   *  what it holds is not listed, and nothing goes into it. */
  whole: number;
  /** 1 for a folder Maurice does not read: nor what lies below it. */
  private: number;
}
export interface FileRow {
  id: string; folder_id: string | null; name: string; kind: string;
  size_bytes: number; token_estimate: number | null; created_at: string;
  /** Moves with the content: what a client says it is replacing. */
  version: number;
  /** When the content was last written, and when anything about the row changed. */
  content_at: string; updated_at: string;
}
type Kind = "folder" | "file";
/** A row with what only this module needs of it. `up` is the folder it is in. */
type Full<T> = T & {
  user_id: string; added_by: string | null; trashed_at: string | null; up: string | null;
  /** Its inode as last seen; since when it is no longer on the disk. */
  ino: string | null; missing_at: string | null;
};
type FullFile = Full<FileRow> & { storage: string; mtime: number | null; hash: string | null };

const FOLDER_COLS = `id, parent_id, name, whole, private, created_at, COALESCE(updated_at, created_at) AS updated_at`;
const FILE_COLS = `id, folder_id, name, kind, size_bytes, token_estimate, created_at, version,
  COALESCE(content_at, created_at) AS content_at, COALESCE(updated_at, created_at) AS updated_at`;
const FOLDER_FULL = `${FOLDER_COLS}, parent_id AS up, user_id, added_by, trashed_at, ino, missing_at`;
const FILE_FULL = `${FILE_COLS}, folder_id AS up, user_id, added_by, trashed_at, ino, missing_at, storage, mtime, hash`;

const folderRow = (id: string) => db.query(`SELECT ${FOLDER_FULL} FROM folders WHERE id = ?`).get(id) as Full<FolderRow> | null;
const fileRow = (id: string) => db.query(`SELECT ${FILE_FULL} FROM files WHERE id = ?`).get(id) as FullFile | null;
const rowOf = (kind: Kind, id: string) => (kind === "folder" ? folderRow(id) : fileRow(id)) as Full<FolderRow> | FullFile | null;
const publicFolder = (id: string) => db.query(`SELECT ${FOLDER_COLS} FROM folders WHERE id = ?`).get(id) as FolderRow;
const publicFile = (id: string) => db.query(`SELECT ${FILE_COLS} FROM files WHERE id = ?`).get(id) as FileRow;

/** Moves with every change made here: a look at the disk that began before
 *  one is thrown away and taken again (syncLibrary). */
let changes = 0;

// ── Where things are ────────────────────────────────────────────

type Placed = { id: string; name: string; user_id: string; up: string | null; trashed_at: string | null };

/** Where an item is on the disk. In the trash, under its own id. */
function pathOf(row: Placed): string {
  if (row.trashed_at) return join(trashDir(row.user_id, row.id), row.name);
  return join(dirOf(row.user_id, row.up), row.name);
}
function dirOf(ownerId: string, folderId: string | null): string {
  const f = folderId ? folderRow(folderId) : null;
  if (!f) return rootOf(ownerId);
  const at = pathOf(f);
  // A link put in the place of a folder since it was last looked at would lead
  // out of the library: nothing is there, nothing can be written there.
  return lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() ? join("/dev/null", f.id) : at;
}
const filePath = (f: FullFile): string => (f.storage ? join(legacyDir, basename(f.storage)) : pathOf(f));

/** A former content's bytes. */
function versionAt(ownerId: string, storage: string): string {
  const kept = versionPath(ownerId, storage);
  return existsSync(kept) ? kept : join(legacyDir, basename(storage));
}

const noteFacts = (kind: Kind, id: string, path: string) => {
  const at = factsOf(path, kind);
  if (!at) return;
  if (kind === "folder") db.run(`UPDATE folders SET ino = ? WHERE id = ?`, [at.ino, id]);
  else db.run(`UPDATE files SET ino = ?, mtime = ? WHERE id = ?`, [at.ino, at.mtime, id]);
};

/**
 * Give their place to rows that have none on the disk yet: files kept under
 * opaque names before 22 December 2026, and what a member archive brought in.
 * The bytes are linked into place before the old name goes, so an
 * interruption loses nothing and the next call carries on.
 */
export function settle(ownerId: string): number {
  let n = 0;
  for (;;) {
    // Parents first: a folder waits for the one it is in.
    const f = db.query(
      `SELECT ${FOLDER_FULL} FROM folders WHERE user_id = ?1 AND ino IS NULL AND missing_at IS NULL AND (trashed_at IS NOT NULL OR parent_id IS NULL
         OR parent_id IN (SELECT id FROM folders WHERE ino IS NOT NULL OR missing_at IS NOT NULL)) LIMIT 1`).get(ownerId) as Full<FolderRow> | null;
    if (!f) break;
    changes++;
    const dir = f.trashed_at ? trashDir(ownerId, f.id) : dirOf(ownerId, f.up);
    let name = cleanName(f.name) || "folder";
    const there = factsOf(join(dir, name), "folder");
    if (!there || db.query(`SELECT 1 FROM folders WHERE ino = ?`).get(there.ino)) name = freeName(dir, name);
    const path = join(dir, name);
    onDisk(() => mkdirSync(path, { recursive: true }));
    db.run(`UPDATE folders SET name = ?, ino = ? WHERE id = ?`, [name, factsOf(path, "folder")!.ino, f.id]);
    n++;
  }
  for (const f of db.query(`SELECT ${FILE_FULL} FROM files WHERE user_id = ? AND storage != ''`).all(ownerId) as FullFile[]) {
    changes++;
    const from = join(legacyDir, basename(f.storage));
    if (!existsSync(from)) {
      db.run(`UPDATE files SET storage = '', missing_at = COALESCE(missing_at, datetime('now')) WHERE id = ?`, [f.id]);
      continue;
    }
    const dir = f.trashed_at ? trashDir(ownerId, f.id) : dirOf(ownerId, f.up);
    let name = cleanName(f.name) || "file";
    onDisk(() => mkdirSync(dir, { recursive: true }));
    if (factsOf(join(dir, name), "file")?.ino !== factsOf(from, "file")?.ino) {
      name = freeName(dir, name);
      onDisk(() => { try { linkSync(from, join(dir, name)); } catch { copyFileSync(from, join(dir, name)); } });
    }
    db.run(`UPDATE files SET name = ?, storage = '' WHERE id = ?`, [name, f.id]);
    noteFacts("file", f.id, join(dir, name));
    try { unlinkSync(from); } catch {}
    n++;
  }
  return n;
}

// ── Who may do what ─────────────────────────────────────────────

/** An item and the folders above it, itself first. */
function chain(kind: Kind, row: { id: string; up: string | null }): { kind: Kind; id: string; trashed_at: string | null; missing_at: string | null }[] {
  const out = [{ kind, id: row.id, trashed_at: (row as any).trashed_at ?? null, missing_at: (row as any).missing_at ?? null }];
  for (let at = row.up, hops = 0; at && hops < 1000; hops++) {
    const f = folderRow(at);
    if (!f) break;
    out.push({ kind: "folder", id: f.id, trashed_at: f.trashed_at, missing_at: f.missing_at });
    at = f.up;
  }
  return out;
}

const directShares = (itemId: string): string[] =>
  (db.query(`SELECT member_id FROM library_shares WHERE item_id = ?`).all(itemId) as { member_id: string }[]).map((r) => r.member_id);

interface Access<T> { row: T; owner: boolean; /** Shared as such, not through a folder above it. */ root: boolean; trashed: boolean }

/** What a member may see of an item: their own, or shared with them — itself
 *  or a folder above it. Null for everything else, whether or not it exists.
 *  What is in the trash is the owner's alone. */
function access(memberId: string, kind: Kind, id: string): Access<any> | null {
  const row = rowOf(kind, id);
  if (!row) return null;
  const line = chain(kind, row);
  if (line.some((x) => x.missing_at)) return null;
  const trashed = line.some((x) => x.trashed_at);
  if (row.user_id === memberId) return { row, owner: true, root: false, trashed };
  if (trashed) return null;
  const shared = line.map((x) => directShares(x.id).includes(memberId));
  if (!shared.some(Boolean)) return null;
  // The topmost share is where the member's view begins.
  return { row, owner: false, root: shared.lastIndexOf(true) === 0, trashed: false };
}
const live = (memberId: string, kind: Kind, id: string) => {
  const a = access(memberId, kind, id);
  return a && !a.trashed ? a : null;
};

/** Everyone an item is shared with, through itself or a folder above it. */
export function audience(kind: Kind, id: string): string[] {
  const row = rowOf(kind, id);
  return row ? [...new Set(chain(kind, row).flatMap((x) => directShares(x.id)))] : [];
}

/** Whether a place is where a project keeps its actions: programs, which run
 *  with the rights of whoever the project is (services/actions). They write
 *  them — in the app or on the disk — and nobody they share the folder with,
 *  nor Maurice when he arranges files (fileTools.ts, fileBatches.ts). */
export function taught(up: string | null, name: string): boolean {
  name = cleanName(name); // as it will be written, not as it was asked for
  for (let hops = 0; up && hops < 1000; hops++) {
    if (name.toLowerCase() === "actions" && db.query(`SELECT 1 FROM projects WHERE folder_id = ?`).get(up)) return true;
    const f = folderRow(up);
    if (!f) return false;
    ({ name, up } = f);
  }
  return false;
}

/** The folder one may put something in, and whose it is. `null` is one's own root. */
function destination(memberId: string, folderId: string | null): { owner: string } | null {
  if (folderId === null) return { owner: memberId };
  const a = live(memberId, "folder", folderId);
  return a && !a.row.whole ? { owner: a.row.user_id } : null;
}

// ── Listing ─────────────────────────────────────────────────────

/** An owner's tree, what the trash holds set apart. */
function treeOf(ownerId: string) {
  const folders = db.query(`SELECT ${FOLDER_FULL} FROM folders WHERE user_id = ? ORDER BY name`).all(ownerId) as Full<FolderRow>[];
  const files = db.query(`SELECT ${FILE_FULL} FROM files WHERE user_id = ? ORDER BY name`).all(ownerId) as FullFile[];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const within = (is: (f: Full<FolderRow>) => boolean) => {
    const seen = new Map<string, boolean>();
    const check = (id: string | null, hops = 0): boolean => {
      if (!id || hops > 1000) return false;
      const known = seen.get(id);
      if (known !== undefined) return known;
      const f = byId.get(id);
      const g = !!f && (is(f) || check(f.up, hops + 1));
      seen.set(id, g);
      return g;
    };
    return (id: string | null) => check(id);
  };
  const gone = within((f) => !!(f.trashed_at || f.missing_at)), binned = within((f) => !!f.trashed_at);
  return {
    folders: folders.filter((f) => !gone(f.id)),
    files: files.filter((f) => !f.trashed_at && !f.missing_at && !gone(f.up)),
    /** What was itself deleted — not what went along inside a folder. */
    trash: {
      folders: folders.filter((f) => f.trashed_at && !f.missing_at && !binned(f.up)),
      files: files.filter((f) => f.trashed_at && !f.missing_at && !binned(f.up)),
    },
  };
}
type Tree = ReturnType<typeof treeOf>;

const trimFolder = ({ user_id, added_by, trashed_at, up, ino, missing_at, ...f }: Full<FolderRow>): FolderRow => f;
const trimFile = ({ user_id, added_by, trashed_at, up, ino, missing_at, storage, mtime, hash, ...f }: FullFile): FileRow => f;

export interface SharedFolder extends FolderRow { owner_id: string; added_by: string | null }
export interface SharedFile extends FileRow { owner_id: string; added_by: string | null }

/** What others share with a member, each share's root at the top: the folder
 *  it sits in at its owner's is not shown, not even by its id. */
export function sharedWith(memberId: string): { folders: SharedFolder[]; files: SharedFile[] } {
  const rows = db.query(`SELECT item_id, owner_id FROM library_shares WHERE member_id = ?`).all(memberId) as { item_id: string; owner_id: string }[];
  const roots = new Map<string, Set<string>>();
  for (const r of rows) (roots.get(r.owner_id) ?? roots.set(r.owner_id, new Set()).get(r.owner_id)!).add(r.item_id);
  const out: { folders: SharedFolder[]; files: SharedFile[] } = { folders: [], files: [] };
  for (const [owner, ids] of roots) {
    if (owner === memberId) continue;
    const tree = treeOf(owner);
    const byId = new Map(tree.folders.map((f) => [f.id, f]));
    const inside = (id: string | null, hops = 0): boolean => {
      const f = id && hops < 1000 ? byId.get(id) : null;
      return !!f && (ids.has(f.id) || inside(f.up, hops + 1));
    };
    for (const f of tree.folders) {
      if (inside(f.id)) out.folders.push({ ...trimFolder(f), parent_id: inside(f.up) ? f.up : null, owner_id: owner, added_by: f.added_by });
    }
    for (const f of tree.files) {
      if (inside(f.up) || ids.has(f.id)) out.files.push({ ...trimFile(f), folder_id: inside(f.up) ? f.up : null, owner_id: owner, added_by: f.added_by });
    }
  }
  return out;
}

/** The member's own library: flat folders + files (the client nests them) + a summary. */
export function listLibrary(userId: string) {
  const tree = treeOf(userId);
  const folders = tree.folders.map(trimFolder);
  const files = tree.files.map(trimFile);
  const size = files.reduce((s, f) => s + (f.size_bytes || 0), 0);
  return { folders, files, summary: { count: files.length, size_bytes: size, quota_bytes: quotaOf(userId, heldBytes(userId)) } };
}

/** The whole of what a member sees: theirs, what they share and with whom,
 *  and — apart, so that an app from before sees no difference — what is
 *  shared with them. */
export function libraryView(userId: string) {
  const shares: Record<string, string[]> = {};
  for (const r of db.query(`SELECT item_id, member_id FROM library_shares WHERE owner_id = ? ORDER BY member_id`).all(userId) as { item_id: string; member_id: string }[]) {
    (shares[r.item_id] ??= []).push(r.member_id);
  }
  return { ...listLibrary(userId), shares, shared: sharedWith(userId) };
}

// ── Folders ─────────────────────────────────────────────────────

/** Would `folderId` end up inside itself under `parentId`? */
function insideItself(folderId: string, parentId: string | null): boolean {
  const parent = parentId ? folderRow(parentId) : null;
  return !!parent && chain("folder", parent).some((x) => x.id === folderId);
}

/** Null when the parent is not a folder this member may put things in. The
 *  name comes back as it was given: `name (2)` where it was taken. */
export function createFolder(userId: string, parentId: string | null, name: string): FolderRow | null {
  const dest = destination(userId, parentId);
  const clean = cleanName(name);
  if (!dest || !clean || (dest.owner !== userId && taught(parentId, clean))) return null;
  settle(dest.owner);
  const dir = dirOf(dest.owner, parentId);
  const free = freeName(dir, clean), path = join(dir, free);
  onDisk(() => mkdirSync(path));
  changes++;
  const id = crypto.randomUUID();
  db.run(`INSERT INTO folders (id, user_id, parent_id, name, added_by, ino, updated_at) VALUES (?, ?, ?, ?, ?, ?, datetime('now'))`,
    [id, dest.owner, parentId, free, userId, factsOf(path, "folder")?.ino ?? null]);
  return publicFolder(id);
}

export function updateFolder(userId: string, id: string, patch: { name?: string; parent_id?: string | null }): FolderRow | null {
  return change(userId, "folder", id, { name: patch.name, to: patch.parent_id }) ? publicFolder(id) : null;
}

export function updateFile(userId: string, id: string, patch: { name?: string; folder_id?: string | null }): FileRow | null {
  return change(userId, "file", id, { name: patch.name, to: patch.folder_id }) ? publicFile(id) : null;
}

/**
 * Rename or move. Someone the item is shared with does both inside what they
 * see, never to the root of the share itself, and never to a place where
 * others than its present audience would read it. An owner may move their own
 * item into a folder shared with them: it is then the folder owner's.
 */
export function change(userId: string, kind: Kind, id: string, patch: { name?: string; to?: string | null }): boolean {
  const a = live(userId, kind, id);
  if (!a || (patch.name === undefined && patch.to === undefined)) return false;
  if (!a.owner && a.root) return false;
  let name = patch.name === undefined ? undefined : cleanName(patch.name);
  if (name === "") return false;
  const moves = patch.to !== undefined && patch.to !== a.row.up;
  let owner = a.row.user_id as string;
  if (moves) {
    const dest = destination(userId, patch.to!);
    if (!dest) return false;
    if (kind === "folder" && insideItself(id, patch.to!)) return false;
    if (!a.owner) {
      if (dest.owner !== a.row.user_id) return false;
      const now = new Set(audience(kind, id));
      if (audience("folder", patch.to!).some((m) => !now.has(m))) return false;
    }
    owner = dest.owner;
  }
  if (!a.owner && taught(a.row.up, a.row.name)) return false;
  if (owner !== userId && taught(moves ? patch.to! : a.row.up, name ?? a.row.name)) return false;
  const handedOver = owner !== a.row.user_id;
  const binned = handedOver ? binnedIn(kind, id) : [];
  if (handedOver) {
    const weigh = (k: Kind, i: string) => subtree(k, i).files.reduce((s, f) => s + f.size_bytes, 0);
    const size = weigh(kind, id) - binned.reduce((s, x) => s + weigh(x.kind, x.id), 0);
    checkRoom(owner, usedBytes(owner), size);
  }
  settle(a.row.user_id);
  if (handedOver) settle(owner);
  const from = pathOf(rowOf(kind, id)!);
  if (!factsOf(from, kind)) { noticed(a.row.user_id); return false; } // moved by hand a moment ago
  const dir = dirOf(owner, moves ? patch.to! : a.row.up);
  const free = freeName(dir, name ?? a.row.name, from);
  if (free !== a.row.name) name = free;
  changes++;
  db.transaction(() => {
    if (name !== undefined) {
      db.run(`UPDATE ${kind}s SET name = ?, updated_at = datetime('now') WHERE id = ?`, [name, id]);
      // A file is told by its name: its kind follows, its bytes do not move.
      if (kind === "file") {
        const f = fileRow(id)!;
        const k = kindForName(name);
        if (k !== f.kind) db.run(`UPDATE files SET kind = ?, token_estimate = ? WHERE id = ?`, [k, k === "text" ? Math.ceil(f.size_bytes / 4) : null, id]);
      }
    }
    if (moves) {
      db.run(`UPDATE ${kind}s SET ${kind === "folder" ? "parent_id" : "folder_id"} = ?, updated_at = datetime('now') WHERE id = ?`, [patch.to!, id]);
    }
    if (handedOver) {
      // What was thrown away, and what a file held before, were never given:
      // they stay with who had them. The trash loses its place, not its owner.
      for (const x of binned) db.run(`UPDATE ${x.kind}s SET ${x.kind === "folder" ? "parent_id" : "folder_id"} = NULL WHERE id = ?`, [x.id]);
      const all = subtree(kind, id);
      for (const f of all.files) db.run(`UPDATE file_versions SET held_by = ? WHERE file_id = ? AND held_by IS NULL`, [f.user_id, f.id]);
      // Where nobody is named as having put it there, it was the owner: said
      // now, or their words would pass for the new owner's.
      for (const f of all.folders) db.run(`UPDATE folders SET added_by = COALESCE(added_by, user_id), user_id = ? WHERE id = ?`, [owner, f]);
      for (const f of all.files) db.run(`UPDATE files SET added_by = COALESCE(added_by, user_id), user_id = ? WHERE id = ?`, [owner, f.id]);
      // The new owner decides who else sees it, by their folder.
      for (const f of [...all.folders, ...all.files.map((x) => x.id)]) db.run(`DELETE FROM library_shares WHERE item_id = ?`, [f]);
    }
    // Last: when the disk will not, the rows stay as they were.
    moveOnDisk(from, join(dir, free));
  })();
  if (handedOver) makeRoom(owner);
  return true;
}

/** What a folder holds that was thrown away, the topmost of each. */
function binnedIn(kind: Kind, id: string): { kind: Kind; id: string }[] {
  if (kind === "file") return [];
  const out: { kind: Kind; id: string }[] = [], live = [id];
  for (let i = 0; i < live.length; i++) {
    for (const k of db.query(`SELECT 'folder' AS kind, id, trashed_at FROM folders WHERE parent_id = ?1 UNION ALL SELECT 'file', id, trashed_at FROM files WHERE folder_id = ?1`)
      .all(live[i]!) as { kind: Kind; id: string; trashed_at: string | null }[]) {
      if (k.trashed_at) out.push({ kind: k.kind, id: k.id });
      else if (k.kind === "folder" && !live.includes(k.id)) live.push(k.id);
    }
  }
  return out;
}
/** Each former content's bytes, and whose disk they are on. */
const storagesOf = (f: FullFile) => db.query(`SELECT storage, COALESCE(held_by, ?2) AS holder FROM file_versions WHERE file_id = ?1`).all(f.id, f.user_id) as { storage: string; holder: string }[];

/** An item and all it holds, trash included. */
function subtree(kind: Kind, id: string): { folders: string[]; files: FullFile[] } {
  if (kind === "file") { const f = fileRow(id); return { folders: [], files: f ? [f] : [] }; }
  const folders = [id];
  for (let i = 0; i < folders.length; i++) {
    for (const k of db.query(`SELECT id FROM folders WHERE parent_id = ?`).all(folders[i]!) as { id: string }[]) {
      if (!folders.includes(k.id)) folders.push(k.id);
    }
  }
  return { folders, files: folders.flatMap((f) => db.query(`SELECT ${FILE_FULL} FROM files WHERE folder_id = ?`).all(f) as FullFile[]) };
}

// ── Content ─────────────────────────────────────────────────────

/** The library is full: the file would take its owner past their quota. */
export class QuotaExceeded extends Error {
  constructor(readonly used: number, readonly quota: number) { super("quota exceeded"); }
}

/** What an owner's current files weigh. */
function usedBytes(ownerId: string): number {
  return treeOf(ownerId).files.reduce((s, f) => s + f.size_bytes, 0);
}

/** What an owner's files weigh, trash and former contents included. */
function heldBytes(ownerId: string): number {
  return (db.query(
    `SELECT (SELECT COALESCE(SUM(size_bytes), 0) FROM files WHERE user_id = ?1 AND missing_at IS NULL)
          + (SELECT COALESCE(SUM(v.size_bytes), 0) FROM file_versions v JOIN files f ON f.id = v.file_id WHERE COALESCE(v.held_by, f.user_id) = ?1) AS n`).get(ownerId) as { n: number }).n;
}
function checkRoom(ownerId: string, used: number, more: number): void {
  const quota = quotaOf(ownerId, heldBytes(ownerId));
  if (more > 0 && used + more > quota) throw new QuotaExceeded(used, quota);
}

/** What may still be put in a folder before something of its owner's has to go: former contents, the trash. */
export function roomLeft(folderId: string): number {
  const owner = folderRow(folderId)?.user_id; if (!owner) return 0;
  const held = heldBytes(owner);
  return quotaOf(owner, held) - held;
}

const drop = (ownerId: string, storage: string) => { try { rmSync(versionAt(ownerId, storage), { force: true }); } catch {} };

/**
 * Null when the folder is not one this member may put things in;
 * `QuotaExceeded` when the file would take the folder's owner past the quota
 * the library shows. In both cases nothing is written.
 */
export function saveFile(userId: string, folderId: string | null, name: string, buffer: Buffer): FileRow | null {
  const dest = destination(userId, folderId);
  const clean = cleanName(name) || "file";
  if (!dest || (dest.owner !== userId && taught(folderId, clean))) return null;
  checkRoom(dest.owner, usedBytes(dest.owner), buffer.length);
  settle(dest.owner);
  const id = crypto.randomUUID();
  const dir = dirOf(dest.owner, folderId);
  const free = freeName(dir, clean), path = join(dir, free);
  const incoming = incomingPath(dest.owner);
  onDisk(() => { writeFileSync(incoming, buffer); renameSync(incoming, path); });
  changes++;
  const at = factsOf(path, "file");
  const kind = kindForName(free);
  db.run(
    `INSERT INTO files (id, user_id, folder_id, name, kind, size_bytes, storage, ino, mtime, token_estimate, added_by, updated_at, content_at)
     VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, datetime('now'), datetime('now'))`,
    [id, dest.owner, folderId, free, kind, buffer.length, at?.ino ?? null, at?.mtime ?? null, kind === "text" ? estimateTokens(buffer) : null, userId],
  );
  makeRoom(dest.owner);
  return publicFile(id);
}

/** The extension former bytes are kept under: plain, whatever the name holds. */
const storageExt = (name: string) => { const e = extname(name); return /^\.[A-Za-z0-9]{1,12}$/.test(e) ? e : ""; };

export type Replaced = { ok: true; file: FileRow } | { ok: false; error: "not_found" } | { ok: false; error: "changed"; file: FileRow };

/**
 * New content for a file. `base` is the version the writer had in hand: when
 * the file has moved on since, nothing is written and the current state comes
 * back, for the client to keep both. The former content becomes a version.
 */
export function replaceContent(userId: string, id: string, buffer: Buffer, base?: number, author = userId): Replaced {
  const a = live(userId, "file", id);
  if (!a || (!a.owner && taught(a.row.up, a.row.name))) return { ok: false, error: "not_found" };
  settle(a.row.user_id);
  // Edited in place a moment ago, by a program on the machine itself: that is
  // the present content, and what the writer had in hand is not.
  const f = seenNow(fileRow(id)!);
  if (!f) return { ok: false, error: "not_found" };
  if (base !== undefined && base !== f.version) return { ok: false, error: "changed", file: trimFile(f) };
  const path = pathOf(f);
  if (f.size_bytes === buffer.length && existsSync(path) && readFileSync(path).equals(buffer)) return { ok: true, file: trimFile(f) };
  checkRoom(f.user_id, usedBytes(f.user_id), buffer.length - f.size_bytes);
  const storage = `${id}.${f.version}-${crypto.randomUUID().slice(0, 8)}${storageExt(f.name)}`;
  const kept = versionPath(f.user_id, storage), incoming = incomingPath(f.user_id);
  onDisk(() => {
    mkdirSync(join(kept, ".."), { recursive: true });
    writeFileSync(incoming, buffer);
    try { linkSync(path, kept); } catch { copyFileSync(path, kept); }
    renameSync(incoming, path);
  });
  changes++;
  const at = factsOf(path, "file");
  const formerAuthor = (db.query(`SELECT content_by FROM files WHERE id = ?`).get(id) as { content_by: string | null }).content_by ?? f.added_by;
  db.transaction(() => {
    db.run(`INSERT INTO file_versions (file_id, version, storage, size_bytes, author_id, written_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, f.version, storage, f.size_bytes, formerAuthor, f.content_at]);
    db.run(`UPDATE files SET version = version + 1, ino = ?, mtime = ?, size_bytes = ?, token_estimate = ?, content_by = ?,
              content_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      [at?.ino ?? null, at?.mtime ?? null, buffer.length, f.kind === "text" ? estimateTokens(buffer) : null, author, id]);
  })();
  makeRoom(f.user_id);
  return { ok: true, file: publicFile(id) };
}

/** The row as the disk has it now, taken up when it changed there. Null when
 *  the file is no longer where it was. */
function seenNow(f: FullFile): FullFile | null {
  const at = factsOf(pathOf(f), "file");
  if (!at) { noticed(f.user_id); return null; }
  if (f.mtime === null || (at.size === f.size_bytes && at.mtime === f.mtime)) return f;
  changes++;
  contentMoved(f, at);
  return fileRow(f.id)!;
}

/** Its content was written on the disk itself: the former one was not ours
 *  to keep, so the version moves and nothing else. */
function contentMoved(f: { id: string; name: string }, at: { ino: string; size: number; mtime: number }): void {
  db.run(`UPDATE files SET version = version + 1, ino = ?, mtime = ?, size_bytes = ?, token_estimate = ?, content_at = ?, updated_at = datetime('now') WHERE id = ?`,
    [at.ino, at.mtime, at.size, kindForName(f.name) === "text" ? Math.ceil(at.size / 4) : null, stamp(at.mtime), f.id]);
}
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

export interface FileVersion { version: number; size_bytes: number; author_id: string | null; written_at: string; replaced_at: string }

/** What a file held before, newest first. Null when the member cannot see it. */
export function listVersions(userId: string, id: string): FileVersion[] | null {
  if (!live(userId, "file", id)) return null;
  return db.query(`SELECT version, size_bytes, author_id, written_at, replaced_at FROM file_versions WHERE file_id = ? AND (held_by IS NULL OR held_by = ?) ORDER BY version DESC`).all(id, userId) as FileVersion[];
}

/** A former content this member may see: not what its file held at a former owner's, unless that is them. */
const formerContent = (userId: string, f: { id: string; user_id: string }, version: number): { path: string; author: string | null } | null => {
  const v = db.query(`SELECT storage, author_id, held_by FROM file_versions WHERE file_id = ? AND version = ? AND (held_by IS NULL OR held_by = ?)`)
    .get(f.id, version, userId) as { storage: string; author_id: string | null; held_by: string | null } | null;
  return v && { path: versionAt(v.held_by ?? f.user_id, v.storage), author: v.author_id };
};

/** Bring back a former content, as a new version: the present one is kept too. */
export function restoreVersion(userId: string, id: string, version: number): Replaced {
  const a = live(userId, "file", id);
  const former = a && formerContent(userId, a.row, version);
  if (!former || !existsSync(former.path)) return { ok: false, error: "not_found" };
  // The words are still whose they were, whoever brings them back.
  return replaceContent(userId, id, readFileSync(former.path), undefined, former.author ?? userId);
}

/** Where a file's bytes are, for whoever may see it: the owner — in the trash
 *  too — and those it is shared with. */
export function openFile(userId: string, id: string, version?: number): { name: string; kind: string; path: string; version: number; owner_id: string; added_by: string | null } | null {
  const a = access(userId, "file", id);
  if (!a) return null;
  const f = a.row as FullFile;
  const former = version === undefined || version === f.version ? null : formerContent(userId, f, version);
  if (version !== undefined && version !== f.version && !former) return null;
  const path = former ? former.path : filePath(f);
  if (!factsOf(path, "file")) { if (!former) noticed(f.user_id); return null; }
  return path ? { name: f.name, kind: f.kind, path, version: version ?? f.version, owner_id: f.user_id, added_by: f.added_by } : null;
}

/** A file's bytes + name for a context the member composes: their own files
 *  only. What is shared with them is read through the tools, where its
 *  owner's own yes to the provider is checked (services/fileTools.ts). */
export function readFile(userId: string, id: string): { name: string; kind: string; buffer: Buffer } | null {
  const f = fileRow(id);
  if (!f || f.user_id !== userId || !live(userId, "file", id)) return null;
  const path = filePath(f);
  return factsOf(path, "file") ? { name: f.name, kind: f.kind, buffer: readFileSync(path) } : null;
}

// ── The trash ───────────────────────────────────────────────────

/** To the trash, with all it holds. An owner anything of theirs; another
 *  member a file they added themselves. */
function trashItem(userId: string, kind: Kind, id: string): boolean {
  const a = live(userId, kind, id);
  if (!a || (!a.owner && (kind === "folder" || a.root || a.row.added_by !== userId || taught(a.row.up, a.row.name)))) return false;
  settle(a.row.user_id);
  const row = rowOf(kind, id)!, from = pathOf(row);
  changes++;
  if (!factsOf(from, kind)) { noticed(row.user_id); return false; }
  db.transaction(() => {
    db.run(`UPDATE ${kind}s SET trashed_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), updated_at = datetime('now') WHERE id = ?`, [id]);
    moveOnDisk(from, pathOf(rowOf(kind, id)!));
  })();
  makeRoom(a.row.user_id);
  return true;
}
export const deleteFolder = (userId: string, id: string): boolean => trashItem(userId, "folder", id);
export const deleteFile = (userId: string, id: string): boolean => trashItem(userId, "file", id);

/** An item as a member sees it now: its name and the folder it is in. */
export function itemNow(userId: string, kind: Kind, id: string): { name: string; up: string | null; owner: boolean } | null {
  const a = live(userId, kind, id);
  return a && { name: a.row.name, up: a.root ? null : a.row.up, owner: a.owner };
}

/** To the trash, a folder of one's own with nothing in it — no file at any
 *  depth, listed or not. False when it holds something. */
export function clearEmpty(userId: string, id: string): boolean {
  const a = live(userId, "folder", id);
  if (!a?.owner || a.row.whole) return false;
  settle(a.row.user_id);
  const holds = (dir: string): boolean => readdirSync(dir, { withFileTypes: true }).some((e) =>
    e.isDirectory() ? holds(join(dir, e.name)) : e.name !== ".DS_Store" && e.name !== ".localized");
  try { if (holds(pathOf(folderRow(id)!))) return false; } catch { return false; }
  return trashItem(userId, "folder", id);
}

/** Where an item is on the disk now, in the trash too. Undefined when it is
 *  not there to be found; null for one that is no longer known. */
export function diskPlace(kind: Kind, id: string): string | null | undefined {
  const row = rowOf(kind, id);
  if (!row) return null;
  try { const at = kind === "file" ? filePath(row as FullFile) : pathOf(row); return factsOf(at, kind) ? at : undefined; } catch { return undefined; }
}

/** Two files of the same content have the same hash. Kept with the row, and
 *  worked out again when the content has moved, or when asked to (`anew`).
 *  Null when it cannot be read. */
export async function hashOf(userId: string, id: string, anew = false): Promise<string | null> {
  const a = live(userId, "file", id);
  if (!a) return null;
  const f = a.row as FullFile, mark = `${f.size_bytes}:${f.mtime}:`;
  if (!anew && f.hash?.startsWith(mark)) return f.hash;
  try {
    const h = new Bun.CryptoHasher("sha256");
    for await (const chunk of Bun.file(filePath(f)).stream()) h.update(chunk);
    const hash = mark + h.digest("hex");
    db.run(`UPDATE files SET hash = ? WHERE id = ?`, [hash, id]);
    return hash;
  } catch { return null; }
}

export interface TrashEntry { kind: Kind; id: string; name: string; size_bytes: number; trashed_at: string; goes_at: string }

export function listTrash(userId: string): TrashEntry[] {
  const { folders, files } = treeOf(userId).trash;
  const entry = (kind: Kind, r: Full<FolderRow> | FullFile): TrashEntry => ({
    kind, id: r.id, name: r.name, size_bytes: subtree(kind, r.id).files.reduce((s, f) => s + f.size_bytes, 0),
    trashed_at: r.trashed_at!, goes_at: new Date(Date.parse(`${r.trashed_at!.replace(" ", "T")}Z`) + KEEP_DAYS * 86400_000).toISOString().slice(0, 19).replace("T", " "),
  });
  return [...folders.map((f) => entry("folder", f)), ...files.map((f) => entry("file", f))].sort((a, b) => (a.trashed_at < b.trashed_at ? 1 : -1));
}

/** Back where it was, or at the top when that folder is gone too. */
export function restoreItem(userId: string, id: string): boolean {
  const kind: Kind | null = folderRow(id)?.user_id === userId ? "folder" : fileRow(id)?.user_id === userId ? "file" : null;
  const row = kind && rowOf(kind, id);
  if (!kind || !row?.trashed_at) return false;
  const size = subtree(kind, id).files.filter((f) => f.id === id || !f.trashed_at).reduce((s, f) => s + f.size_bytes, 0);
  checkRoom(userId, usedBytes(userId), size);
  settle(userId);
  const at = rowOf(kind, id)!, from = pathOf(at);
  if (!factsOf(from, kind)) return false;
  const up = at.up && destination(userId, at.up)?.owner === userId ? at.up : null;
  const dir = dirOf(userId, up), name = freeName(dir, at.name);
  changes++;
  // Asked back: no longer a provisional thing (services/attachments.ts).
  for (const f of subtree(kind, id).files) db.run(`DELETE FROM attachments WHERE file_id = ?`, [f.id]);
  db.transaction(() => {
    db.run(`UPDATE ${kind}s SET trashed_at = NULL, name = ?, ${kind === "folder" ? "parent_id" : "folder_id"} = ?, updated_at = datetime('now') WHERE id = ?`, [name, up, id]);
    moveOnDisk(from, join(dir, name));
  })();
  try { rmSync(trashDir(userId, id), { recursive: true, force: true }); } catch {}
  return true;
}

/** For good: rows, former contents, shares, and the bytes in the trash. Of
 *  something that went missing there are none left to remove. */
function purge(kind: Kind, id: string): void {
  const all = subtree(kind, id);
  const owner = rowOf(kind, id)!.user_id;
  const versions = all.files.flatMap(storagesOf);
  const legacy = all.files.filter((f) => f.storage).map((f) => join(legacyDir, basename(f.storage)));
  const binned = [...all.folders.map((f) => folderRow(f)!), ...all.files].filter((x) => x.trashed_at).map((x) => trashDir(owner, x.id));
  changes++;
  db.transaction(() => {
    for (const x of [...all.folders, ...all.files.map((f) => f.id)]) db.run(`DELETE FROM library_shares WHERE item_id = ?`, [x]);
    db.run(`DELETE FROM ${kind}s WHERE id = ?`, [id]); // the cascades take what it holds
  })();
  versions.forEach((v) => drop(v.holder, v.storage));
  for (const p of [...binned, ...legacy]) try { rmSync(p, { recursive: true, force: true }); } catch {}
}

/** Empty the trash, or remove one thing from it. Returns how many went. */
export function emptyTrash(userId: string, id?: string): number {
  const going = listTrash(userId).filter((t) => !id || t.id === id);
  for (const t of going) purge(t.kind, t.id);
  return going.length;
}

const dropVersion = (ownerId: string, v: { file_id: string; version: number; storage: string }) => {
  db.run(`DELETE FROM file_versions WHERE file_id = ? AND version = ?`, [v.file_id, v.version]);
  drop(ownerId, v.storage);
};

/** Keep what an owner has on disk within their quota: former contents and the
 *  trash go first, oldest first; a current file never does. */
function makeRoom(ownerId: string): void {
  const held = heldBytes(ownerId);
  const versions = db.query(
    `SELECT v.file_id, v.version, v.storage, v.size_bytes, v.replaced_at AS at FROM file_versions v JOIN files f ON f.id = v.file_id WHERE COALESCE(v.held_by, f.user_id) = ?`,
  ).all(ownerId) as { file_id: string; version: number; storage: string; size_bytes: number; at: string }[];
  let over = held - quotaOf(ownerId, held);
  if (over <= 0) return;
  const past = [
    ...versions.map((v) => ({ at: v.at, size: v.size_bytes, go: () => dropVersion(ownerId, v) })),
    ...listTrash(ownerId).map((t) => ({ at: t.trashed_at, size: t.size_bytes, go: () => purge(t.kind, t.id) })),
  ].sort((a, b) => (a.at < b.at ? -1 : 1));
  for (const p of past) {
    if (over <= 0) break;
    p.go();
    over -= p.size;
  }
}

/** What is past its thirty days. Run at start and every hour (index.ts). */
export function sweepLibrary(now = Date.now()): number {
  const before = new Date(now - KEEP_DAYS * 86400_000).toISOString().slice(0, 19).replace("T", " ");
  let n = 0;
  for (const kind of ["folder", "file"] as const) {
    for (const r of db.query(`SELECT id FROM ${kind}s WHERE trashed_at < ?1 OR missing_at < ?1`).all(before) as { id: string }[]) {
      // An owner whose disk is unplugged is left for another hour.
      try { if (rowOf(kind, r.id)) { purge(kind, r.id); n++; } } catch (e) { if (!(e instanceof LibraryUnavailable)) throw e; }
    }
  }
  const old = db.query(`SELECT v.file_id, v.version, v.storage, COALESCE(v.held_by, f.user_id) AS user_id FROM file_versions v JOIN files f ON f.id = v.file_id WHERE v.replaced_at < ?`).all(before) as { file_id: string; version: number; storage: string; user_id: string }[];
  for (const v of old) try { rootOf(v.user_id); dropVersion(v.user_id, v); n++; } catch (e) { if (!(e instanceof LibraryUnavailable)) throw e; }
  db.run(`DELETE FROM library_batches WHERE created_at < ?`, [before]);
  return n;
}

// ── Sharing ─────────────────────────────────────────────────────

/** Whose an item is, when it is theirs and not in the trash. */
function ownItem(ownerId: string, id: string): Kind | null {
  if (live(ownerId, "folder", id)?.owner) return "folder";
  if (live(ownerId, "file", id)?.owner) return "file";
  return null;
}

/** The owner shares an item with a member. The caller checks who they are. */
export function shareItem(ownerId: string, id: string, memberId: string): boolean {
  const kind = ownItem(ownerId, id);
  if (!kind || memberId === ownerId) return false;
  db.run(`INSERT OR IGNORE INTO library_shares (item_id, kind, owner_id, member_id) VALUES (?, ?, ?, ?)`, [id, kind, ownerId, memberId]);
  return true;
}

/** The owner takes a member out, or a member takes themselves out. */
export function unshareItem(actorId: string, id: string, memberId: string): boolean {
  return db.query(`SELECT 1 FROM library_shares WHERE item_id = ? AND member_id = ? AND (owner_id = ? OR member_id = ?)`).get(id, memberId, actorId, actorId)
    ? (db.run(`DELETE FROM library_shares WHERE item_id = ? AND member_id = ?`, [id, memberId]), true)
    : false;
}

// ── What Maurice does not read ──────────────────────────────────

/** Its owner marks a folder private, or no longer. */
export function setPrivate(ownerId: string, id: string, is: boolean): FolderRow | null {
  if (!live(ownerId, "folder", id)?.owner) return null;
  db.run(`UPDATE folders SET private = ?, updated_at = datetime('now') WHERE id = ?`, [is ? 1 : 0, id]);
  return publicFolder(id);
}

/** The folders marked private and all those below them: an owner's, or everyone's. */
export function closedFolders(ownerId?: string): Set<string> {
  return new Set((db.query(
    `WITH RECURSIVE p(id) AS (SELECT id FROM folders WHERE private = 1 AND (?1 IS NULL OR user_id = ?1) UNION SELECT f.id FROM folders f JOIN p ON f.parent_id = p.id) SELECT id FROM p`,
  ).all(ownerId ?? null) as { id: string }[]).map((r) => r.id));
}

/** Whether a file is in one of them. Asked of the file, not of a listing: the
 *  folder a shared file sits in is not shown to whom it is shared with. */
export function isClosed(fileId: string, closed = closedFolders()): boolean {
  const up = fileRow(fileId)?.up;
  return !!up && closed.has(up);
}

/** Who wrote what a file holds now, where it is known. */
export function writerOf(fileId: string): string | null {
  return (db.query(`SELECT COALESCE(content_by, added_by) AS who FROM files WHERE id = ?`).get(fileId) as { who: string | null } | null)?.who ?? null;
}

// ── What was done by hand ───────────────────────────────────────

const noticedOwners = new Set<string>();
let onNotice: ((ownerId: string) => void) | null = null;
/** The disk is not as the rows say: to be looked at (services/libraryWatch.ts). */
function noticed(ownerId: string): void { noticedOwners.add(ownerId); onNotice?.(ownerId); }
export const whenNoticed = (f: (ownerId: string) => void) => { onNotice = f; };

export interface Synced { added: number; moved: number; changed: number; missing: number }

/** A file gone this long and back under its name is the same one: a program
 *  that saves by deleting and writing anew. Later, it is another file, and
 *  does not take over who the former one was shared with. */
const SAME_NAME_MS = 120_000;

/**
 * Take up what was done on the disk itself — in the Finder, by a program, by
 * a copy put back. An item moved or renamed by hand stays the same item, with
 * its shares and its former contents: it is told by its inode. What is no
 * longer there is marked missing, never deleted.
 */
export async function syncLibrary(ownerId: string): Promise<Synced> {
  for (let tries = 0; ; tries++) {
    if (!db.query(`SELECT 1 FROM users WHERE id = ?`).get(ownerId)) return { added: 0, moved: 0, changed: 0, missing: 0 };
    settle(ownerId);
    const before = changes;
    const seen = await walk(rootOf(ownerId));
    // Something was changed here while the disk was being read: look again.
    if (changes !== before) { if (tries < 5) continue; noticed(ownerId); return { added: 0, moved: 0, changed: 0, missing: 0 }; }
    noticedOwners.delete(ownerId);
    return db.transaction(() => takeUp(ownerId, seen))();
  }
}

type Known = { id: string; kind: Kind; row: Full<FolderRow> | FullFile; path: string | null };

function takeUp(ownerId: string, { entries, unread }: { entries: Entry[]; unread: string[] }): Synced {
  const out: Synced = { added: 0, moved: 0, changed: 0, missing: 0 };
  const folders = db.query(`SELECT ${FOLDER_FULL} FROM folders WHERE user_id = ?`).all(ownerId) as Full<FolderRow>[];
  const files = db.query(`SELECT ${FILE_FULL} FROM files WHERE user_id = ? AND storage = ''`).all(ownerId) as FullFile[];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const places = new Map<string, string | null>();
  /** From the top of the member's folder; null in the trash, or lost with it. */
  const placeIn = (f: Full<FolderRow>, hops = 0): string | null => {
    if (places.has(f.id)) return places.get(f.id)!;
    const up = f.up ? byId.get(f.up) : null;
    const above = !f.up ? "" : up && hops < 1000 ? placeIn(up, hops + 1) : null;
    const at = f.trashed_at || above === null ? null : above ? join(above, f.name) : f.name;
    places.set(f.id, at);
    return at;
  };
  const inTrash = (up: string | null): boolean => { for (let f = up ? byId.get(up) : undefined, n = 0; f && n < 1000; f = f.up ? byId.get(f.up) : undefined, n++) if (f.trashed_at) return true; return false; };
  const known: Known[] = [
    ...folders.filter((f) => !f.trashed_at && !inTrash(f.up)).map((f) => ({ id: f.id, kind: "folder" as const, row: f, path: placeIn(f) })),
    ...files.filter((f) => !f.trashed_at && !inTrash(f.up)).map((f) => {
      const up = f.up ? byId.get(f.up) : null, above = up ? placeIn(up) : f.up ? null : "";
      return { id: f.id, kind: "file" as const, row: f, path: above === null ? null : above ? join(above, f.name) : f.name };
    }),
  ];

  // Which entry is which row. First what has not moved; then a name that now
  // holds something new (a program's way of saving), unless what it holds is
  // known from elsewhere; then what is known by its inode; then a copy.
  const left = new Set(known);
  const rowFor = new Map<Entry, Known>();
  const take = (e: Entry, k: Known | undefined) => { if (!k || !left.has(k) || k.kind !== e.kind) return false; left.delete(k); rowFor.set(e, k); return true; };
  const byPath = new Map(known.filter((k) => k.path !== null && !k.row.missing_at).map((k) => [k.path!, k]));
  const byIno = new Map(known.filter((k) => k.row.ino).map((k) => [`${k.kind}:${k.row.ino}`, k]));
  const inoOf = (e: Entry) => byIno.get(`${e.kind}:${e.ino}`);
  for (const e of entries) { const k = byPath.get(e.path); if (k?.row.ino === e.ino) take(e, k); }
  for (const e of entries) if (!rowFor.has(e)) { const k = inoOf(e); if (!k || !left.has(k)) take(e, byPath.get(e.path)); }
  for (const e of entries) if (!rowFor.has(e)) take(e, inoOf(e));
  const recent = Date.now() - SAME_NAME_MS;
  const lost = new Map<string, Known>(), lostAt = new Map<string, Known>();
  for (const k of left) {
    if (k.kind === "file") { const f = k.row as FullFile; if (f.mtime !== null && f.size_bytes) lost.set(`${f.name}/${f.size_bytes}/${f.mtime}`, k); }
    if (k.path && k.row.missing_at && Date.parse(`${k.row.missing_at.replace(" ", "T")}Z`) > recent) lostAt.set(k.path, k);
  }
  for (const e of entries) if (!rowFor.has(e)) take(e, lost.get(`${e.name}/${e.size}/${e.mtime}`)) || take(e, lostAt.get(e.path));

  const idAt = new Map<string, string>([["", ""]]);
  for (const e of entries) {
    const up = idAt.get(e.up);
    if (up === undefined) continue;
    const parent = up || null;
    const k = rowFor.get(e);
    if (e.kind === "folder") {
      const f = k?.row as Full<FolderRow> | undefined;
      const id = f?.id ?? crypto.randomUUID();
      idAt.set(e.path, id);
      if (!f) {
        db.run(`INSERT INTO folders (id, user_id, parent_id, name, whole, ino, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
          [id, ownerId, parent, e.name, e.whole ? 1 : 0, e.ino, stamp(e.birth)]);
        out.added++;
      } else if (f.up !== parent || f.name !== e.name || f.ino !== e.ino || !!f.whole !== e.whole || f.missing_at) {
        db.run(`UPDATE folders SET parent_id = ?, name = ?, whole = ?, ino = ?, missing_at = NULL, updated_at = datetime('now') WHERE id = ?`, [parent, e.name, e.whole ? 1 : 0, e.ino, id]);
        if (f.up !== parent || f.name !== e.name) out.moved++;
      }
      continue;
    }
    const f = k?.row as FullFile | undefined;
    const kind = kindForName(e.name);
    const tokens = kind === "text" ? Math.ceil(e.size / 4) : null;
    if (!f) {
      db.run(`INSERT INTO files (id, user_id, folder_id, name, kind, size_bytes, storage, ino, mtime, token_estimate, created_at, updated_at, content_at) VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, datetime('now'), ?)`,
        [crypto.randomUUID(), ownerId, parent, e.name, kind, e.size, e.ino, e.mtime, tokens, stamp(e.birth), stamp(e.mtime)]);
      out.added++;
      continue;
    }
    if (f.up !== parent || f.name !== e.name || f.missing_at) {
      db.run(`UPDATE files SET folder_id = ?, name = ?, kind = ?, token_estimate = ?, missing_at = NULL, updated_at = datetime('now') WHERE id = ?`, [parent, e.name, kind, tokens, f.id]);
      if (f.up !== parent || f.name !== e.name) out.moved++;
    }
    // An archive keeps whole seconds: put back from one, it is the same file.
    const same = f.mtime === null || (f.size_bytes === e.size && (f.mtime === e.mtime || (e.mtime % 1000 === 0 && Math.floor(f.mtime / 1000) * 1000 === e.mtime)));
    if (!same) { contentMoved({ id: f.id, name: e.name }, e); out.changed++; }
    else if (f.ino !== e.ino || f.mtime !== e.mtime) db.run(`UPDATE files SET ino = ?, mtime = ? WHERE id = ?`, [e.ino, e.mtime, f.id]);
  }
  for (const k of left) {
    if (k.row.missing_at || (k.path !== null && unread.some((u) => isIn(join("/", k.path!), join("/", u))))) continue;
    db.run(`UPDATE ${k.kind}s SET missing_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`, [k.id]);
    out.missing++;
  }
  return out;
}

/** Every file of an owner's that is on the disk, for the archive a member
 *  takes away: `path` is the one they know it under, and `.trash/<id>/…` for
 *  what is in the trash. */
export function filesToTake(ownerId: string): { id: string; path: string; at: string }[] {
  const rows = db.query(`SELECT ${FILE_FULL} FROM files WHERE user_id = ? AND missing_at IS NULL`).all(ownerId) as FullFile[];
  if (!rows.length) return [];
  settle(ownerId);
  const root = rootOf(ownerId);
  return rows.flatMap((r) => {
    const f = fileRow(r.id)!, at = pathOf(f);
    return factsOf(at, "file") ? [{ id: f.id, at, path: relative(root, at).replace(join(PRIVATE, "trash"), ".trash") }] : [];
  });
}
