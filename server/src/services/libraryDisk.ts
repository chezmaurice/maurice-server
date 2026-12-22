// Where a member's library is on the disk: plain folders and files, under the
// names the member sees. The disk is what counts; the rows of `folders` and
// `files` index it, and carry what a disk cannot say — who else sees an item,
// what a file held before, who added it. A member who leaves with the folder
// leaves with everything, in order.
//
//   <the member's folder>/…              what they see
//   <the member's folder>/.maurice/      owner, trash/<id>/…, versions/…, incoming/
//
// The folder is <dataDir>/library/<username>, or the place the machine's
// operator gave it (`library_places`, scripts/files-place.ts) — a folder of
// one's own disk, open in the Finder. No route sets it.
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import db, { dataDir } from "../db";

export const libraryDir = join(dataDir, "library");
/** Where bytes were kept under opaque names until 22 December 2026, and where
 *  an imported archive still leaves them for settle() (services/files.ts). */
export const legacyDir = join(dataDir, "files");
export const PRIVATE = ".maurice";

/** The member's folder is not there: a disk unplugged, a folder moved away.
 *  Nothing is written and nothing is taken for deleted until it is back. */
export class LibraryUnavailable extends Error {
  constructor() { super("the library's folder is not available"); }
}
/** The disk would not do it: a locked file, a name too long, no space. */
export class DiskRefused extends Error {
  constructor(readonly reason: string) { super(`the disk refused: ${reason}`); }
}

export function placeOf(ownerId: string): string | null {
  return (db.query(`SELECT dir FROM library_places WHERE member_id = ?`).get(ownerId) as { dir: string } | null)?.dir ?? null;
}

const ownerFile = (root: string) => join(root, PRIVATE, "owner");
const ownerIn = (root: string): string | null => { try { return readFileSync(ownerFile(root), "utf8").trim(); } catch { return null; } };

const roots = new Map<string, string>();

function findRoot(ownerId: string): string {
  const placed = placeOf(ownerId);
  if (placed) return placed;
  const known = roots.get(ownerId);
  if (known) return known;
  const user = db.query(`SELECT username FROM users WHERE id = ?`).get(ownerId) as { username: string } | null;
  const plain = user && /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$/.test(user.username) ? user.username : ownerId.replace(/[^A-Za-z0-9-]/g, "-");
  let root = join(libraryDir, plain);
  // Two names a disk does not tell apart ("Ada", "ada") are two members.
  if (existsSync(root) && ownerIn(root) !== ownerId) root = join(libraryDir, `${plain}-${Bun.hash(ownerId).toString(36)}`);
  return root;
}

/** The member's folder, made if they have none yet. A folder that was there
 *  and is not any more is not made again: that would pass for an empty one. */
export function rootOf(ownerId: string): string {
  const root = findRoot(ownerId);
  if (ownerIn(root) === ownerId) { roots.set(ownerId, root); return root; }
  const known = placeOf(ownerId) !== null || db.query(
    `SELECT 1 FROM files WHERE user_id = ?1 AND ino IS NOT NULL AND missing_at IS NULL
     UNION ALL SELECT 1 FROM folders WHERE user_id = ?1 AND ino IS NOT NULL AND missing_at IS NULL LIMIT 1`).get(ownerId);
  if (known) throw new LibraryUnavailable();
  openRoot(root, ownerId);
  roots.set(ownerId, root);
  return root;
}

export function openRoot(root: string, ownerId: string): void {
  mkdirSync(join(root, PRIVATE), { recursive: true });
  writeFileSync(ownerFile(root), `${ownerId}\n`);
}

/** A member's folder if it is there, for it to be removed or archived. */
export function libraryOf(ownerId: string): { root: string; placed: boolean } | null {
  const root = findRoot(ownerId);
  return ownerIn(root) === ownerId ? { root, placed: placeOf(ownerId) !== null } : null;
}

/** Forget where folders were found: a member erased, a place changed. */
export const forgetRoot = (ownerId: string) => { roots.delete(ownerId); };

export const trashDir = (ownerId: string, itemId: string) => join(rootOf(ownerId), PRIVATE, "trash", basename(itemId));
export const versionPath = (ownerId: string, storage: string) => join(rootOf(ownerId), PRIVATE, "versions", basename(storage));
export const incomingPath = (ownerId: string) => {
  const dir = join(rootOf(ownerId), PRIVATE, "incoming");
  mkdirSync(dir, { recursive: true });
  return join(dir, crypto.randomUUID());
};

/** An owner's quota: 5 GB, or what `MAURICE_FILES_QUOTA_BYTES` says. On a
 *  place of their own it is the room their disk has, less a reserve. */
export function quotaOf(ownerId: string, held: number): number {
  const place = placeOf(ownerId);
  if (place) {
    try { const s = statfsSync(place); return Math.max(0, held + s.bavail * s.bsize - 2 * 1024 ** 3); } catch { return held; }
  }
  return Number(process.env.MAURICE_FILES_QUOTA_BYTES) || 5 * 1024 ** 3;
}

// ── Names ───────────────────────────────────────────────────────

/** A name as it is kept: one line, no path in it, not a hidden one, and short
 *  enough for a disk (255 bytes) with room for " (2)". */
