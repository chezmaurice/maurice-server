// A room's table (Candide, 30 November 2026). In a conversation with several
// people, each item of context is either put on the table — in front of
// everyone, read by Maurice whoever speaks — or kept by whoever added it, as
// before (composer_specs, per member). The app asks which, every time.
//
// - An item on the table is read where it lives: in the notes, library and
//   files of the participant who put it there, not of whoever is speaking.
//   Once that participant leaves the room, what they put there goes with them.
// - A conversation goes on the table only when everyone in it is in the room,
//   and is read there only while they all are: what someone said in it is
//   never read to a person they did not say it to.
// - A domain's brief is never on the table: it is not an item of the composer
//   at all, and only ever reaches a turn alone with Maurice (claude.ts).
// - Whoever put an item there takes it off; so does whoever opened the room.
// - Every put and take-off is a line in the thread (conversationEvents.ts).
// - A Carnet entry on the table (an article, a film, a series, a book's
//   fiche…) is a card in the thread, with its cover; whoever taps it opens it
//   in their own Carnet, or adds it there (tableEntries.ts).

import db from "../../db";
import { getParticipants, isParticipant } from "../conversations";
import { listEvents, recordEvent } from "../conversationEvents";
import { publishToRoom } from "../roomBus";
import { validateItems, weighItems } from "./weights";
import {
  freezeItems, getSpec, saveSpec, resolveSpecToText, resolveSpecAttachments,
  type SpecItem, type ResolvedItemText,
} from "./specs";
import { resolveFileItem, resolveFolderItem, type FileAttachment, type FileTreeNode } from "./files";
import { listLibrary } from "../files";
import { entryFace, inCarnet, addToViewerCarnet, type EntryFace, type InCarnet } from "./tableEntries";

/** The kinds of item that can be put on the table. */
export const TABLE_TYPES = new Set(["note", "book", "fiche", "file", "folder", "conversation"]);

export const itemKey = (it: { type: string; id: string | number }) => `${it.type}:${it.id}`;

export interface TableEntry {
  key: string;
  item: SpecItem;
  title: string;
  /** A Carnet entry: its kind and cover, for the card. Null for other items. */
  entry: EntryFace | null;
  added_by: { id: string; display_name: string; avatar_color: string | null };
  added_at: string;
}

type Row = { item_key: string; item_json: string; added_by: string; added_at: string };

/** What is on the table, oldest first — only what participants still in the
 *  room put there. */
export function listTable(conversationId: string): TableEntry[] {
  const people = new Map(getParticipants(conversationId).map((p) => [p.member_id, p]));
  const rows = db
    .query(`SELECT item_key, item_json, added_by, added_at FROM room_table WHERE conversation_id = ? ORDER BY added_at, rowid`)
    .all(conversationId) as Row[];
  const out: TableEntry[] = [];
  for (const r of rows) {
    const who = people.get(r.added_by);
    if (!who) continue;
    let item: SpecItem;
    try { item = JSON.parse(r.item_json); } catch { continue; }
    if (item.type === "conversation" && !everyoneIn(String(item.id), people)) continue;
    out.push({
      key: r.item_key,
      item,
      title: titleOf(r.added_by, item),
      entry: entryFace(r.added_by, item),
      added_by: { id: who.member_id, display_name: who.display_name, avatar_color: who.avatar_color ?? null },
      added_at: r.added_at,
    });
  }
  return out;
}

/** Whether everyone in a conversation is in the room: its participants, who
 *  opened it, and whoever wrote in it, even if they have since left it. */
function everyoneIn(heldId: string, room: Map<string, unknown>): boolean {
  const members = new Set(getParticipants(heldId).map((p) => p.member_id));
  const owner = db.query(`SELECT user_id FROM conversations WHERE id = ?`).get(heldId) as { user_id: string } | null;
  if (owner?.user_id) members.add(owner.user_id);
  const authors = db
    .query(`SELECT DISTINCT author_id FROM messages WHERE conversation_id = ? AND author_id IS NOT NULL`)
    .all(heldId) as { author_id: string }[];
  for (const a of authors) members.add(a.author_id);
  if (members.size === 0) return false;
  for (const m of members) if (!room.has(m)) return false;
  return true;
}

function titleOf(ownerId: string, item: any): string {
  try {
    return weighItems(ownerId, [item]).items[0]?.title || String(item.id);
  } catch {
    return String(item.id);
  }
}

export interface TableFile { id: string; name: string; kind: string; size_bytes: number; path: string }

/** The files behind a table entry — a file, or what a folder holds of what its
 *  depositor left in — for anyone in the room: putting them on the table is
 *  what showed them. Null when the entry is not there or is no file. */
