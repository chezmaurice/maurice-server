// A project's place on the disk (26 December 2026): one folder of the
// member's own library, and what of the rest of the library belongs in it.
//
// What belongs is said by kinds of document (documents/kinds.ts), chosen by
// the member or by Maurice at their word, and looked up in the cards of what
// has been read: no model is asked, nothing is sent anywhere. A folder nearly
// all of whose documents are of those kinds is proposed as it is, with the
// order the member gave it; elsewhere the documents are proposed one by one.
// Nothing moves here but what the member names, and all of it is undone in
// one go (services/fileBatches.ts).
import { hostname } from "node:os";
import db from "../db";
import { apartFolders } from "./attachments";
import { copiesOf } from "./copies";
import { isKind, KINDS, kindName, ACCOUNTING_KINDS, type Kind } from "./documents/kinds";
import { readingOn } from "./documents/reading";
import { memberLocale } from "./domainBriefs";
import { keepBatch, type Done } from "./fileBatches";
import {
  audience, cleanName, closedFolders, createFolder, diskPlace, itemNow, listLibrary, taught, updateFile, updateFolder,
  DiskRefused, QuotaExceeded, type FolderRow,
} from "./files";
import { placeOf } from "./libraryDisk";
import { getUser } from "./users";

export interface ProjectFolder {
  id: string; name: string;
  /** The names of the folders it is in, from the top. */
  path: string[];
  files: number;
  /** Who else sees it. */
  shared_with: string[];
  /** Where it is, for an app on the same Mac to show it in the Finder. */
  place: { host: string; path: string } | null;
}

const row = (memberId: string, projectId: string) =>
  db.query(`SELECT id, name, folder_id, gather_json FROM projects WHERE id = ? AND member_id = ?`).get(projectId, memberId) as
    { id: string; name: string; folder_id: string | null; gather_json: string | null } | null;

/** The project's folder as it is now; null while it has none, or while that
 *  one is in the trash or gone from the disk. */
export function projectFolder(memberId: string, folderId: string | null): ProjectFolder | null {
  if (!folderId) return null;
  const up = db.query(
    `WITH RECURSIVE a(id, name, parent_id, gone, n) AS (
       SELECT id, name, parent_id, trashed_at IS NOT NULL OR missing_at IS NOT NULL, 0 FROM folders WHERE id = ?1 AND user_id = ?2
       UNION ALL SELECT f.id, f.name, f.parent_id, f.trashed_at IS NOT NULL OR f.missing_at IS NOT NULL, a.n + 1 FROM folders f JOIN a ON f.id = a.parent_id WHERE a.n < 1000)
     SELECT name, gone FROM a ORDER BY n DESC`,
  ).all(folderId, memberId) as { name: string; gone: number }[];
  if (!up.length || up.some((f) => f.gone)) return null;
  const { n } = db.query(
    `WITH RECURSIVE b(id) AS (SELECT ?1 UNION SELECT f.id FROM folders f JOIN b ON f.parent_id = b.id WHERE f.trashed_at IS NULL AND f.missing_at IS NULL)
     SELECT COUNT(*) AS n FROM files WHERE folder_id IN (SELECT id FROM b) AND trashed_at IS NULL AND missing_at IS NULL`,
  ).get(folderId) as { n: number };
  const path = process.platform === "darwin" && placeOf(memberId) !== null ? diskPlace("folder", folderId) : null;
  return {
    id: folderId, name: up.at(-1)!.name, path: up.slice(0, -1).map((f) => f.name), files: n,
    shared_with: audience("folder", folderId).filter((m) => m !== memberId).map((m) => getUser(m)?.display_name ?? "?"),
    place: path ? { host: hostname(), path } : null,
  };
}

/** The folders that are other projects' of the member's. */
const othersFolders = (memberId: string, projectId: string) => new Set((db.query(
  `SELECT folder_id FROM projects WHERE member_id = ? AND id != ? AND folder_id IS NOT NULL AND state IN ('active', 'done')`,
).all(memberId, projectId) as { folder_id: string }[]).map((r) => r.folder_id));

const same = (a: string, b: string) => a.normalize("NFC").toLowerCase() === b.normalize("NFC").toLowerCase();

