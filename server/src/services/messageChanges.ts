/**
 * A member changes or deletes a message of theirs.
 *
 * Only while Maurice has not answered it: a reply that no longer follows from
 * the question above it would misrepresent both. Deleting is for everyone in
 * the room, and what was derived from the text goes with it — the stored
 * summary of the conversation, the entries it offered; the search index is
 * told by the route. The one thing kept is the copy a report rests on.
 */
import db from "../db";
import { getConversation, getMessages, type Message } from "./conversations";
import { currentTurn } from "./turns";

export type ChangeRefusal = "not_found" | "not_yours" | "answered" | "reply_in_progress" | "read_only";

interface Row {
  rowid: number;
  role: string;
  content: string;
  author_id: string | null;
  links: string | null;
  created_at: string;
}

function changeable(conversationId: string, messageId: string, memberId: string): Row | ChangeRefusal {
  const convo = getConversation(conversationId, memberId);
  if (!convo) return "not_found";
  const row = db
    .query(`SELECT rowid, role, content, author_id, links, created_at FROM messages WHERE id = ? AND conversation_id = ?`)
    .get(messageId, conversationId) as Row | null;
  if (!row) return "not_found";
  if (row.role !== "user" || row.author_id !== memberId) return "not_yours";
  if (convo.read_only) return "read_only";
  const running = currentTurn(conversationId);
  if (running && !running.snapshot.finished) return "reply_in_progress";
  const answered = db
    .query(`SELECT 1 FROM messages WHERE conversation_id = ? AND role = 'assistant' AND rowid > ? LIMIT 1`)
    .get(conversationId, row.rowid);
  return answered ? "answered" : row;
}

/** A report on this message keeps the words it was made about — the first
 *  copy: a second change does not replace it. */
function keepReportedCopy(messageId: string, row: Row): void {
  db.run(
    `UPDATE reports SET message_copy = ? WHERE target_type = 'message' AND target_id = ? AND message_copy IS NULL`,
    [JSON.stringify({ content: row.content, author_id: row.author_id, created_at: row.created_at }), messageId],
  );
}

function forgetSummary(conversationId: string): void {
  db.run(`DELETE FROM conversation_summaries WHERE conversation_id = ?`, [conversationId]);
}

/** The photos that lead a message, one per line, as POST …/messages wrote them. */
const LEADING_IMAGES = /^(?:!\[[^\]]*\]\(\/api\/images\/[^)]+\)\s*)+/;

/** Replace the text. The photos it was sent with stay, and the cards of the
 *  addresses still in it. */
export function changeMessage(
  conversationId: string,
  messageId: string,
  memberId: string,
  text: string,
): { message: Message } | { refused: ChangeRefusal } {
  const row = changeable(conversationId, messageId, memberId);
  if (typeof row === "string") return { refused: row };
  const images = row.content.match(LEADING_IMAGES)?.[0].trim();
  const content = images ? `${images}\n\n${text}` : text;
  if (content !== row.content) {
    const cards = (row.links ? JSON.parse(row.links) : []) as { url: string }[];
    const links = cards.filter((l) => content.includes(l.url));
    db.transaction(() => {
      keepReportedCopy(messageId, row);
      db.run(`UPDATE messages SET content = ?, links = ?, edited_at = datetime('now') WHERE id = ?`, [
        content, links.length ? JSON.stringify(links) : null, messageId,
      ]);
      forgetSummary(conversationId);
    })();
  }
  return { message: getMessages(conversationId).find((m) => m.id === messageId)! };
}

export function deleteMessage(
  conversationId: string,
  messageId: string,
  memberId: string,
): { ok: true } | { refused: ChangeRefusal } {
  const row = changeable(conversationId, messageId, memberId);
  if (typeof row === "string") return { refused: row };
  db.transaction(() => {
    keepReportedCopy(messageId, row);
    db.run(`DELETE FROM messages WHERE id = ?`, [messageId]);
    db.run(`DELETE FROM entry_suggestions WHERE message_id = ? AND state = 'proposed'`, [messageId]);
    forgetSummary(conversationId);
  })();
  return { ok: true };
}

/** Whether the conversation ends on this message. */
export function endsOn(conversationId: string, messageId: string): boolean {
  const last = db
    .query(`SELECT id FROM messages WHERE conversation_id = ? ORDER BY rowid DESC LIMIT 1`)
    .get(conversationId) as { id: string } | null;
  return last?.id === messageId;
}