export function cleanName(raw: unknown): string {
  const name = String(raw ?? "").normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[/\\]/g, "-").trim();
  if (/^\.*$/.test(name)) return "";
  const shown = name.replace(/^\./, "_");
  if (Buffer.byteLength(shown) <= 240) return shown;
  const ext = Buffer.byteLength(extname(shown)) <= 20 ? extname(shown) : "";
  let stem = [...shown.slice(0, shown.length - ext.length)];
  while (Buffer.byteLength(stem.join("")) + Buffer.byteLength(ext) > 240) stem = stem.slice(0, -1);
  return stem.join("").trimEnd() + ext;
}

/** What the library leaves alone: hidden files, and what programs drop beside
 *  the ones they have open. It stays on the disk and moves with its folder. */
export const ignored = (name: string) => name.startsWith(".") || name.startsWith("~$") || name === "Icon\r" || /\.(crdownload|part|download)$/i.test(name);

const PACKAGE = /\.(app|bundle|framework|photoslibrary|photolibrary|musiclibrary|tvlibrary|imovielibrary|fcpbundle|logicx|band|key|pages|numbers|rtfd|xcodeproj|xcworkspace|playground|sparsebundle|vmwarevm|pvm|utm|lrdata|lrlibrary|scriv|dtbase2|download)$/i;
/** A folder that is one thing — a program's own, a repository: moved whole,
 *  never opened up, nothing put into it. */
const isWhole = (name: string, held: string[]) => PACKAGE.test(name) || name === "node_modules" || held.includes(".git");

/** `name`, or `name (2)`… when something else in `dir` bears it. */
export function freeName(dir: string, name: string, self?: string): string {
  const taken = (n: string) => {
    let at; try { at = lstatSync(join(dir, n)); } catch { return false; }
    if (!self) return true;
    try { const s = lstatSync(self); return !(s.ino === at.ino && s.dev === at.dev); } catch { return true; }
  };
  if (!taken(name)) return name;
  const ext = extname(name), stem = name.slice(0, name.length - ext.length);
  for (let n = 2; ; n++) if (!taken(`${stem} (${n})${ext}`)) return `${stem} (${n})${ext}`;
}

// ── Moving, reading ─────────────────────────────────────────────

const refused = (e: any): never => { throw e?.code ? new DiskRefused(String(e.code)) : e; };

/** Never over something that is there. */
export function moveOnDisk(from: string, to: string): void {
  try {
    if (from === to) return;
    mkdirSync(dirname(to), { recursive: true });
    try { renameSync(from, to); } catch (e: any) {
      if (e?.code !== "EXDEV") throw e;
      cpSync(from, to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      rmSync(from, { recursive: true, force: true });
    }
  } catch (e) { refused(e); }
}

export const onDisk = <T>(f: () => T): T => { try { return f(); } catch (e) { return refused(e); } };

export interface Facts { ino: string; size: number; mtime: number; birth: number }
/** What tells an item again after it was moved by hand: its inode, with the
 *  time it was made, as some disks give a number out again. */
const facts = (s: { ino: number; size: number; mtimeMs: number; birthtimeMs: number }): Facts =>
  ({ ino: `${s.ino}:${Math.round(s.birthtimeMs)}`, size: s.size, mtime: Math.round(s.mtimeMs), birth: Math.round(s.birthtimeMs) });

export function factsOf(path: string, kind: "folder" | "file"): Facts | null {
  try { const s = lstatSync(path); return (kind === "file" ? s.isFile() : s.isDirectory()) ? facts(s) : null; } catch { return null; }
}

export interface Entry extends Facts { path: string; up: string; name: string; kind: "folder" | "file"; whole: boolean }

/** Everything under a member's folder, folders before what they hold. Links
 *  are not followed: one could lead into another member's folder. `unread`
 *  are the folders that would not open, about which nothing is known. */
export async function walk(root: string): Promise<{ entries: Entry[]; unread: string[] }> {
  const entries: Entry[] = [], unread: string[] = [];
  const folderAt = new Map<string, Entry>();
  const queue = [""];
  for (let i = 0; i < queue.length; i++) {
    const dir = queue[i]!;
    let held;
    try { held = await readdir(join(root, dir), { withFileTypes: true }); } catch (e: any) {
      if (!dir) throw new LibraryUnavailable();
      if (e?.code !== "ENOENT") unread.push(dir);
      continue;
    }
    if (dir) {
      const self = folderAt.get(dir);
      if (self && isWhole(self.name, held.map((h) => h.name))) { self.whole = true; continue; }
    }
    const kept = held.filter((h) => !ignored(h.name) && (h.isFile() || h.isDirectory()));
    for (let n = 0; n < kept.length; n += 64) {
      const some = await Promise.all(kept.slice(n, n + 64).map(async (h) => {
        const path = dir ? `${dir}${sep}${h.name}` : h.name;
        try {
          const s = await lstat(join(root, path));
          const kind = s.isDirectory() ? "folder" as const : s.isFile() ? "file" as const : null;
          return kind && { ...facts(s), path, up: dir, name: h.name, kind, whole: false };
        } catch (e: any) { if (e?.code !== "ENOENT") unread.push(path); return null; }
      }));
      for (const e of some) if (e) {
        entries.push(e);
        if (e.kind === "folder") { folderAt.set(e.path, e); queue.push(e.path); }
      }
    }
  }
  return { entries, unread };
}

/** Whether `path` is `dir` or in it. */
export const isIn = (path: string, dir: string) => { const r = relative(resolve(dir), resolve(path)); return r === "" || (!r.startsWith("..") && !r.startsWith(sep)); };
