// A member's file library: nestable folders + files stored on disk under
// <dataDir>/files/<id><ext>, and what they share of it with other members.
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
// Nothing is lost at once. A replaced file keeps its former content and a
// deleted one goes to the trash, both for thirty days — less if the owner's
// quota runs out, the oldest going first. The quota refuses only what the
// current files would exceed: the past never stands in the way of a new file.
import { join, extname, basename } from "path";
import { mkdirSync, writeFileSync, readFileSync, unlinkSync, existsSync } from "fs";
import db, { dataDir } from "../db";

export const filesDir = join(dataDir, "files");
mkdirSync(filesDir, { recursive: true });

export const KEEP_DAYS = 30;

/** A member's quota: 5 GB, or what `MAURICE_FILES_QUOTA_BYTES` says. Read
 *  when asked, not when this module loads. */
function quotaBytes(): number {
  return Number(process.env.MAURICE_FILES_QUOTA_BYTES) || 5 * 1024 * 1024 * 1024;
}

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
type Full<T> = T & { user_id: string; added_by: string | null; trashed_at: string | null; up: string | null };
type FullFile = Full<FileRow> & { storage: string };

const FOLDER_COLS = `id, parent_id, name, created_at, COALESCE(updated_at, created_at) AS updated_at`;
const FILE_COLS = `id, folder_id, name, kind, size_bytes, token_estimate, created_at, version,
  COALESCE(content_at, created_at) AS content_at, COALESCE(updated_at, created_at) AS updated_at`;
const FOLDER_FULL = `${FOLDER_COLS}, parent_id AS up, user_id, added_by, trashed_at`;
const FILE_FULL = `${FILE_COLS}, folder_id AS up, user_id, added_by, trashed_at, storage`;

const folderRow = (id: string) => db.query(`SELECT ${FOLDER_FULL} FROM folders WHERE id = ?`).get(id) as Full<FolderRow> | null;
const fileRow = (id: string) => db.query(`SELECT ${FILE_FULL} FROM files WHERE id = ?`).get(id) as FullFile | null;
const rowOf = (kind: Kind, id: string) => (kind === "folder" ? folderRow(id) : fileRow(id)) as Full<FolderRow> | FullFile | null;
const publicFolder = (id: string) => db.query(`SELECT ${FOLDER_COLS} FROM folders WHERE id = ?`).get(id) as FolderRow;
const publicFile = (id: string) => db.query(`SELECT ${FILE_COLS} FROM files WHERE id = ?`).get(id) as FileRow;

/** A name as it is kept: one line, no path in it. Clients that mirror the
 *  library write it on a disk. */
export function cleanName(raw: unknown): string {
  const name = String(raw ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[/\\]/g, "-").trim().slice(0, 240);
  return name === "." || name === ".." ? "" : name;
}

// ── Who may do what ─────────────────────────────────────────────