export function tableFiles(conversationId: string, key: string): { owner: string; files: TableFile[] } | null {
  const entry = listTable(conversationId).find((e) => e.key === key);
  if (!entry || (entry.item.type !== "file" && entry.item.type !== "folder")) return null;
  const owner = entry.added_by.id;
  if (entry.item.type === "file") {
    const f = resolveFileItem(owner, String(entry.item.id));
    return { owner, files: f.missing ? [] : [{ id: String(entry.item.id), name: f.name, kind: f.kind, size_bytes: f.sizeBytes, path: "" }] };
  }
  const sizes = new Map(listLibrary(owner).files.map((f) => [f.id, f.size_bytes]));
  const files: TableFile[] = [];
  const walk = (n: FileTreeNode, path: string[]) => {
    if (!n.isFolder) {
      if (n.included) files.push({ id: n.id, name: n.name, kind: n.kind, size_bytes: sizes.get(n.id) ?? 0, path: path.join(" / ") });
      return;
    }
    for (const k of n.children) walk(k, k.isFolder ? [...path, k.name] : path);
  };
  const tree = resolveFolderItem(owner, entry.item as any)?.tree;
  if (tree) walk(tree, []);
  return { owner, files };
}

export type PutResult =
  | { ok: true; entry: TableEntry }
  | { ok: false; status: 400 | 403; error: string; details?: unknown };

/** Put one item on the table, read in the notes of `memberId`. If they had it
 *  in their own context, it moves: it is not loaded twice. */
export function putOnTable(conversationId: string, memberId: string, raw: any): PutResult {
  if (!isParticipant(conversationId, memberId)) return { ok: false, status: 403, error: "Forbidden" };
  if (!raw || typeof raw !== "object" || !TABLE_TYPES.has(raw.type)) {
    return { ok: false, status: 400, error: "not_for_the_table" };
  }
  const { snapshot: _ignored, ...bare } = raw;
  // A conversation only in front of everyone who was in it.
  if (bare.type === "conversation") {
    const room = new Map(getParticipants(conversationId).map((p) => [p.member_id, p]));
    if (!everyoneIn(String(bare.id), room)) return { ok: false, status: 403, error: "not_everyone_here" };
  }
  const errors = validateItems([bare]);
  if (errors.length) return { ok: false, status: 400, error: "invalid items", details: errors };
  const frozen = freezeItems(memberId, [bare]);
  if ("errors" in frozen) return { ok: false, status: 400, error: "invalid items", details: frozen.errors };
  const item = frozen.spec.items[0]!;
  const key = itemKey(item);
  // Already there: it stays as whoever put it there first left it.
  const there = listTable(conversationId).find((e) => e.key === key);
  if (there) return { ok: true, entry: there };
  db.run(
    `INSERT OR REPLACE INTO room_table (conversation_id, item_key, item_json, added_by, added_at)
     VALUES (?, ?, ?, ?, datetime('now'))`,
    [conversationId, key, JSON.stringify(item), memberId],
  );

  const own = getSpec(memberId, conversationId).items;
  if (own.some((it) => itemKey(it) === key)) {
    saveSpec(memberId, conversationId, own.filter((it) => itemKey(it) !== key).map(({ snapshot, ...rest }) => rest));
  }

  const entry = listTable(conversationId).find((e) => e.key === key)!;
  recordEvent(conversationId, memberId, "table_added", {
    item: { type: item.type, id: item.id, title: entry.title, ...(entry.entry ? { collection: entry.entry.collection, image: entry.entry.image } : {}) },
  });
  publishToRoom(conversationId, { type: "table", table: listTable(conversationId) });
  return { ok: true, entry };
}

/** Whoever opened the room: its creator, or a participant marked owner. */
export function opened(conversationId: string, memberId: string): boolean {
  const row = db
    .query(
      `SELECT 1 FROM conversations c
       WHERE c.id = ? AND (c.user_id = ? OR EXISTS (
         SELECT 1 FROM conversation_participants p
         WHERE p.conversation_id = c.id AND p.member_id = ? AND p.role = 'owner'))`,
    )
    .get(conversationId, memberId, memberId);
  return !!row;
}

/** Take an item off the table: for whoever put it there, or opened the room. */
export function takeOffTable(
  conversationId: string,
  memberId: string,
  key: string,
): "ok" | "not_found" | "forbidden" {
  if (!isParticipant(conversationId, memberId)) return "not_found";
  const entry = listTable(conversationId).find((e) => e.key === key);
  if (!entry) return "not_found";
  if (entry.added_by.id !== memberId && !opened(conversationId, memberId)) return "forbidden";
  db.run(`DELETE FROM room_table WHERE conversation_id = ? AND item_key = ?`, [conversationId, key]);
  recordEvent(conversationId, memberId, "table_removed", {
    item: { type: entry.item.type, id: entry.item.id, title: entry.title },
    added_by: { id: entry.added_by.id, display_name: entry.added_by.display_name },
  });
  publishToRoom(conversationId, { type: "table", table: listTable(conversationId) });
  return "ok";
}

