/**
 * Who may read the cover of an entry in a member's notes.
 *
 * A cover sits under `images/resources/` of its owner's notes and is named
 * after the entry: an address anyone can guess from a title. Served to
 * whoever asks, it says that this member keeps an entry on that book — their
 * reading. So a cover is its owner's, and beyond them only someone it was put
 * in front of: a member the entry is shared with, or a participant of a
 * conversation where a card of it was shown.
 *
 * `MAURICE_GARDEN_COVERS=members` makes that the rule for every request. It is
 * off as shipped: the apps load covers without saying who they are, and a
 * household turns it on once they do — as for a conversation's pictures
 * (services/images.ts).
 */
import fs from "node:fs";
import path from "node:path";
import db from "../db";
import { gardensRoot } from "./gardensRoot";
import { staysInside } from "../../lib/pathInside";

export function coversForMembersOnly(): boolean {
  return (process.env.MAURICE_GARDEN_COVERS ?? "").trim().toLowerCase() === "members";
}

/** `image:` lines of an entry's card and fiche, as written in their frontmatter. */
function imagesOf(file: string): string[] {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const end = text.startsWith("---") ? text.indexOf("\n---", 3) : -1;
  if (end < 0) return [];
  return [...text.slice(0, end).matchAll(/^\s*image:\s*(.+?)\s*$/gm)].map((m) => m[1]!.replace(/^['"]|['"]$/g, ""));
}

const like = (s: string) => `%${s.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

/**
 * `rest` is the cover's path under the owner's `images/resources/`.
 */
export function mayReadCover(ownerUsername: string, rest: string, memberId: string | null | undefined): boolean {
  if (!memberId || !rest || rest.includes("..")) return false;
  const owner = db.query(`SELECT id FROM users WHERE username = ?`).get(ownerUsername) as { id: string } | null;
  if (!owner) return false;
  if (owner.id === memberId) return true;

  const asPage = `/images/${ownerUsername}/resources/${rest}`;
  const asOpen = `/api/garden-images/${ownerUsername}/${rest}`;

  // An entry of the owner's that is shared with this member, and wears this cover.
  const root = path.join(gardensRoot(), ownerUsername);
  const shared = db
    .query(`SELECT collection, locale, slug FROM entry_shares WHERE owner_id = ? AND member_id = ?`)
    .all(owner.id, memberId) as { collection: string; locale: string; slug: string }[];
  for (const s of shared) {
    for (const name of [`${s.slug}.md`, `${s.slug}-fiche.md`]) {
      const file = path.join(root, s.collection, s.locale, name);
      if (!staysInside(root, file)) continue;
      if (imagesOf(file).some((image) => image === asPage || image === asOpen)) return true;
    }
  }

  // A card of it shown in a conversation this member takes part in: in a
  // message, or put on the room's table (composer/roomTable.ts records it as
  // an event of the thread, with its cover).
  return !!db
    .query(
      `SELECT 1 FROM messages m
         JOIN conversation_participants p ON p.conversation_id = m.conversation_id
        WHERE p.member_id = ?1
          AND (m.content LIKE ?2 ESCAPE '\\' OR m.content LIKE ?3 ESCAPE '\\'
            OR m.data LIKE ?2 ESCAPE '\\' OR m.data LIKE ?3 ESCAPE '\\')
       UNION ALL
       SELECT 1 FROM conversation_events e
         JOIN conversation_participants p ON p.conversation_id = e.conversation_id
        WHERE p.member_id = ?1
          AND (e.data LIKE ?2 ESCAPE '\\' OR e.data LIKE ?3 ESCAPE '\\')
        LIMIT 1`,
    )
    .get(memberId, like(asPage), like(asOpen));
}