/** An item and the folders above it, itself first. */
function chain(kind: Kind, row: { id: string; up: string | null }): { kind: Kind; id: string; trashed_at: string | null }[] {
  const out = [{ kind, id: row.id, trashed_at: (row as any).trashed_at ?? null }];
  for (let at = row.up, hops = 0; at && hops < 1000; hops++) {
    const f = folderRow(at);
    if (!f) break;
    out.push({ kind: "folder", id: f.id, trashed_at: f.trashed_at });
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

/** The folder one may put something in, and whose it is. `null` is one's own root. */
function destination(memberId: string, folderId: string | null): { owner: string } | null {
  if (folderId === null) return { owner: memberId };
  const a = live(memberId, "folder", folderId);
  return a ? { owner: a.row.user_id } : null;
}

// ── Listing ─────────────────────────────────────────────────────

/** An owner's tree, what the trash holds set apart. */
function treeOf(ownerId: string) {
  const folders = db.query(`SELECT ${FOLDER_FULL} FROM folders WHERE user_id = ? ORDER BY name`).all(ownerId) as Full<FolderRow>[];
  const files = db.query(`SELECT ${FILE_FULL} FROM files WHERE user_id = ? ORDER BY name`).all(ownerId) as FullFile[];
  const byId = new Map(folders.map((f) => [f.id, f]));
  const seen = new Map<string, boolean>();
  const gone = (id: string | null, hops = 0): boolean => {
    if (!id || hops > 1000) return false;
    const known = seen.get(id);
    if (known !== undefined) return known;
    const f = byId.get(id);
    const g = !!f && (!!f.trashed_at || gone(f.up, hops + 1));
    seen.set(id, g);
    return g;
  };
  return {
    folders: folders.filter((f) => !gone(f.id)),
    files: files.filter((f) => !f.trashed_at && !gone(f.up)),
    /** What was itself deleted — not what went along inside a folder. */
    trash: {
      folders: folders.filter((f) => f.trashed_at && !gone(f.up)),
      files: files.filter((f) => f.trashed_at && !gone(f.up)),
    },
  };
}
type Tree = ReturnType<typeof treeOf>;

const trimFolder = ({ user_id, added_by, trashed_at, up, ...f }: Full<FolderRow>): FolderRow => f;
const trimFile = ({ user_id, added_by, trashed_at, up, storage, ...f }: FullFile): FileRow => f;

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
  return { folders, files, summary: { count: files.length, size_bytes: size, quota_bytes: quotaBytes() } };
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

/** Null when the parent is not a folder this member may put things in. */
export function createFolder(userId: string, parentId: string | null, name: string): FolderRow | null {
  const dest = destination(userId, parentId);
  const clean = cleanName(name);
  if (!dest || !clean) return null;
  const id = crypto.randomUUID();
  db.run(`INSERT INTO folders (id, user_id, parent_id, name, added_by, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'))`, [id, dest.owner, parentId, clean, userId]);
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
function change(userId: string, kind: Kind, id: string, patch: { name?: string; to?: string | null }): boolean {
  const a = live(userId, kind, id);
  if (!a || (patch.name === undefined && patch.to === undefined)) return false;
  if (!a.owner && a.root) return false;
  const name = patch.name === undefined ? undefined : cleanName(patch.name);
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
  const handedOver = owner !== a.row.user_id;
  if (handedOver) {
    const size = subtree(kind, id).files.reduce((s, f) => s + f.size_bytes, 0);
    const used = usedBytes(owner);
    if (used + size > quotaBytes()) throw new QuotaExceeded(used, quotaBytes());
  }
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
      const all = subtree(kind, id);
      for (const f of all.folders) db.run(`UPDATE folders SET user_id = ? WHERE id = ?`, [owner, f]);
      for (const f of all.files) db.run(`UPDATE files SET user_id = ? WHERE id = ?`, [owner, f.id]);
      // The new owner decides who else sees it, by their folder.
      for (const f of [...all.folders, ...all.files.map((x) => x.id)]) db.run(`DELETE FROM library_shares WHERE item_id = ?`, [f]);
    }
  })();
  if (handedOver) makeRoom(owner);
  return true;
}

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

const drop = (storage: string) => { try { unlinkSync(join(filesDir, basename(storage))); } catch {} };

/**
 * Null when the folder is not one this member may put things in;
 * `QuotaExceeded` when the file would take the folder's owner past the quota
 * the library shows. In both cases nothing is written.
 */
