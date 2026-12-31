import { Hono } from "hono";
import { getUser, listUsers, isGuest } from "../services/users";
import { cleanType, folderForType, getNote, isPlainNote } from "../services/composer/notes";
import { emptyNoteTrash, restoreNote, trashCount, trashedNotes, TRASH_DAYS } from "../services/noteTrash";
import { fileNote, getProject } from "../services/projects";
import { changeNote, keepNote, readNote, removeNote, setNoteType, type NoteText } from "../services/noteKeeper";
import {
  gardensFor,
  gardenFor,
  setGardenTheme,
  sharesFor,
  tendsNote,
  addShare,
  dropShares,
  mayWriteNote,
  noteAudience,
  writersOf,
  removeSelf,
  removeShare,
} from "../services/gardens";

// Shared gardens API (account-scoped via the /api/v1/* userId gate).
//
//   GET    /api/v1/gardens                         → every garden I belong to
//   PATCH  /api/v1/gardens/:id                     → set its web theme (any gardener)
//   POST   /api/v1/gardens/notes                   → 201 { note }: a note written by hand, in my own garden,
//                                                    { title?, text, with?: [member ids], can_write?, type? } — shared from the start
//   GET    /api/v1/gardens/trash                    → { days, notes }: what the member deleted, kept thirty days
//   POST   /api/v1/gardens/trash/:id/restore        → { note }: back, for those who were reading it
//   DELETE /api/v1/gardens/trash[/:id]              for good: all of it, or one
//   DELETE /api/v1/gardens/note/:owner/:slug        its owner only: the note, its audience, the index lines to it
//   GET    /api/v1/gardens/note/:owner/:slug        → { note, can_write, is_owner, members }: for its audience
//   PUT    /api/v1/gardens/note/:owner/:slug        { title, text, base } → { note }: its owner, or someone who may
//                                                    write in it; 409 { error: "stale", note } when it moved since `base`
//   PUT    /api/v1/gardens/note/:owner/:slug/type   { type: string | null } → { note }: its owner says what it is
//   GET    /api/v1/gardens/note/:owner/:slug/access → who tends a note
//   POST   /api/v1/gardens/note/:owner/:slug/share  → { member_id, can_write? }: the owner brings someone in, or changes what they may do
//   POST   /api/v1/gardens/note/:owner/:slug/leave  → remove yourself — never others

const gardens = new Hono();

// A note's name, or a post's id (services/composer/notes.ts).
const SLUG_RE = /^[a-z0-9-]+$|^[a-z]+\.[a-z]{2}\.[a-z0-9-]+$/;

gardens.get("/", (c) => {
  const memberId = c.get("userId") as string;
  // Guests have no garden — the section simply doesn't exist for them.
  if (isGuest(memberId)) return c.json({ gardens: [] });
  // `can_write`: this server takes a note written by hand (POST /notes).
  // `trash`: it keeps what is deleted, and holds that many.
  // `beside`: a conversation can be about one (routes/conversationNotes.ts).
  return c.json({ gardens: gardensFor(memberId), can_write: true, beside: true, types: true, trash: trashCount(memberId) });
});

/** Longer than any note written by hand; short of what would stall the index. */
const NOTE_MAX = 200_000;

gardens.get("/trash", (c) => {
  const memberId = c.get("userId") as string;
  if (isGuest(memberId)) return c.json({ error: "Forbidden" }, 403);
  return c.json({ days: TRASH_DAYS, notes: trashedNotes(memberId) });
});

gardens.post("/trash/:id/restore", (c) => {
  const memberId = c.get("userId") as string;
  if (isGuest(memberId)) return c.json({ error: "Forbidden" }, 403);
  try {
    const note = restoreNote(memberId, c.req.param("id"));
    return note ? c.json({ ok: true, note }) : c.json({ error: "Note not found" }, 404);
  } catch (err) {
    console.error("[notes] a note could not be restored:", (err as Error).message);
    return c.json({ error: "write_failed" }, 502);
  }
});

