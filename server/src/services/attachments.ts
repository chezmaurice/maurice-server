import db from "../db";
import { memberLocale } from "./domainBriefs";
import {
  audience, clearEmpty, createFolder, deleteFile, deleteFolder, emptyTrash, itemNow, KEEP_DAYS, LibraryUnavailable, updateFile, updateFolder,
} from "./files";
import { cleanName } from "./libraryDisk";

// What a member attaches to a conversation (25 December 2026). It used to be
// filed at the top of their library, for good, among what they put there on
// purpose. It now goes into one folder, "Attachments", with a folder per
// conversation under it, named as the conversation is and renamed with it.
//
// It is provisional: once nothing uses it — its conversation silent for thirty
// days, no other one that carries it, no project or theme — it goes to the
// library's trash, where it stays thirty more. What the member takes out of
// that folder, in the app or on the disk, is theirs to keep, and what they put there
// themselves was never an attachment: neither is ever thrown away.

const ROOT: Record<string, string> = {
  fr: "Pièces jointes", en: "Attachments", de: "Anhänge", es: "Adjuntos", it: "Allegati", nl: "Bijlagen", pt: "Anexos",
};
const UNTITLED: Record<string, string> = {
  fr: "Nouvelle conversation", en: "New conversation", de: "Neues Gespräch", es: "Nueva conversación", it: "Nuova conversazione", nl: "Nieuw gesprek", pt: "Nova conversa",
};
const word = (words: Record<string, string>, memberId: string) => words[memberLocale(memberId)] ?? words.en!;

interface FolderNote { folder_id: string; member_id: string; conversation_id: string | null; made_name: string; title: string | null }

const noteOf = (memberId: string, conversationId: string | null) =>
  db.query(`SELECT * FROM attachment_folders WHERE member_id = ? AND conversation_id IS ?`).all(memberId, conversationId) as FolderNote[];
const forgetFolder = (id: string) => db.run(`DELETE FROM attachment_folders WHERE folder_id = ?`, [id]);
const remember = (folderId: string, memberId: string, conversationId: string | null, name: string, title: string | null) =>
  db.run(`INSERT INTO attachment_folders (folder_id, member_id, conversation_id, made_name, title) VALUES (?, ?, ?, ?, ?)`, [folderId, memberId, conversationId, name, title]);

/** The folder that holds the others, when it is there. */
function rootFolder(memberId: string): string | null {
  return noteOf(memberId, null).find((n) => itemNow(memberId, "folder", n.folder_id)?.owner)?.folder_id ?? null;
}

/** Where attachments go: the common folder, or a conversation's under it. */
function folderFor(memberId: string, conversationId: string | null): string | null {
  let root = rootFolder(memberId);
  if (!root) {
    const made = createFolder(memberId, null, word(ROOT, memberId));
    if (!made) return null;
    for (const n of noteOf(memberId, null)) forgetFolder(n.folder_id);
    remember(made.id, memberId, null, made.name, null);
    root = made.id;
  }
  if (!conversationId) return root;
  const has = noteOf(memberId, conversationId).find((n) => itemNow(memberId, "folder", n.folder_id)?.up === root);
  if (has) return has.folder_id;
  const title = titleOf(conversationId);
  const made = createFolder(memberId, root, cleanName(title) || word(UNTITLED, memberId));
  if (!made) return null;
  remember(made.id, memberId, conversationId, made.name, title);
  return made.id;
}

const titleOf = (conversationId: string): string | null =>
  (db.query(`SELECT title FROM conversations WHERE id = ?`).get(conversationId) as { title: string | null } | null)?.title?.trim() || null;

/** The first Apple build to give a `name` with every upload from the library. */
const NAMES_SINCE = 79;

/**
 * Whether an upload is for a conversation. An app says so (`attachment=1`).
 * Those from before do not, but the Apple ones have named, since one build,
 * what they file in the library and not what they attach. Whatever else sends
 * no name is filing: what a member filed must never pass for provisional.
 */