export function saveFile(userId: string, folderId: string | null, name: string, buffer: Buffer): FileRow | null {
  const dest = destination(userId, folderId);
  const clean = cleanName(name) || "file";
  if (!dest) return null;
  const used = usedBytes(dest.owner);
  if (used + buffer.length > quotaBytes()) throw new QuotaExceeded(used, quotaBytes());
  const id = crypto.randomUUID();
  const storage = `${id}${storageExt(clean)}`;
  writeFileSync(join(filesDir, storage), buffer);
  const kind = kindForName(clean);
  db.run(
    `INSERT INTO files (id, user_id, folder_id, name, kind, size_bytes, storage, token_estimate, added_by, updated_at, content_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
    [id, dest.owner, folderId, clean, kind, buffer.length, storage, kind === "text" ? estimateTokens(buffer) : null, userId],
  );
  makeRoom(dest.owner);
  return publicFile(id);
}

/** The extension the bytes are kept under: plain, whatever the name holds. */
const storageExt = (name: string) => { const e = extname(name); return /^\.[A-Za-z0-9]{1,12}$/.test(e) ? e : ""; };

export type Replaced = { ok: true; file: FileRow } | { ok: false; error: "not_found" } | { ok: false; error: "changed"; file: FileRow };

/**
 * New content for a file. `base` is the version the writer had in hand: when
 * the file has moved on since, nothing is written and the current state comes
 * back, for the client to keep both. The former content becomes a version.
 */
export function replaceContent(userId: string, id: string, buffer: Buffer, base?: number): Replaced {
  const a = live(userId, "file", id);
  if (!a) return { ok: false, error: "not_found" };
  const f = a.row as FullFile;
  if (base !== undefined && base !== f.version) return { ok: false, error: "changed", file: trimFile(f) };
  const path = join(filesDir, f.storage);
  if (f.size_bytes === buffer.length && existsSync(path) && readFileSync(path).equals(buffer)) return { ok: true, file: trimFile(f) };
  const used = usedBytes(f.user_id) - f.size_bytes;
  if (used + buffer.length > quotaBytes()) throw new QuotaExceeded(used + f.size_bytes, quotaBytes());
  const storage = `${id}.${f.version + 1}-${crypto.randomUUID().slice(0, 8)}${storageExt(f.name)}`;
  writeFileSync(join(filesDir, storage), buffer);
  const author = (db.query(`SELECT content_by FROM files WHERE id = ?`).get(id) as { content_by: string | null }).content_by ?? f.added_by;
  db.transaction(() => {
    db.run(`INSERT INTO file_versions (file_id, version, storage, size_bytes, author_id, written_at) VALUES (?, ?, ?, ?, ?, ?)`,
      [id, f.version, f.storage, f.size_bytes, author, f.content_at]);
    db.run(`UPDATE files SET version = version + 1, storage = ?, size_bytes = ?, token_estimate = ?, content_by = ?,
              content_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`,
      [storage, buffer.length, f.kind === "text" ? estimateTokens(buffer) : null, userId, id]);
  })();
  makeRoom(f.user_id);
  return { ok: true, file: publicFile(id) };
}

export interface FileVersion { version: number; size_bytes: number; author_id: string | null; written_at: string; replaced_at: string }

/** What a file held before, newest first. Null when the member cannot see it. */
export function listVersions(userId: string, id: string): FileVersion[] | null {
  if (!live(userId, "file", id)) return null;
  return db.query(`SELECT version, size_bytes, author_id, written_at, replaced_at FROM file_versions WHERE file_id = ? ORDER BY version DESC`).all(id) as FileVersion[];
}

const versionStorage = (id: string, version: number) =>
  (db.query(`SELECT storage FROM file_versions WHERE file_id = ? AND version = ?`).get(id, version) as { storage: string } | null)?.storage ?? null;

/** Bring back a former content, as a new version: the present one is kept too. */
export function restoreVersion(userId: string, id: string, version: number): Replaced {
  const kept = live(userId, "file", id) ? versionStorage(id, version) : null;
  const path = kept && join(filesDir, basename(kept));
  if (!path || !existsSync(path)) return { ok: false, error: "not_found" };
  return replaceContent(userId, id, readFileSync(path));
}

/** Where a file's bytes are, for whoever may see it: the owner — in the trash
 *  too — and those it is shared with. */
export function openFile(userId: string, id: string, version?: number): { name: string; kind: string; path: string; version: number; owner_id: string; added_by: string | null } | null {
  const a = access(userId, "file", id);
  if (!a) return null;
  const f = a.row as FullFile;
  const storage = version === undefined || version === f.version ? f.storage : versionStorage(id, version);
  const path = storage && join(filesDir, basename(storage));
  return path && existsSync(path) ? { name: f.name, kind: f.kind, path, version: version ?? f.version, owner_id: f.user_id, added_by: f.added_by } : null;
}

/** A file's bytes + name for a context the member composes: their own files
 *  only. What is shared with them is read through the tools, where its
 *  owner's own yes to the provider is checked (services/fileTools.ts). */
export function readFile(userId: string, id: string): { name: string; kind: string; buffer: Buffer } | null {
  const f = fileRow(id);
  if (!f || f.user_id !== userId || !live(userId, "file", id)) return null;
  const path = join(filesDir, f.storage);
  return existsSync(path) ? { name: f.name, kind: f.kind, buffer: readFileSync(path) } : null;
}

// ── The trash ───────────────────────────────────────────────────

/** To the trash, with all it holds. An owner anything of theirs; another
 *  member a file they added themselves. */
function trashItem(userId: string, kind: Kind, id: string): boolean {
  const a = live(userId, kind, id);
  if (!a || (!a.owner && (kind === "folder" || a.root || a.row.added_by !== userId))) return false;
  db.run(`UPDATE ${kind}s SET trashed_at = strftime('%Y-%m-%d %H:%M:%f', 'now'), updated_at = datetime('now') WHERE id = ?`, [id]);
  makeRoom(a.row.user_id);
  return true;
}
export const deleteFolder = (userId: string, id: string): boolean => trashItem(userId, "folder", id);
export const deleteFile = (userId: string, id: string): boolean => trashItem(userId, "file", id);

export interface TrashEntry { kind: Kind; id: string; name: string; size_bytes: number; trashed_at: string; goes_at: string }

export function listTrash(userId: string): TrashEntry[] {
  const { folders, files } = treeOf(userId).trash;
  const entry = (kind: Kind, r: Full<FolderRow> | FullFile): TrashEntry => ({
    kind, id: r.id, name: r.name, size_bytes: subtree(kind, r.id).files.reduce((s, f) => s + f.size_bytes, 0),
    trashed_at: r.trashed_at!, goes_at: new Date(Date.parse(`${r.trashed_at!.replace(" ", "T")}Z`) + KEEP_DAYS * 86400_000).toISOString().slice(0, 19).replace("T", " "),
  });
  return [...folders.map((f) => entry("folder", f)), ...files.map((f) => entry("file", f))].sort((a, b) => (a.trashed_at < b.trashed_at ? 1 : -1));
}

/** Back where it was. */
export function restoreItem(userId: string, id: string): boolean {
  const kind: Kind | null = folderRow(id)?.user_id === userId ? "folder" : fileRow(id)?.user_id === userId ? "file" : null;
  const row = kind && rowOf(kind, id);
  if (!kind || !row?.trashed_at) return false;
  const size = subtree(kind, id).files.filter((f) => f.id === id || !f.trashed_at).reduce((s, f) => s + f.size_bytes, 0);
  const used = usedBytes(userId);
  if (used + size > quotaBytes()) throw new QuotaExceeded(used, quotaBytes());
  db.run(`UPDATE ${kind}s SET trashed_at = NULL, updated_at = datetime('now') WHERE id = ?`, [id]);
  return true;
}

/** For good: rows, bytes, former contents and shares. */
function purge(kind: Kind, id: string): void {
  const all = subtree(kind, id);
  const storages = all.files.flatMap((f) => [f.storage, ...(db.query(`SELECT storage FROM file_versions WHERE file_id = ?`).all(f.id) as { storage: string }[]).map((v) => v.storage)]);
  db.transaction(() => {
    for (const x of [...all.folders, ...all.files.map((f) => f.id)]) db.run(`DELETE FROM library_shares WHERE item_id = ?`, [x]);
    db.run(`DELETE FROM ${kind}s WHERE id = ?`, [id]); // the cascades take what it holds
  })();
  storages.forEach(drop);
}

/** Empty the trash, or remove one thing from it. Returns how many went. */
export function emptyTrash(userId: string, id?: string): number {
  const going = listTrash(userId).filter((t) => !id || t.id === id);
  for (const t of going) purge(t.kind, t.id);
  return going.length;
}

const dropVersion = (v: { file_id: string; version: number; storage: string }) => {
  db.run(`DELETE FROM file_versions WHERE file_id = ? AND version = ?`, [v.file_id, v.version]);
  drop(v.storage);
};

/** Keep what an owner has on disk within their quota: former contents and the
 *  trash go first, oldest first; a current file never does. */
function makeRoom(ownerId: string): void {
  const files = (db.query(`SELECT COALESCE(SUM(size_bytes), 0) AS n FROM files WHERE user_id = ?`).get(ownerId) as { n: number }).n;
  const versions = db.query(
    `SELECT v.file_id, v.version, v.storage, v.size_bytes, v.replaced_at AS at FROM file_versions v JOIN files f ON f.id = v.file_id WHERE f.user_id = ?`,
  ).all(ownerId) as { file_id: string; version: number; storage: string; size_bytes: number; at: string }[];
  let over = files + versions.reduce((s, v) => s + v.size_bytes, 0) - quotaBytes();
  if (over <= 0) return;
  const past = [
    ...versions.map((v) => ({ at: v.at, size: v.size_bytes, go: () => dropVersion(v) })),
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
    for (const r of db.query(`SELECT id FROM ${kind}s WHERE trashed_at IS NOT NULL AND trashed_at < ?`).all(before) as { id: string }[]) {
      if (rowOf(kind, r.id)) { purge(kind, r.id); n++; }
    }
  }
  const old = db.query(`SELECT file_id, version, storage FROM file_versions WHERE replaced_at < ?`).all(before) as { file_id: string; version: number; storage: string }[];
  for (const v of old) { dropVersion(v); n++; }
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