gardens.delete("/trash/:id", (c) =>
  emptyNoteTrash(c.get("userId") as string, c.req.param("id")) ? c.json({ ok: true }) : c.json({ error: "Note not found" }, 404));

gardens.delete("/trash", (c) => {
  emptyNoteTrash(c.get("userId") as string);
  return c.json({ ok: true });
});

gardens.post("/notes", async (c) => {
  const memberId = c.get("userId") as string;
  if (isGuest(memberId)) return c.json({ error: "Forbidden" }, 403);
  const body = (await c.req.json().catch(() => null)) as { title?: unknown; text?: unknown; with?: unknown; can_write?: unknown; project?: unknown; type?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text.trim() : "";
  // No title given: the first line of the text is one.
  const title = ((typeof body?.title === "string" && body.title.trim()) || (text.split("\n")[0] ?? "").replace(/^#+\s*/, "")).replace(/\s+/g, " ").trim().slice(0, 200);
  if (!title) return c.json({ error: "empty" }, 400);
  if (text.length > NOTE_MAX) return c.json({ error: "too_long", max: NOTE_MAX }, 413);
  // Everyone is checked before anything is written: a note is never left
  // shared with half of the people it was meant for.
  const wanted = body?.with ?? [];
  if (!Array.isArray(wanted) || !wanted.every((id) => typeof id === "string")) return c.json({ error: "Bad members" }, 400);
  const others = [...new Set(wanted as string[])].filter((id) => id !== memberId);
  if (others.some((id) => { const u = getUser(id); return !u || u.role === "guest"; })) return c.json({ error: "Unknown member" }, 400);
  const type = body?.type == null ? null : cleanType(body.type);
  if (body?.type != null && !type) return c.json({ error: "Bad type" }, 400);
  // A post is read on the site; only notes have an audience.
  if (others.length && folderForType(type) !== "notes") return c.json({ error: "not_shareable" }, 400);
  // Written in a project: one of their own, known before the note is kept.
  const project = body?.project ?? null;
  if (project !== null && (typeof project !== "string" || !getProject(project, memberId)?.mine)) return c.json({ error: "Unknown project" }, 400);
  const note = await keepNote(memberId, title, text, "note", type);
  if (!note) return c.json({ error: "write_failed" }, 502);
  // A note of that name may have left its audience behind.
  dropShares(memberId, note.id);
  for (const id of others) addShare(memberId, note.id, id, body?.can_write === true);
  if (project) fileNote(project, memberId, note.id);
  return c.json({ note: { ...note, owner_id: memberId } }, 201);
});

/** What a reader of the note is told about it. */
function noteFor(memberId: string, ownerId: string, slug: string, note: NoteText) {
  const audience = noteAudience(ownerId, slug);
  return {
    note: { owner_id: ownerId, slug, title: note.title, locale: note.locale, type: note.type, text: note.text, version: note.version },
    is_owner: memberId === ownerId,
    can_write: note.writable && mayWriteNote(ownerId, slug, memberId),
    members: listUsers().filter((u) => audience.includes(u.id)).map((u) => ({
      member_id: u.id, username: u.username, display_name: u.display_name, avatar_color: u.avatar_color, avatar_url: u.avatar_url,
    })),
  };
}

/** The note, for someone in its audience; or the answer that refuses. A note
 *  that is not theirs is not said to exist. */
function theirs(c: any): { ownerId: string; slug: string; note: NoteText } | Response {
  const memberId = c.get("userId") as string, ownerId = c.req.param("owner"), slug = c.req.param("slug");
  if (!SLUG_RE.test(slug)) return c.json({ error: "Bad slug" }, 400);
  if (isGuest(memberId) || !tendsNote(ownerId, slug, memberId)) return c.json({ error: "Note not found" }, 404);
  const note = readNote(ownerId, slug);
  if (!note) return c.json({ error: "Note not found" }, 404);
  // Behind a password, for its owner too: the web page is what asks for it.
  if (note.encrypted) return c.json({ error: "encrypted" }, 403);
  return { ownerId, slug, note };
}

gardens.get("/note/:owner/:slug", (c) => {
  const found = theirs(c);
  if (found instanceof Response) return found;
  return c.json(noteFor(c.get("userId"), found.ownerId, found.slug, found.note));
});

gardens.put("/note/:owner/:slug", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { title?: unknown; text?: unknown; base?: unknown } | null;
  const found = theirs(c);
  if (found instanceof Response) return found;
  const memberId = c.get("userId") as string, { ownerId, slug } = found;
  if (!found.note.writable || !mayWriteNote(ownerId, slug, memberId)) return c.json({ error: "read_only" }, 403);
  if (typeof body?.title !== "string" || typeof body.text !== "string" || typeof body.base !== "string") return c.json({ error: "title, text and base required" }, 400);
  const title = body.title.replace(/\s+/g, " ").trim().slice(0, 200);
  if (!title) return c.json({ error: "empty" }, 400);
  if (body.text.length > NOTE_MAX) return c.json({ error: "too_long", max: NOTE_MAX }, 413);
  const done = await changeNote(ownerId, slug, { title, text: body.text.trimEnd(), base: body.base });
  if (done.ok) return c.json(noteFor(memberId, ownerId, slug, done.note));
  if (done.error === "stale") return c.json({ error: "stale", ...noteFor(memberId, ownerId, slug, done.note) }, 409);
  return done.error === "gone" ? c.json({ error: "Note not found" }, 404) : c.json({ error: "write_failed" }, 502);
});

gardens.put("/note/:owner/:slug/type", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { type?: unknown } | null;
  const found = theirs(c);
  if (found instanceof Response) return found;
  const memberId = c.get("userId") as string, { ownerId, slug } = found;
  if (memberId !== ownerId) return c.json({ error: "not_owner" }, 403);
  if (!found.note.writable) return c.json({ error: "read_only" }, 403);
  const type = body?.type === null ? null : cleanType(body?.type);
  if (body?.type !== null && !type) return c.json({ error: "Bad type" }, 400);
  const done = await setNoteType(ownerId, slug, type);
  if (done.ok) return c.json(noteFor(memberId, ownerId, slug, done.note));
  return done.error === "gone" ? c.json({ error: "Note not found" }, 404) : c.json({ error: "write_failed" }, 502);
});

/** Its owner deletes it, for everyone; someone it is shared with leaves it instead. */
gardens.delete("/note/:owner/:slug", async (c) => {
  const memberId = c.get("userId") as string, ownerId = c.req.param("owner"), slug = c.req.param("slug");
  if (!SLUG_RE.test(slug)) return c.json({ error: "Bad slug" }, 400);
  if (isGuest(memberId) || !tendsNote(ownerId, slug, memberId)) return c.json({ error: "Note not found" }, 404);
  if (memberId !== ownerId) return c.json({ error: "not_owner" }, 403);
  const done = await removeNote(ownerId, slug);
  return done === "ok" ? c.json({ ok: true }) : done === "gone" ? c.json({ error: "Note not found" }, 404) : c.json({ error: "write_failed" }, 502);
});

gardens.patch("/:id", async (c) => {
  const memberId = c.get("userId") as string;
  const id = c.req.param("id");
  if (!id.split("+").includes(memberId)) {
    return c.json({ error: "You don't share these notes" }, 403);
  }
  const body = (await c.req.json().catch(() => ({}))) as { web_theme?: string };
  const theme = (body.web_theme ?? "").trim();
  if (!theme || !/^[a-z0-9_-]+$/i.test(theme)) {
    return c.json({ error: "web_theme required" }, 400);
  }
  setGardenTheme(id, theme);
  return c.json({ ok: true, id, web_theme: theme });
});

// Who tends a note: every household member, flagged tends/is_owner/is_self —
// the access card renders Share buttons for the rest of the household.
gardens.get("/note/:owner/:slug/access", (c) => {
  const memberId = c.get("userId") as string;
  const ownerId = c.req.param("owner");
  const slug = c.req.param("slug");
  if (!SLUG_RE.test(slug)) return c.json({ error: "Bad slug" }, 400);
  const owner = getUser(ownerId);
  if (!owner) return c.json({ error: "Unknown owner" }, 404);
  if (!tendsNote(ownerId, slug, memberId)) return c.json({ error: "Forbidden" }, 403);
  const note = getNote(ownerId, slug);
  if (!note) return c.json({ error: "Note not found" }, 404);

  const shared = new Set(sharesFor(ownerId, slug)), writers = new Set(writersOf(ownerId, slug));
  const members = listUsers()
    .filter((u) => u.role !== "guest")
    .map((u) => ({
      member_id: u.id,
      username: u.username,
      display_name: u.display_name,
      avatar_color: u.avatar_color,
      avatar_url: u.avatar_url,
      tends: u.id === ownerId || shared.has(u.id),
      can_write: u.id === ownerId || writers.has(u.id),
      is_owner: u.id === ownerId,
      is_self: u.id === memberId,
    }));
  return c.json({ owner_id: ownerId, slug, title: note.title, members });
});

// Share wider: the owner brings in another household member. Until 29
// November 2026 anyone in the audience could; what a member shares with one
// person now goes no further without them.
gardens.post("/note/:owner/:slug/share", async (c) => {
  const memberId = c.get("userId") as string;
  const ownerId = c.req.param("owner");
  const slug = c.req.param("slug");
  if (!SLUG_RE.test(slug)) return c.json({ error: "Bad slug" }, 400);
  if (!tendsNote(ownerId, slug, memberId)) return c.json({ error: "Forbidden" }, 403);
  if (memberId !== ownerId) return c.json({ error: "Only the note's owner shares it", code: "not_owner" }, 403);
  if (!isPlainNote(slug)) return c.json({ error: "Only notes are shared", code: "not_shareable" }, 400);
  if (!getNote(ownerId, slug)) return c.json({ error: "Note not found" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as { member_id?: string; can_write?: unknown };
  const target = getUser(body.member_id ?? "");
  if (!target || target.role === "guest") return c.json({ error: "Unknown member" }, 400);
  addShare(ownerId, slug, target.id, typeof body.can_write === "boolean" ? body.can_write : undefined);
  return c.json({ ok: true });
});

// The owner takes someone out of the audience. Nobody else can: a member who
// was brought in may leave, and may not remove another.
gardens.post("/note/:owner/:slug/unshare", async (c) => {
  const memberId = c.get("userId") as string;
  const ownerId = c.req.param("owner");
  const slug = c.req.param("slug");
  if (!SLUG_RE.test(slug)) return c.json({ error: "Bad slug" }, 400);
  if (memberId !== ownerId) return c.json({ error: "Forbidden", code: "not_owner" }, 403);
  const body = (await c.req.json().catch(() => ({}))) as { member_id?: string };
  if (!body.member_id) return c.json({ error: "member_id required" }, 400);
  return removeShare(ownerId, slug, body.member_id) ? c.json({ ok: true }) : c.json({ error: "Not shared with them" }, 404);
});

// Remove yourself — never others. The owner hosts the note and can't leave it.
gardens.post("/note/:owner/:slug/leave", (c) => {
  const memberId = c.get("userId") as string;
  const ownerId = c.req.param("owner");
  const slug = c.req.param("slug");
  if (!SLUG_RE.test(slug)) return c.json({ error: "Bad slug" }, 400);
  if (memberId === ownerId) {
    return c.json({ error: "You host this note — share or unshare it, but it stays yours" }, 400);
  }
  if (!tendsNote(ownerId, slug, memberId)) return c.json({ error: "Forbidden" }, 403);
  removeSelf(ownerId, slug, memberId);
  return c.json({ ok: true });
});

export default gardens;
