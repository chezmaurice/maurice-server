/**
 * A member's note, written, read and changed by a person (by hand in the app,
 * or as a copy of a document) and not by a model.
 *
 * Written through the garden tool, as the note's owner: it is what writes a
 * note, commits it and has it indexed.
 */
import fs from "node:fs";
import path from "node:path";
import { memberLocale } from "./domainBriefs";
import { folderForType, FRONT_MATTER, getNote, invalidateNotes, textId, textPlace, TEXT_FOLDERS, typeKey } from "./composer/notes";
import { gardensRoot } from "./gardensRoot";
import { getUser } from "./users";
import { dropShares } from "./gardens";
import { trashing } from "./noteTrash";
import { forgetNoteLinks } from "./gardenTools";
import { gardenFor } from "../../data-api/services/gardenFiche";
import { staysInside } from "../../lib/pathInside";

type NewNote = { id: string; title: string; locale: string; body: string; type?: string };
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
export async function keepNote(memberId: string, title: string, body: string, fallback = "note", type: string | null = null): Promise<{ id: string; locale: string; title: string } | null> {
  const locale = memberLocale(memberId) === "fr" ? "fr" : "en";
  const base = noteSlug(title, fallback);
  let error: string | undefined;
  try {
    for (let n = 1; n <= 20; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      const kept = await keeper(memberId, { id, title, locale, body, ...(type ? { type } : {}) });
      if (kept.ok) {
        invalidateNotes(memberId);
        return { id: textId(folderForType(type), locale, id), locale, title };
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

// ── Reading and changing one ────────────────────────────────────

export interface NoteText {
  title: string;
  locale: string;
  /** The Markdown under the front matter, without the blank lines around it. */
  text: string;
  /** Which state of the file this is: a change says the one it started from. */
  version: string;
  encrypted: boolean;
  /** What it is: its type, or what its folder says. */
  type: string | null;
  /** The garden tool writes `.md` files only. */
  writable: boolean;
}

/** The note as its file is now — never from the scan's cache. */
export function readNote(ownerId: string, slug: string): NoteText | null {
  const owner = getUser(ownerId), meta = getNote(ownerId, slug);
  if (!owner || !meta) return null;
  for (const ext of [".md", ".mdx"]) {
    const garden = path.join(gardensRoot(), owner.username), at = textPlace(slug, meta.locale), file = path.join(garden, at.folder, at.locale, at.name + ext);
    // A link pushed into the notes is not followed out of them.
    if (!staysInside(garden, file)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    const m = raw.match(FRONT_MATTER);
    return {
      title: meta.title, type: meta.type ?? null, locale: meta.locale, encrypted: meta.isEncrypted,
      text: (m ? m[2] ?? "" : raw).replace(/^\s*\n/, "").trimEnd(),
      version: new Bun.CryptoHasher("sha256").update(raw).digest("hex").slice(0, 32),
      writable: ext === ".md",
    };
  }
  return null;
}

type NoteEdit = { id: string; locale: string; title?: string; body?: string; version?: string; type?: string | null };
type Editor = (ownerId: string, note: NoteEdit) => Promise<{ ok: boolean; error?: string }>;

async function editViaGardenTool(ownerId: string, note: NoteEdit) {
  const { McpSession } = await import("./mcpClient");
  const session = await McpSession.open(ownerId);
  const { text, isError } = await session.callTool("garden__update_note", note);
  return isError || text.startsWith("Error") ? { ok: false, error: text } : { ok: true };
}

let editor: Editor = editViaGardenTool;
/** Tests replace the garden tool. */
export function setNoteEditor(fn: Editor | null): void {
  editor = fn ?? editViaGardenTool;
}

/** One change at a time in a note: two saves at once would both find the file as they left it. */
const busy = new Map<string, Promise<unknown>>();
function inTurn<T>(ownerId: string, slug: string, work: () => Promise<T>): Promise<T> {
  const key = `${ownerId}/${slug}`;
  const run = (busy.get(key) ?? Promise.resolve()).then(work);
  const settled = run.catch(() => {});
  busy.set(key, settled);
  settled.then(() => { if (busy.get(key) === settled) busy.delete(key); });
  return run;
}

export type NoteChange = { ok: true; note: NoteText } | { ok: false; error: "gone" | "write_failed" } | { ok: false; error: "stale"; note: NoteText };

/** Changes the note if it is still as `base` says; otherwise hands back what it has become. */
export async function changeNote(ownerId: string, slug: string, change: { title: string; text: string; base: string }): Promise<NoteChange> {
  return inTurn(ownerId, slug, async (): Promise<NoteChange> => {
    const now = readNote(ownerId, slug);
    if (!now) return { ok: false, error: "gone" };
    if (now.version !== change.base) return { ok: false, error: "stale", note: now };
    try {
      const done = await editor(ownerId, {
        id: slug, locale: now.locale, body: change.text, version: now.version,
        ...(change.title === now.title ? {} : { title: change.title }),
      });
      if (!done.ok) throw new Error(done.error);
    } catch (err) {
      console.error("[notes] a note could not be changed:", (err as Error)?.message);
      return { ok: false, error: "write_failed" };
    }
    invalidateNotes(ownerId);
    const note = readNote(ownerId, slug);
    return note ? { ok: true, note } : { ok: false, error: "gone" };
  });
}

/** Says what the note is; null, or what its folder says already, leaves the
 *  front matter without a type. The file stays where it is. */
export async function setNoteType(ownerId: string, slug: string, type: string | null): Promise<NoteChange> {
  return inTurn(ownerId, slug, async (): Promise<NoteChange> => {
    invalidateNotes(ownerId);
    const now = readNote(ownerId, slug);
    if (!now) return { ok: false, error: "gone" };
    const byFolder = TEXT_FOLDERS[textPlace(slug, now.locale).folder];
    try {
      const done = await editor(ownerId, { id: slug, locale: now.locale, type: type && typeKey(type) === byFolder ? null : type });
      if (!done.ok) throw new Error(done.error);
    } catch (err) {
      console.error("[notes] a note's type could not be changed:", (err as Error)?.message);
      return { ok: false, error: "write_failed" };
    }
    invalidateNotes(ownerId);
    const note = readNote(ownerId, slug);
    return note ? { ok: true, note } : { ok: false, error: "gone" };
  });
}

// ── Deleting one ────────────────────────────────────────────────

type Remover = (ownerId: string, note: { id: string; locale: string }) => Promise<{ ok: boolean; error?: string }>;

/** The tool takes the picture, the fragments and the search index with it. */
async function removeViaGardenTool(ownerId: string, note: { id: string; locale: string }) {
  const { McpSession } = await import("./mcpClient");
  const session = await McpSession.open(ownerId);
  const { text, isError } = await session.callTool("garden__delete_note", { ...note, confirm: true });
  return isError || text.startsWith("Error") ? { ok: false, error: text } : { ok: true };
}

let remover: Remover = removeViaGardenTool;
/** Tests replace the garden tool. */
export function setNoteRemover(fn: Remover | null): void {
  remover = fn ?? removeViaGardenTool;
}

/** Deletes a note, and with it its audience and the index lines that led to it.
 *  It waits in the trash (noteTrash.ts). */
export async function removeNote(ownerId: string, slug: string): Promise<"ok" | "gone" | "write_failed"> {
  return inTurn(ownerId, slug, async () => {
    const now = readNote(ownerId, slug);
    if (!now) return "gone";
    try {
      const done = await trashing(ownerId, slug, now.locale, () => remover(ownerId, { id: slug, locale: now.locale }), (r) => r.ok);
      if (!done.ok) throw new Error(done.error);
    } catch (err) {
      console.error("[notes] a note could not be deleted:", (err as Error)?.message);
      return "write_failed";
    }
    dropShares(ownerId, slug);
    invalidateNotes(ownerId);
    // Not under the note's other language, which still answers to the name.
    const garden = gardenFor(ownerId);
    try { if (garden && !getNote(ownerId, slug)) forgetNoteLinks(garden, slug); }
    catch (err) { console.error("[notes] links to a deleted note stayed:", (err as Error)?.message); }
    invalidateNotes(ownerId);
    return "ok";
  });
}
