/**
 * A new note in a member's own garden, written by the member (by hand in the
 * app, or as a copy of a document) and not by a model.
 *
 * Through the garden tool, as the member: it is what writes a note, commits it
 * and has it indexed.
 */
import { memberLocale } from "./domainBriefs";
import { invalidateNotes } from "./composer/notes";

type NewNote = { id: string; title: string; locale: string; body: string };
export type Keeper = (memberId: string, note: NewNote) => Promise<{ ok: boolean; exists?: boolean; error?: string }>;

async function viaGardenTool(memberId: string, note: NewNote) {
  const { McpSession } = await import("./mcpClient");
  const session = await McpSession.open(memberId);
  const { text, isError } = await session.callTool("garden__create_note", note);
  if (!isError && !text.startsWith("Error")) return { ok: true };
  return { ok: false, exists: /already exists/i.test(text), error: text };
}

let keeper: Keeper = viaGardenTool;
/** Tests replace the garden tool. */
export function setNoteKeeper(fn: Keeper | null): void {
  keeper = fn ?? viaGardenTool;
}

export const noteSlug = (title: string, fallback: string) =>
  title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "") || fallback;

/** Writes the note under the first free name; null when it could not be written. */
export async function keepNote(memberId: string, title: string, body: string, fallback = "note"): Promise<{ id: string; locale: string; title: string } | null> {
  const locale = memberLocale(memberId) === "fr" ? "fr" : "en";
  const base = noteSlug(title, fallback);
  let error: string | undefined;
  try {
    for (let n = 1; n <= 20; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      const kept = await keeper(memberId, { id, title, locale, body });
      if (kept.ok) {
        invalidateNotes(memberId);
        return { id, locale, title };
      }
      error = kept.error;
      if (!kept.exists) break;
    }
  } catch (err) {
    error = (err as Error)?.message;
  }
  console.error("[notes] a new note could not be written:", error);
  return null;
}
