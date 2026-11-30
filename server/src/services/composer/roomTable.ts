// A room's table (Candide, 30 November 2026). In a conversation with several
// people, each item of context is either put on the table — in front of
// everyone, read by Maurice whoever speaks — or kept by whoever added it, as
// before (composer_specs, per member). The app asks which, every time.
//
// - An item on the table is read where it lives: in the notes, library and
//   files of the participant who put it there, not of whoever is speaking.
//   Once that participant leaves the room, what they put there goes with them.
// - A domain's brief is never on the table: it is not an item of the composer
//   at all, and only ever reaches a turn alone with Maurice (claude.ts).
// - Whoever put an item there takes it off; so does whoever opened the room.
// - Every put and take-off is a line in the thread (conversationEvents.ts).
// - An article on the table can be added to anyone's own Carnet: they get
//   their own copy, as when an article is shared with them (articleSummary.ts,
//   giveSharedArticle).

import db from "../../db";
import { getParticipants, isParticipant } from "../conversations";
import { recordEvent } from "../conversationEvents";
import { publishToRoom } from "../roomBus";
import { validateItems, weighItems } from "./weights";
import {
  freezeItems, getSpec, saveSpec, resolveSpecToText, resolveSpecAttachments,
  type SpecItem, type ResolvedItemText,
} from "./specs";
import type { FileAttachment } from "./files";
import { giveSharedArticle } from "../../../data-api/services/articleSummary";

/** The kinds of item that can be put on the table. */
export const TABLE_TYPES = new Set(["note", "book", "fiche", "file", "folder", "conversation"]);

export const itemKey = (it: { type: string; id: string | number }) => `${it.type}:${it.id}`;

export interface TableEntry {
  key: string;
  item: SpecItem;
  title: string;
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
    out.push({
      key: r.item_key,
      item,
      title: titleOf(r.added_by, item),
      added_by: { id: who.member_id, display_name: who.display_name, avatar_color: who.avatar_color ?? null },
      added_at: r.added_at,
    });
  }
  return out;
}

function titleOf(ownerId: string, item: any): string {
  try {
    return weighItems(ownerId, [item]).items[0]?.title || String(item.id);
  } catch {
    return String(item.id);
  }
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
  recordEvent(conversationId, memberId, "table_added", { item: { type: item.type, id: item.id, title: entry.title } });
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
export function resolveTableToText(conversationId: string): (ResolvedItemText & { added_by: string })[] {
  const out: (ResolvedItemText & { added_by: string })[] = [];
  for (const e of listTable(conversationId)) {
    const r = resolveSpecToText(e.added_by.id, { items: [e.item], resolved_at: e.added_at }).items[0];
    if (!r?.text?.trim()) continue;
    out.push({ ...r, text: `(Put on the table by ${e.added_by.display_name}.)\n\n${r.text}`, added_by: e.added_by.display_name });
  }
  return out;
}

/** The table's binaries (images, PDFs), read where they live. */
export function resolveTableAttachments(conversationId: string): FileAttachment[] {
  const out: FileAttachment[] = [];
  for (const e of listTable(conversationId)) {
    out.push(...resolveSpecAttachments(e.added_by.id, { items: [e.item], resolved_at: e.added_at }));
  }
  return out;
}

/** The table's books with whose library they are read in: for the lines that
 *  name each loaded book and the reading-companion section (claude.ts). */
export function tableItemsWithOwner(conversationId: string): { memberId: string; item: SpecItem }[] {
  return listTable(conversationId).map((e) => ({ memberId: e.added_by.id, item: e.item }));
}

/** The article of a fiche id (`articles/<locale>/<slug>-fiche`), or null. */
export function articleOf(id: string): { locale: string; slug: string } | null {
  const m = /^articles\/([^/]+)\/(.+)-fiche$/.exec(id);
  return m ? { locale: m[1]!, slug: m[2]! } : null;
}

/** "Add to my Carnet" on an item of the table: the member gets their own copy
 *  of the article, made in the background as when an article is shared with
 *  them. Only articles for now: a book is already the household's, and the
 *  other kinds have no place of their own in Carnet. */
export function addToCarnet(
  conversationId: string,
  memberId: string,
  key: string,
): "queued" | "own" | "not_found" | "not_an_article" {
  if (!isParticipant(conversationId, memberId)) return "not_found";
  const entry = listTable(conversationId).find((e) => e.key === key);
  if (!entry) return "not_found";
  const article = entry.item.type === "fiche" ? articleOf(String(entry.item.id)) : null;
  if (!article) return "not_an_article";
  if (entry.added_by.id === memberId) return "own";
  const owner = db.query(`SELECT id, username FROM users WHERE id = ?`).get(entry.added_by.id) as { id: string; username: string } | null;
  if (!owner) return "not_found";
  giveSharedArticle(owner, article.locale, article.slug, memberId);
  return "queued";
}