/**
 * Give a project its folder: one of the member's own, `"new"` for one that
 * bears its name at the top of their library — the one there already, if there
 * is — or null for none; the folder and what it holds are left as they are.
 */
export function setProjectFolder(memberId: string, projectId: string, folder: string | null, byMaurice = false): "ok" | "not_found" | "refused" {
  const p = row(memberId, projectId);
  if (!p) return "not_found";
  // Those it is shared with came into this folder: another is another sharing.
  const shared = `FROM project_members WHERE project_id = ? AND state = 'in'`;
  if (projectFolder(memberId, p.folder_id) && folder !== p.folder_id && db.query(`SELECT 1 ${shared}`).get(projectId)) return "refused";
  let id: string | null = null;
  if (folder !== null) {
    const { folders } = listLibrary(memberId), taken = othersFolders(memberId, projectId);
    const apart = apartFolders(memberId, folders.map((f) => ({ id: f.id, up: f.parent_id })));
    const free = (f: FolderRow) => !f.whole && !apart.has(f.id) && !taken.has(f.id);
    if (folder === "new") {
      const name = cleanName(p.name);
      id = (folders.find((f) => f.parent_id === null && same(f.name, name) && free(f)) ?? createFolder(memberId, null, name))?.id ?? null;
    } else id = folders.find((f) => f.id === folder && free(f))?.id ?? null;
    if (!id) return "refused";
  }
  // Programs do not come with it by his hand: he may have been told to put them there.
  if (byMaurice && id !== p.folder_id && db.query(`SELECT 1 FROM folders WHERE parent_id = ? AND lower(name) = 'actions' AND trashed_at IS NULL`).get(id)) return "refused";
  if (id !== p.folder_id) db.run(`DELETE ${shared}`, [projectId]);
  // Another folder holds other programs: they are looked at first.
  if (id !== p.folder_id) db.run(`UPDATE projects SET dev_until = NULL WHERE id = ?`, [projectId]);
  db.run(`UPDATE projects SET folder_id = ?, updated_at = datetime('now') WHERE id = ?`, [id, projectId]);
  return "ok";
}

/** A folder at the top of the library that bears the name of a project without
 *  one is that project's: said in a conversation, it is made like any other
 *  (arrange_files), and would otherwise be a folder the project knows nothing
 *  of. The project's name, or null. */
export function adoptFolder(memberId: string, folderId: string): string | null {
  const f = itemNow(memberId, "folder", folderId);
  if (!f?.owner || f.up !== null) return null;
  const mine = db.query(`SELECT id, name, folder_id FROM projects WHERE member_id = ? AND state = 'active'`).all(memberId) as { id: string; name: string; folder_id: string | null }[];
  const p = mine.find((x) => same(cleanName(x.name), f.name) && !projectFolder(memberId, x.folder_id));
  return p && setProjectFolder(memberId, p.id, folderId, true) === "ok" ? p.name : null;
}

// ── What belongs there ──────────────────────────────────────────

export interface GatherItem {
  id: string; is: "folder" | "file"; name: string;
  path: string[];
  /** What a file is; empty for a folder. */
  what: string;
  /** Of a folder: how many files, how many of them of the kinds asked for,
   *  what the others are, and how many are not read. */
  files: number; matching: number; others: { name: string; count: number }[]; unread: number;
  /** The member left it aside before. */
  skipped: boolean;
  /** Nothing but a spare copy (services/copies.ts). */
  copy: boolean;
}
export interface Gathering {
  folder: ProjectFolder | null;
  /** Whether Maurice reads the member's documents: he knows what the others are not. */
  reading: boolean;
  /** Every kind found outside the project's folder. */
  kinds: { kind: Kind; name: string; count: number; on: boolean; accounting: boolean }[];
  items: GatherItem[];
}

/** A folder goes as it is when this much of what is read in it belongs. */
const NEARLY_ALL = 0.8;

