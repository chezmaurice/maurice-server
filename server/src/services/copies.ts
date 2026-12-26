// The same file kept twice (26 December 2026). Of each set of identical files
// one is kept and the others are offered to the member as spare copies, to
// send to the trash from the app — nothing goes unless they say so. In a
// library that is worked in by hand on a Mac, the spare ones also carry a
// Finder tag, so that they are found there.
//
// Identical means byte for byte, compared here: nothing is sent anywhere.
// Folders closed to Maurice are left out, and so is what is attached to
// conversations, which goes by itself.
import { readdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import db from "../db";
import { apartFolders, inUse } from "./attachments";
import { memberLocale } from "./domainBriefs";
import { audience, closedFolders, deleteFile, deleteFolder, diskPlace, hashOf, listLibrary, type FileRow, type FolderRow } from "./files";
import { ignored, placeOf } from "./libraryDisk";

export interface CopyGroup {
  hash: string; size_bytes: number;
  /** The one that stays, and those that may go. */
  keep: string; spare: string[];
  /** Among `spare`, those whose name says another document: "28.pdf" with the
   *  content of "27.pdf". One was likely saved in the place of the other, which
   *  may be missing: never tagged, and for the member to look at. */
  doubt: string[];
  /** The member said they want them all: `spare` is empty. */
  all: boolean; files: string[];
}
export interface Copies {
  groups: CopyGroup[];
  /** Folders all of whose files are spare: they go as one thing. */
  folders: { id: string; files: string[] }[];
  /** Files not compared yet. */
  pending: number;
  /** The Finder tag's name, where it is put. */
  label: string | null;
  /** Where that library is, for an app on the same Mac to show an item in the
   *  Finder; null where the member does not work in the folder itself. */
  place: { host: string; root: string } | null;
}

/** Words of a name or a folder that say it is the lesser one. */
const LESSER = /(^|[^\p{L}])(copie|copies|copy|copia|kopie|kopia|backup|bak|sauvegarde|old|vieux|vieille|ancien|anciens|archive|archives|tmp|temp|doublons?|duplicates?|downloads?|t[ée]l[ée]chargements?)([^\p{L}]|$)|\(\d{1,2}\)(\.[^.]*)?$/iu;

/** Whether two names say the same thing with another number — a statement and
 *  the next — rather than a copy's "(1)" or "copy 2". */
export function otherNumber(a: string, b: string): boolean {
  const bare = (n: string) => n.normalize("NFC").toLowerCase().replace(/\s*\(\d{1,2}\)(?=\.[^.]*$|$)/, "").replace(/([\s_-]*(copie|copy|copia|kopie|cópia))+([\s_-]*\d{1,2})?(?=\.[^.]*$|$)/, "");
  const [x, y] = [bare(a), bare(b)], cut = (n: string) => n.replace(/\d+/g, "#");
  const numbers = (n: string) => (n.match(/\d+/g) ?? []).map(Number).join(",");
  return cut(x) === cut(y) && numbers(x) !== numbers(y);
}

const wanted = (memberId: string) => new Map((db.query(`SELECT hash, keep_file, keep_all FROM library_copies WHERE member_id = ?`).all(memberId) as { hash: string; keep_file: string | null; keep_all: number }[]).map((r) => [r.hash, r]));

/** `within` bounds the time spent reading files; what is hashed is kept. */
export async function copiesOf(memberId: string, within = Infinity): Promise<Copies> {
  const { folders, files } = listLibrary(memberId);
  const folderOf = new Map(folders.map((f) => [f.id, f]));
  const above = (id: string | null): FolderRow[] => {
    const out: FolderRow[] = [];
    for (let f = id ? folderOf.get(id) : undefined; f && out.length < 1000; f = f.parent_id ? folderOf.get(f.parent_id) : undefined) out.push(f);
    return out;
  };
  const closed = closedFolders(memberId), apart = apartFolders(memberId, folders.map((f) => ({ id: f.id, up: f.parent_id })));
  const out = (f: FileRow) => !!f.folder_id && (closed.has(f.folder_id) || apart.has(f.folder_id));

  const bySize = new Map<number, FileRow[]>();
  for (const f of files) if (f.size_bytes && !out(f)) (bySize.get(f.size_bytes) ?? bySize.set(f.size_bytes, []).get(f.size_bytes)!).push(f);
  const until = Date.now() + within, same = new Map<string, FileRow[]>();
  let pending = 0;
  for (const [, xs] of [...bySize].filter(([, xs]) => xs.length > 1).sort((a, b) => b[0] - a[0])) for (const f of xs) {
    if (Date.now() > until) { pending++; continue; }
    const h = (await hashOf(memberId, f.id))?.split(":").pop();
    if (h) (same.get(h) ?? same.set(h, []).get(h)!).push(f);
  }

  const used = inUse(memberId), choice = wanted(memberId);
  // The best first. By the place rather than file by file, so that of two
  // folders with the same things in them one is kept whole.
  const rank = (f: FileRow) => {
    const line = above(f.folder_id), names = [...line.map((x) => x.name).reverse(), f.name];
    return {
      shared: audience("file", f.id).length, used: [f.id, ...line.map((x) => x.id)].some((id) => used.has(id)),
      lesser: names.filter((n) => LESSER.test(n)).length, depth: line.length, path: names.join("\0"), // below any letter: "Bank" before "Bank 2"
    };
  };
  const groups: CopyGroup[] = [], spare = new Set<string>();
  for (const [hash, xs] of same) {
    if (xs.length < 2) continue;
    const said = choice.get(hash), all = said?.keep_all === 1;
    const ranked = xs.map((f) => ({ f, r: rank(f) })).sort((a, b) =>
      Number(b.f.id === said?.keep_file) - Number(a.f.id === said?.keep_file)
      || b.r.shared - a.r.shared || Number(b.r.used) - Number(a.r.used) || a.r.lesser - b.r.lesser || b.r.depth - a.r.depth
      || (a.r.path < b.r.path ? -1 : 1));
    const keep = ranked[0]!.f, seenBy = new Set(audience("file", keep.id));
    // One that a project or a recent conversation uses stays, and so does one
    // shared with somebody who does not see the one that is kept.
    const may = all ? [] : ranked.slice(1).filter(({ f, r }) => !r.used && audience("file", f.id).every((m) => seenBy.has(m))).map(({ f }) => f.id);
    if (!all && !may.length) continue;
    const doubt = may.filter((id) => { const f = xs.find((x) => x.id === id)!; return xs.some((x) => otherNumber(x.name, f.name)); });
    may.forEach((id) => { if (!doubt.includes(id)) spare.add(id); });
    groups.push({ hash, size_bytes: keep.size_bytes, keep: keep.id, spare: may, doubt, all, files: ranked.map(({ f }) => f.id) });
  }
  groups.sort((a, b) => b.size_bytes * b.spare.length - a.size_bytes * a.spare.length || (a.hash < b.hash ? -1 : 1));
  return { groups, folders: wholeFolders(memberId, folders, files, spare, (id) => closed.has(id) || apart.has(id) || used.has(id)), pending, ...(labelled(memberId) ? { label: labelFor(memberId), place: { host: hostname(), root: placeOf(memberId)! } } : { label: null, place: null }) };
}

/** The topmost folders that hold two spare copies or more and nothing else. */
function wholeFolders(memberId: string, folders: FolderRow[], files: FileRow[], spare: Set<string>, not: (id: string) => boolean): Copies["folders"] {
  if (!spare.size) return [];
  const kids = new Map<string, FolderRow[]>(), held = new Map<string, FileRow[]>();
  for (const f of folders) if (f.parent_id) (kids.get(f.parent_id) ?? kids.set(f.parent_id, []).get(f.parent_id)!).push(f);
  for (const f of files) if (f.folder_id) (held.get(f.folder_id) ?? held.set(f.folder_id, []).get(f.folder_id)!).push(f);
  const special = new Set((db.query(
    `SELECT item_id AS id FROM library_shares WHERE owner_id = ? UNION SELECT folder_id FROM accounting_folders`).all(memberId) as { id: string }[]).map((r) => r.id));
  /** What it holds when that is all spare, else null. */
  const all = (f: FolderRow, hops = 0): string[] | null => {
    if (hops > 1000 || f.whole || not(f.id) || special.has(f.id)) return null;
    const out: string[] = [];
    for (const x of held.get(f.id) ?? []) { if (!spare.has(x.id)) return null; out.push(x.id); }
    for (const k of kids.get(f.id) ?? []) { const under = all(k, hops + 1); if (!under) return null; out.push(...under); }
    return out;
  };
  const found: Copies["folders"] = [];
  const walk = (f: FolderRow) => {
    const ids = all(f);
    if (ids && ids.length > 1 && !holdsUnlisted(f.id)) found.push({ id: f.id, files: ids });
    else for (const k of kids.get(f.id) ?? []) walk(k);
  };
  for (const f of folders) if (!f.parent_id) walk(f);
  return found;
}

/** Whether there is something on the disk that the library does not list. */
function holdsUnlisted(folderId: string): boolean {
  const look = (dir: string): boolean => readdirSync(dir, { withFileTypes: true }).some((e) =>
    e.isDirectory() && !ignored(e.name) ? look(join(dir, e.name)) : e.name !== ".DS_Store" && e.name !== ".localized" && (ignored(e.name) || !e.isFile()));
  try { const at = diskPlace("folder", folderId); return !at || look(at); } catch { return true; }
}

/** Which one is kept, or that all are; `keep` null forgets what was said. */
export async function chooseCopy(memberId: string, hash: string, what: { keep?: string | null; all?: boolean }): Promise<boolean> {
  const g = (await copiesOf(memberId)).groups.find((x) => x.hash === hash);
  if (!g || (what.keep && !g.files.includes(what.keep))) return false;
  if (!what.all && !what.keep) db.run(`DELETE FROM library_copies WHERE member_id = ? AND hash = ?`, [memberId, hash]);
  else db.run(
    `INSERT INTO library_copies (member_id, hash, keep_file, keep_all) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (member_id, hash) DO UPDATE SET keep_file = ?3, keep_all = ?4`,
    [memberId, hash, what.all ? null : what.keep!, what.all ? 1 : 0]);
  return true;
}

/** Spare copies to the trash, among those named. Each is read again first,
 *  with the one that is kept: what has changed since it was shown stays. */
export async function trashCopies(memberId: string, ids: string[]): Promise<{ trashed: number; left: number }> {
  const asked = new Set(ids), now = await copiesOf(memberId), going = new Set<string>();
  for (const g of now.groups) {
    const some = g.spare.filter((id) => asked.has(id));
    if (!some.length || (await hashOf(memberId, g.keep, true))?.split(":").pop() !== g.hash) continue;
    for (const id of some) if ((await hashOf(memberId, id, true))?.split(":").pop() === g.hash) going.add(id);
  }
  let trashed = 0;
  for (const f of now.folders) if (f.files.every((id) => going.has(id)) && deleteFolder(memberId, f.id)) {
    trashed += f.files.length;
    f.files.forEach((id) => going.delete(id));
  }
  for (const id of going) if (deleteFile(memberId, id)) trashed++;
  return { trashed, left: asked.size - trashed };
}

// ── In the Finder ───────────────────────────────────────────────

const LABEL: Record<string, string> = {
  fr: "Copie en trop", en: "Spare copy", de: "Überzählige Kopie", es: "Copia de más", it: "Copia in più", nl: "Overtollige kopie", pt: "Cópia a mais",
};
const ORANGE = 7;
const TAGS = "com.apple.metadata:_kMDItemUserTags";
export const labelFor = (memberId: string) => LABEL[memberLocale(memberId)] ?? LABEL.en!;
/** Only where somebody works in the folder itself, on a Mac. */
const labelled = (memberId: string) => process.platform === "darwin" && placeOf(memberId) !== null;

async function run(cmd: string[], stdin?: Uint8Array | string): Promise<Buffer | null> {
  const p = Bun.spawn(cmd, { stdin: stdin === undefined ? "ignore" : Buffer.from(stdin as any), stdout: "pipe", stderr: "ignore" });
  const out = Buffer.from(await new Response(p.stdout).arrayBuffer());
  return (await p.exited) === 0 ? out : null;
}

/** The tags of an item as the Finder keeps them, "name\ncolour" each. Null
 *  when they are there and cannot be read: they are then left alone. */
export async function finderTags(path: string): Promise<string[] | null> {
  const names = await run(["/usr/bin/xattr", path]);
  if (!names) return null;
  if (!names.toString().split("\n").includes(TAGS)) return [];
  const hex = await run(["/usr/bin/xattr", "-px", TAGS, path]);
  const json = hex && await run(["/usr/bin/plutil", "-convert", "json", "-o", "-", "-"], Buffer.from(hex.toString().replace(/\s/g, ""), "hex"));
  try { const t = JSON.parse(json!.toString()); return Array.isArray(t) && t.every((x) => typeof x === "string") ? t : null; } catch { return null; }
}
async function setFinderTags(path: string, tags: string[]): Promise<boolean> {
  if (!tags.length) return !!(await run(["/usr/bin/xattr", "-d", TAGS, path]));
  const plist = await run(["/usr/bin/plutil", "-convert", "binary1", "-o", "-", "-"], JSON.stringify(tags));
  return !!plist && !!(await run(["/usr/bin/xattr", "-wx", TAGS, plist.toString("hex"), path]));
}
const nameIn = (tag: string) => tag.split("\n")[0]!;

/** Put Maurice's tag on an item, or take it off; the member's own stay. */
async function mark(path: string, label: string, on: boolean): Promise<boolean> {
  const tags = await finderTags(path);
  if (!tags) return false;
  const has = tags.some((t) => nameIn(t) === label);
  if (has === on) return true;
  return setFinderTags(path, on ? [...tags, `${label}\n${ORANGE}`] : tags.filter((t) => nameIn(t) !== label));
}

const busy = new Map<string, Promise<void>>(), again = new Set<string>();

/**
 * Bring the tags in step with what is spare now. What was tagged is written
 * down, so that a tag the member takes off stays off, and so that the last
 * one left of a file never keeps a tag that says it can go.
 */
export function refreshLabels(memberId: string): Promise<void> {
  if (!labelled(memberId)) return Promise.resolve();
  const now = busy.get(memberId);
  if (now) { again.add(memberId); return now.then(() => busy.get(memberId)); }
  const p = relabel(memberId).catch((e) => console.warn(`[files] tags: ${(e as Error).message}`)).finally(() => {
    busy.delete(memberId);
    if (again.delete(memberId)) void refreshLabels(memberId);
  });
  busy.set(memberId, p);
  return p;
}

async function relabel(memberId: string): Promise<void> {
  const { groups, folders } = await copiesOf(memberId);
  const label = labelFor(memberId), inFolder = new Set(folders.flatMap((f) => f.files));
  const want = new Map<string, "folder" | "file">([
    ...folders.map((f) => [f.id, "folder"] as const),
    ...groups.flatMap((g) => g.spare.filter((id) => !g.doubt.includes(id))).filter((id) => !inFolder.has(id)).map((id) => [id, "file"] as const),
  ]);
  const has = new Map((db.query(`SELECT item_id, kind, label FROM library_labels WHERE member_id = ?`).all(memberId) as { item_id: string; kind: "folder" | "file"; label: string }[]).map((r) => [r.item_id, r]));
  let on = 0, off = 0;
  // Off first: a tag that no longer holds is the one that could do harm.
  for (const [id, r] of has) if (!want.has(id) || r.label !== label) {
    const at = diskPlace(r.kind, id);
    // Not on the disk now: it may come back, and is seen to then.
    if (at === undefined || (at && !(await mark(at, r.label, false)))) continue;
    db.run(`DELETE FROM library_labels WHERE item_id = ?`, [id]);
    has.delete(id); off++;
  }
  for (const [id, kind] of want) if (!has.has(id)) {
    const at = diskPlace(kind, id);
    if (!at || !(await mark(at, label, true))) continue;
    db.run(`INSERT OR REPLACE INTO library_labels (item_id, member_id, kind, label) VALUES (?, ?, ?, ?)`, [id, memberId, kind, label]);
    on++;
  }
  if (on + off) console.log(`[files] spare copies tagged for the Finder: ${on} on, ${off} off`);
}