/** The table's text for a turn, each item read in the notes of whoever put it
 *  there, and named with them. */
export function resolveTableToText(conversationId: string, may?: (adderId: string) => boolean): (ResolvedItemText & { added_by: string })[] {
  const out: (ResolvedItemText & { added_by: string })[] = [];
  for (const e of listTable(conversationId)) {
    if (may && !may(e.added_by.id)) continue;
    const r = resolveSpecToText(e.added_by.id, { items: [e.item], resolved_at: e.added_at }, may).items[0];
    if (!r?.text?.trim()) continue;
    out.push({ ...r, text: `(Put on the table by ${e.added_by.display_name}.)\n\n${r.text}`, added_by: e.added_by.display_name });
  }
  return out;
}

/** How the table moved since Maurice last replied in the room: how many of the
 *  items a turn may carry were put there, and how many were taken off. Counts
 *  only — no title, no name: a turn that follows a change says that something
 *  changed, and the table's own section says what is there. Nothing before a
 *  first reply: there is no earlier answer for the change to contradict. */
export function tableChangesSinceLastReply(
  conversationId: string,
  may?: (adderId: string) => boolean,
): { added: number; removed: number } {
  const last = db
    .query(`SELECT MAX(created_at) AS at FROM messages WHERE conversation_id = ? AND role = 'assistant'`)
    .get(conversationId) as { at: string | null } | null;
  if (!last?.at) return { added: 0, removed: 0 };
  const since = last.at;
  const added = listTable(conversationId).filter((e) => e.added_at >= since && (!may || may(e.added_by.id))).length;
  const removed = listEvents(conversationId).filter((e) => {
    if (e.kind !== "table_removed" || e.created_at < since) return false;
    const adder = (e.data.added_by as { id?: string } | undefined)?.id ?? e.actor?.id;
    // Not knowing who had put it there, nothing is said of it.
    return !may || (!!adder && may(adder));
  }).length;
  return { added, removed };
}

/** The table's binaries (images, PDFs), read where they live. */
export function resolveTableAttachments(conversationId: string, may?: (adderId: string) => boolean): FileAttachment[] {
  const out: FileAttachment[] = [];
  for (const e of listTable(conversationId)) {
    if (may && !may(e.added_by.id)) continue;
    out.push(...resolveSpecAttachments(e.added_by.id, { items: [e.item], resolved_at: e.added_at }, may));
  }
  return out;
}

/** The table's books with whose library they are read in: for the lines that
 *  name each loaded book and the reading-companion section (claude.ts). */
export function tableItemsWithOwner(conversationId: string, may?: (adderId: string) => boolean): { memberId: string; item: SpecItem }[] {
  return listTable(conversationId)
    .filter((e) => !may || may(e.added_by.id))
    .map((e) => ({ memberId: e.added_by.id, item: e.item }));
}

/** Whether the member has this item of the table in their own Carnet, and
 *  where; whether they can add it. Only a Carnet entry can be either. */
export function carnetState(
  conversationId: string,
  memberId: string,
  key: string,
): { in_carnet: InCarnet | null; can_add: boolean } | "not_found" {
  if (!isParticipant(conversationId, memberId)) return "not_found";
  const entry = listTable(conversationId).find((e) => e.key === key);
  if (!entry) return "not_found";
  if (!entry.entry) return { in_carnet: null, can_add: false };
  const had = inCarnet(memberId, entry.added_by.id, entry.entry);
  return { in_carnet: had, can_add: !had };
}

/** "Add to my Carnet" on an entry of the table: shared with the member as
 *  sharing it in the household does; an article is moreover given, their own
 *  copy following in a few seconds. */
export function addToCarnet(
  conversationId: string,
  memberId: string,
  key: string,
): { ok: true; carnet: InCarnet } | { ok: false; status: 403 | 404 | 409 | 422; error: string } {
  if (!isParticipant(conversationId, memberId)) return { ok: false, status: 404, error: "Not found" };
  const entry = listTable(conversationId).find((e) => e.key === key);
  if (!entry) return { ok: false, status: 404, error: "Not found" };
  if (!entry.entry) return { ok: false, status: 422, error: "not_an_entry" };
  return addToViewerCarnet(memberId, entry.added_by.id, entry.entry, entry.title);
}
