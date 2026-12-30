// The note a conversation is about (services/conversationNotes.ts). Mounted
// beside the conversations router, under /api/conversations. Every route
// answers 404 to someone who is not in the conversation.
//
// GET    /:id/note                              { note, changes, latest }: see NoteState
// PUT    /:id/note { owner_id, slug }           → the same; 409 not_alone in a room,
//                                               403 read_only / encrypted, 404 when it is not theirs
// DELETE /:id/note                              → { ok }: the conversation is no longer about it
// POST   /:id/note/changes/:change/undo         → the same as GET, once done
// POST   /:id/note/changes/:change/accept       409 outdated when the note was
// POST   /:id/note/changes/:change/refuse       changed since; 502 write_failed

import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { getConversation } from "../services/conversations";
import { joinNote, noteState, partNote, settleChange, type NoteRefusal } from "../services/conversationNotes";

const notes = new Hono();

notes.use("/*", requireAuth);

const STATUS: Record<NoteRefusal, 403 | 404 | 409 | 502> = {
  not_found: 404, not_alone: 409, read_only: 403, encrypted: 403, outdated: 409, write_failed: 502,
};
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const mine = (c: any) => getConversation(c.req.param("id"), c.get("userId"));

notes.get("/:id/note", (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  return c.json(noteState(convo.id, c.get("userId")));
});

notes.put("/:id/note", async (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  if (convo.read_only) return c.json({ error: "read_only" }, 403);
  const body = (await c.req.json().catch(() => null)) as { owner_id?: unknown; slug?: unknown } | null;
  if (typeof body?.owner_id !== "string" || typeof body.slug !== "string" || !SLUG_RE.test(body.slug)) return c.json({ error: "owner_id and slug required" }, 400);
  const done = joinNote(convo.id, c.get("userId"), body.owner_id, body.slug);
  return done.ok ? c.json(noteState(convo.id, c.get("userId"))) : c.json({ error: done.error }, STATUS[done.error]);
});

notes.delete("/:id/note", (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  partNote(convo.id);
  return c.json({ ok: true });
});

notes.post("/:id/note/changes/:change/:answer{undo|accept|refuse}", async (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  const done = await settleChange(convo.id, c.get("userId"), c.req.param("change"), c.req.param("answer") as "undo" | "accept" | "refuse");
  return done.ok ? c.json(noteState(convo.id, c.get("userId"))) : c.json({ error: done.error }, STATUS[done.error]);
});

export default notes;