const choice = (json: string | null): { kinds: Kind[]; skip: string[] } => {
  try {
    const c = JSON.parse(json ?? "{}");
    return { kinds: (c.kinds ?? []).filter(isKind), skip: (c.skip ?? []).filter((x: unknown) => typeof x === "string") };
  } catch { return { kinds: [], skip: [] }; }
};
const keep = (projectId: string, c: { kinds: Kind[]; skip: string[] }) =>
  db.run(`UPDATE projects SET gather_json = ? WHERE id = ?`, [JSON.stringify(c), projectId]);

/** `sees` bounds it to what Maurice may see in the turn that asks. Null when
 *  there is no such project. */
export async function gather(memberId: string, projectId: string, sees?: (id: string) => boolean): Promise<Gathering | null> {
  const p = row(memberId, projectId);
  if (!p) return null;
  const copies = await copiesOf(memberId, 5_000);
  const spare = new Set([...copies.folders.map((f) => f.id), ...copies.groups.flatMap((g) => g.spare.filter((id) => !g.doubt.includes(id)))]);
  const { folders, files } = listLibrary(memberId), locale = memberLocale(memberId);
  const target = projectFolder(memberId, p.folder_id), { kinds, skip } = choice(p.gather_json);
  const wanted = new Set<string>(kinds), aside = new Set(skip);
  const byId = new Map(folders.map((f) => [f.id, f]));
  const read = new Map((db.query(
    `SELECT r.file_id, r.kind, r.type FROM file_readings r JOIN files f ON f.id = r.file_id AND f.version = r.version WHERE f.user_id = ? AND r.status = 'read'`,
  ).all(memberId) as { file_id: string; kind: string; type: string }[]).map((r) => [r.file_id, r]));
  // Not proposed, and never carried along in a folder that is: what is closed
  // to Maurice, what is attached to conversations, another project's folder.
  const apart = apartFolders(memberId, folders.map((f) => ({ id: f.id, up: f.parent_id }))), closed = closedFolders(memberId), others = othersFolders(memberId, projectId);
  const barred = (id: string) => id === target?.id || closed.has(id) || apart.has(id) || others.has(id);

  const subs = new Map<string | null, FolderRow[]>(), held = new Map<string | null, typeof files>();
  for (const f of folders) (subs.get(f.parent_id) ?? subs.set(f.parent_id, []).get(f.parent_id)!).push(f);
  for (const f of files) if (!sees || sees(f.id)) (held.get(f.folder_id) ?? held.set(f.folder_id, []).get(f.folder_id)!).push(f);
  const names = (id: string | null) => {
    const out: string[] = [];
    for (let f = id ? byId.get(id) : undefined; f && out.length < 1000; f = f.parent_id ? byId.get(f.parent_id) : undefined) out.unshift(f.name);
    return out;
  };

  type Sum = { files: number; matching: number; unread: number; others: Map<string, number>; whole: boolean };
  const sums = new Map<string, Sum>(), found = new Map<string, number>();
  const add = (s: Sum, id: string) => {
    const r = read.get(id);
    s.files++;
    if (!r) { s.unread++; return; }
    if (r.kind) found.set(r.kind, (found.get(r.kind) ?? 0) + 1);
    if (wanted.has(r.kind)) s.matching++;
    else { const n = isKind(r.kind) ? kindName(r.kind, locale) : r.type || "?"; s.others.set(n, (s.others.get(n) ?? 0) + 1); }
  };
  const sum = (id: string, depth = 0): Sum => {
    const s: Sum = { files: 0, matching: 0, unread: 0, others: new Map(), whole: !byId.get(id)?.whole };
    for (const f of held.get(id) ?? []) add(s, f.id);
    // Something here that Maurice may not see: it is not carried along unsaid.
    if (sees && files.some((f) => f.folder_id === id && !sees(f.id))) s.whole = false;
    for (const f of depth < 100 ? subs.get(id) ?? [] : []) {
      if (barred(f.id)) { s.whole = false; continue; }
      const in_ = sum(f.id, depth + 1);
      s.files += in_.files; s.matching += in_.matching; s.unread += in_.unread;
      // A program's own folder goes along with the one it is in.
      if (!in_.whole && !f.whole) s.whole = false;
      for (const [k, n] of in_.others) s.others.set(k, (s.others.get(k) ?? 0) + n);
    }
    sums.set(id, s);
    return s;
  };

  const items: GatherItem[] = [];
  const walk = (up: string | null, depth = 0) => {
    for (const f of subs.get(up) ?? []) {
      const s = sums.get(f.id);
      if (!s || !s.matching) continue;
      const known = s.files - s.unread;
      if (s.whole && s.matching >= 2 && s.matching >= NEARLY_ALL * known && known * 2 >= s.files) {
        items.push({
          id: f.id, is: "folder", name: f.name, path: names(up), what: "", files: s.files, matching: s.matching, unread: s.unread,
          others: [...s.others].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count), skipped: aside.has(f.id), copy: spare.has(f.id),
        });
      } else if (depth < 100) walk(f.id, depth + 1);
    }
    for (const f of held.get(up) ?? []) {
      const r = read.get(f.id);
      if (r && wanted.has(r.kind)) {
        items.push({ id: f.id, is: "file", name: f.name, path: names(up), what: kindName(r.kind as Kind, locale), files: 1, matching: 1, others: [], unread: 0, skipped: aside.has(f.id), copy: spare.has(f.id) });
      }
    }
  };
  const top: Sum = { files: 0, matching: 0, unread: 0, others: new Map(), whole: false };
  for (const f of held.get(null) ?? []) add(top, f.id);
  for (const f of subs.get(null) ?? []) if (!barred(f.id)) sum(f.id);
  walk(null);
  items.sort((a, b) => Number(b.is === "folder") - Number(a.is === "folder") || b.files - a.files || a.name.localeCompare(b.name));
  return {
    folder: target, reading: readingOn(memberId), items,
    kinds: KINDS.filter((k) => found.has(k) || wanted.has(k))
      .map((k) => ({ kind: k, name: kindName(k, locale), count: found.get(k) ?? 0, on: wanted.has(k), accounting: ACCOUNTING_KINDS.has(k) }))
      .sort((a, b) => b.count - a.count),
  };
}

