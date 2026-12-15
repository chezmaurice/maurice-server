// What happens in a room besides what is said (30 November 2026): an item put
// on the room's table or taken off it, someone joining, leaving or being taken
// out. The thread shows each as a line between the messages, so that what
// everyone is talking about is never a surprise.
//
// Events live in their own table, not in `messages`: they are never sent to a
// model as if someone had spoken, they carry no reply, and an app that does
// not know them simply never asks for them (GET /api/conversations/:id lists
// them under `events`, a key older apps ignore). Each is published to the
// room's sockets as it happens ({ type: "event", event }).

import db from "../db";
import { publishToRoom } from "./roomBus";

export type EventKind =
  | "table_added" | "table_removed" | "joined" | "left" | "removed"
  // A conversation's document, when a person — not Maurice, whose reply says
  // it — added one, changed it by hand or took it away
  // (services/conversationDocuments.ts). An app that does not know these
  // kinds shows nothing for them.
  | "document_added" | "document_edited" | "document_removed";

export interface ConversationEvent {
  id: string;
  conversation_id: string;
  kind: EventKind;
  /** Who did it: who put the item there, who added the newcomer, who left. */
  actor: { id: string; display_name: string; avatar_color: string | null } | null;
  /** table_*: { item: { type, id, title }, added_by? }; joined/removed: { member: { id, display_name } };
   *  document_*: { document: { id, title, version? } }. */
  data: Record<string, unknown>;
  created_at: string;
}

type Row = {
  id: string; conversation_id: string; kind: EventKind; data: string; created_at: string;
  actor_id: string | null; display_name: string | null; avatar_color: string | null;
};

function shape(r: Row): ConversationEvent {
  let data: Record<string, unknown> = {};
  try { data = JSON.parse(r.data); } catch {}
  return {
    id: r.id,
    conversation_id: r.conversation_id,
    kind: r.kind,
    actor: r.actor_id ? { id: r.actor_id, display_name: r.display_name ?? "", avatar_color: r.avatar_color } : null,
    data,
    created_at: r.created_at,
  };
}

const SELECT = `SELECT e.id, e.conversation_id, e.kind, e.data, e.created_at, e.actor_id,
                       u.display_name, u.avatar_color
                FROM conversation_events e LEFT JOIN users u ON u.id = e.actor_id`;

/** Record an event and tell the room's sockets. Returns it as listed. */
export function recordEvent(
  conversationId: string,
  actorId: string | null,
  kind: EventKind,
  data: Record<string, unknown> = {},
): ConversationEvent {
  const id = crypto.randomUUID();
  db.run(
    `INSERT INTO conversation_events (id, conversation_id, actor_id, kind, data) VALUES (?, ?, ?, ?, ?)`,
    [id, conversationId, actorId, kind, JSON.stringify(data)],
  );
  const event = shape(db.query(`${SELECT} WHERE e.id = ?`).get(id) as Row);
  publishToRoom(conversationId, { type: "event", event });
  return event;
}

/** A conversation's events, oldest first. */
export function listEvents(conversationId: string): ConversationEvent[] {
  return (db.query(`${SELECT} WHERE e.conversation_id = ? ORDER BY e.created_at, e.rowid`).all(conversationId) as Row[]).map(shape);
}