export function isAttachment(form: FormData, agent = ""): boolean {
  if (form.has("attachment")) return form.get("attachment") === "1";
  const build = Number(/^[^/ ]*Maurice\/(\d+) CFNetwork\//.exec(agent)?.[1] ?? 0);
  return build >= NAMES_SINCE && !form.has("name") && !form.has("folder_id");
}

/** Where one goes first: its conversation may not exist yet — it is created
 *  with the first message. */
export function attachmentFolder(memberId: string): string | null {
  return folderFor(memberId, null);
}
export function noteAttachment(memberId: string, fileId: string): void {
  db.run(`INSERT OR IGNORE INTO attachments (file_id, member_id) VALUES (?, ?)`, [fileId, memberId]);
}

/** The items a member put in a conversation: those that came as attachments go
 *  to its folder. The first conversation keeps them. */
export function bindAttachments(memberId: string, conversationId: string, items: Array<{ type?: string; id?: unknown }>): number {
  let n = 0;
  for (const it of items) {
    if (it?.type !== "file" || typeof it.id !== "string") continue;
    const f = db.query(
      `SELECT a.file_id AS id, f.folder_id FROM attachments a JOIN files f ON f.id = a.file_id
        WHERE a.file_id = ? AND a.member_id = ? AND a.conversation_id IS NULL AND f.trashed_at IS NULL AND f.missing_at IS NULL`,
    ).get(it.id, memberId) as { id: string; folder_id: string | null } | null;
    // Already taken out of the common folder: the member's own.
    if (!f || !f.folder_id || f.folder_id !== rootFolder(memberId)) continue;
    const to = folderFor(memberId, conversationId);
    if (!to || !updateFile(memberId, f.id, { folder_id: to })) continue;
    db.run(`UPDATE attachments SET conversation_id = ?, at = datetime('now') WHERE file_id = ?`, [conversationId, f.id]);
    n++;
  }
  return n;
}

/** The folders follow their conversations' titles, unless the member named
 *  the folder themselves. */
export function followTitles(): number {
  const rows = db.query(
    `SELECT n.*, c.title AS now, f.name FROM attachment_folders n JOIN conversations c ON c.id = n.conversation_id JOIN folders f ON f.id = n.folder_id
      WHERE COALESCE(TRIM(c.title), '') != '' AND TRIM(c.title) IS NOT n.title AND f.trashed_at IS NULL AND f.missing_at IS NULL`,
  ).all() as Array<FolderNote & { now: string; name: string }>;
  let n = 0;
  for (const r of rows) quietly(() => {
    if (itemNow(r.member_id, "folder", r.folder_id)?.up !== rootFolder(r.member_id)) return;
    const title = r.now.trim(), name = cleanName(title);
    const mine = r.name === r.made_name && !!name;
    const named = mine ? updateFolder(r.member_id, r.folder_id, { name })?.name : undefined;
    if (mine && !named) return;
    db.run(`UPDATE attachment_folders SET title = ?, made_name = ? WHERE folder_id = ?`, [title, named ?? r.made_name, r.folder_id]);
    if (named) n++;
  });
  return n;
}

/** A disk that is unplugged, or refuses, is left for another time. */
function quietly(f: () => void): void {
  try { f(); } catch (e) { if (!(e instanceof LibraryUnavailable)) console.warn(`[attachments] ${(e as Error).message}`); }
}

/** Whether anything but its own conversation still uses a file: itself, or a
 *  folder that holds it. */
function usedElsewhere(ids: string[], own: string | null, since: string): boolean {
  return ids.some((id) => !!db.query(
    `SELECT 1 FROM composer_specs s JOIN conversations c ON c.id = s.conversation_id
      WHERE instr(s.spec_json, ?1) > 0 AND s.conversation_id IS NOT ?2 AND ${lastWord("c")} >= ?3
     UNION ALL SELECT 1 FROM room_table t JOIN conversations c ON c.id = t.conversation_id
      WHERE instr(t.item_json, ?1) > 0 AND t.conversation_id IS NOT ?2 AND ${lastWord("c")} >= ?3
     UNION ALL SELECT 1 FROM projects WHERE instr(context_json, ?1) > 0
     UNION ALL SELECT 1 FROM maurices WHERE instr(context_json, ?1) > 0 LIMIT 1`,
  ).get(`"${id}"`, own, since));
}
/** The ids named by a member's projects, by a Maurice's context, or by a
 *  conversation of the last thirty days: files, and folders that hold some. */
export function inUse(memberId: string, now = Date.now()): Set<string> {
  const since = new Date(now - KEEP_DAYS * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
  const rows = db.query(
    `SELECT s.spec_json AS j FROM composer_specs s JOIN conversations c ON c.id = s.conversation_id WHERE ${lastWord("c")} >= ?1
     UNION ALL SELECT t.item_json FROM room_table t JOIN conversations c ON c.id = t.conversation_id WHERE ${lastWord("c")} >= ?1
     UNION ALL SELECT context_json FROM projects UNION ALL SELECT context_json FROM maurices`,
  ).all(since) as { j: string | null }[];
  const own = new Set((db.query(`SELECT id FROM files WHERE user_id = ?1 UNION ALL SELECT id FROM folders WHERE user_id = ?1`).all(memberId) as { id: string }[]).map((r) => r.id));
  const out = new Set<string>();
  for (const { j } of rows) for (const m of (j ?? "").matchAll(/"([^"\\]{8,64})"/g)) if (own.has(m[1]!)) out.add(m[1]!);
  return out;
}
const lastWord = (c: string) => `COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id = ${c}.id), ${c}.created_at)`;

interface Note { file_id: string; member_id: string; conversation_id: string | null; at: string; folder_id: string | null }

/** What is no longer an attachment is forgotten, what nothing uses goes to the
 *  trash, and a folder left empty goes with it. */
export function sweepAttachments(now = new Date()): { kept: number; trashed: number } {
  const since = new Date(now.getTime() - KEEP_DAYS * 86_400_000).toISOString().slice(0, 19).replace("T", " ");
  const out = { kept: 0, trashed: 0 };
  const notes = db.query(
    `SELECT a.*, f.folder_id FROM attachments a JOIN files f ON f.id = a.file_id WHERE f.trashed_at IS NULL AND f.missing_at IS NULL`,
  ).all() as Note[];
  const roots = new Map<string, string | null>();
  const due = new Map<string, Note[]>();
  for (const a of notes) quietly(() => {
    if (!roots.has(a.member_id)) roots.set(a.member_id, rootFolder(a.member_id));
    const root = roots.get(a.member_id)!;
    // In the trash with the folder that held it: nothing to say about it.
    if (!itemNow(a.member_id, "file", a.file_id)) return;
    const up = a.folder_id ? itemNow(a.member_id, "folder", a.folder_id) : null;
    const inPlace = !!root && (a.folder_id === root || (up?.up === root && noteOf(a.member_id, a.conversation_id).some((n) => n.folder_id === a.folder_id)));
    if (!inPlace) { db.run(`DELETE FROM attachments WHERE file_id = ?`, [a.file_id]); out.kept++; return; }
    const own = a.conversation_id && (db.query(`SELECT ${lastWord("c")} AS last FROM conversations c WHERE c.id = ?`).get(a.conversation_id) as { last: string } | null);
    const deleted = !!a.conversation_id && !own;
    if (!deleted && (a.at >= since || (own && own.last >= since))) return;
    if (usedElsewhere([a.file_id, a.folder_id!, root!], a.conversation_id, since) || audience("file", a.file_id).length) return;
    const where = a.folder_id!;
    (due.get(where) ?? due.set(where, []).get(where)!).push(a);
  });
  for (const [folder, gone] of due) quietly(() => {
    // All of a conversation's: its folder goes as it is, one thing in the
    // trash, and comes back whole. Otherwise, one by one.
    const m = gone[0]!.member_id, held = db.query(
      `SELECT (SELECT COUNT(*) FROM files WHERE folder_id = ?1 AND trashed_at IS NULL) + (SELECT COUNT(*) FROM folders WHERE parent_id = ?1 AND trashed_at IS NULL) AS n`,
    ).get(folder) as { n: number };
    if (gone[0]!.conversation_id && held.n === gone.length && !audience("folder", folder).length) {
      if (deleteFolder(m, folder)) out.trashed += gone.length;
    } else for (const a of gone) if (deleteFile(m, a.file_id)) out.trashed++;
  });
  for (const n of db.query(`SELECT * FROM attachment_folders WHERE conversation_id IS NOT NULL`).all() as FolderNote[]) quietly(() => {
    const at = itemNow(n.member_id, "folder", n.folder_id);
    if (!at) return;
    // Moved out by the member: a folder like any other from then on.
    if (at.up !== rootFolder(n.member_id)) forgetFolder(n.folder_id);
    else tidy(n);
  });
  for (const n of db.query(`SELECT * FROM attachment_folders WHERE conversation_id IS NULL`).all() as FolderNote[]) quietly(() => tidy(n));
  return out;
}

/** A folder made here with nothing left in it goes for good: there is nothing
 *  to recover. Not while it is still the place of a file in the trash, or of
 *  one missing from the disk, that may come back to it. */
function tidy(n: FolderNote): void {
  const held = db.query(
    `SELECT 1 FROM files WHERE folder_id = ?1 OR folder_id IN (SELECT id FROM folders WHERE parent_id = ?1) LIMIT 1`,
  ).get(n.folder_id);
  if (!held && clearEmpty(n.member_id, n.folder_id)) emptyTrash(n.member_id, n.folder_id);
}

/** What the library's view adds for the apps: the folder of attachments, those
 *  of the conversations, and the files that are provisional. */
export function attachmentsView(memberId: string): { folder_id: string; folders: Record<string, string>; files: Record<string, { conversation_id: string | null }> } | null {
  const root = rootFolder(memberId);
  if (!root) return null;
  return {
    folder_id: root,
    folders: Object.fromEntries((db.query(`SELECT folder_id, conversation_id FROM attachment_folders WHERE member_id = ? AND conversation_id IS NOT NULL`).all(memberId) as FolderNote[]).map((n) => [n.folder_id, n.conversation_id!])),
    files: Object.fromEntries((db.query(`SELECT file_id, conversation_id FROM attachments WHERE member_id = ?`).all(memberId) as Note[]).map((a) => [a.file_id, { conversation_id: a.conversation_id }])),
  };
}

/** The folder of attachments and all below it, among folders given by id:
 *  Maurice's tidying leaves them alone. */
export function apartFolders(memberId: string, folders: Iterable<{ id: string; up: string | null }>): Set<string> {
  const root = rootFolder(memberId), out = new Set<string>(root ? [root] : []);
  const all = [...folders];
  for (let more = !!root; more; ) {
    more = false;
    for (const f of all) if (f.up && out.has(f.up) && !out.has(f.id)) { out.add(f.id); more = true; }
  }
  return out;
}