export function chooseKinds(memberId: string, projectId: string, kinds: unknown[]): boolean {
  const p = row(memberId, projectId);
  if (!p) return false;
  keep(projectId, { ...choice(p.gather_json), kinds: [...new Set(kinds.filter(isKind))] });
  return true;
}

export interface Gathered { moved: number; files: number; left: string[]; batch: string | null }

/** Put in the project's folder what the member kept of the list, and remember
 *  what they left aside. Only what the list holds now is moved. */
export async function moveGathered(memberId: string, projectId: string, ids: string[], skip: string[]): Promise<Gathered | "not_found" | "no_folder"> {
  const g = await gather(memberId, projectId);
  if (!g) return "not_found";
  if (!g.folder) return "no_folder";
  const c = choice(row(memberId, projectId)!.gather_json), go = new Set(ids), listed = new Set(g.items.map((i) => i.id));
  keep(projectId, { kinds: c.kinds, skip: [...new Set([...c.skip.filter((id) => !listed.has(id)), ...skip.filter((id) => listed.has(id) && !go.has(id))])] });
  const steps: Done[] = [], left: string[] = [];
  let files = 0;
  for (const [n, x] of g.items.filter((i) => go.has(i.id)).entries()) {
    const from = itemNow(memberId, x.is, x.id);
    let done = false;
    try { done = !!from && !taught(from.up, from.name) && !taught(g.folder.id, from.name) && !!(x.is === "folder" ? updateFolder(memberId, x.id, { parent_id: g.folder.id }) : updateFile(memberId, x.id, { folder_id: g.folder.id })); }
    catch (e) { if (!(e instanceof DiskRefused || e instanceof QuotaExceeded)) { keepBatch(memberId, steps); throw e; } }
    const to = done ? itemNow(memberId, x.is, x.id) : null;
    if (!from || !to) { left.push(x.name); continue; }
    steps.push({ did: "changed", kind: x.is, id: x.id, from: { name: from.name, up: from.up }, to: { name: to.name, up: to.up } });
    files += x.files;
    if (n % 20 === 19) await Bun.sleep(0); // the server has other members to answer
  }
  return { moved: steps.length, files, left, batch: keepBatch(memberId, steps) };
}
