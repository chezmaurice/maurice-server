import { Hono } from "hono";
import { getUser, listUsers, isGuest } from "../services/users";
import { getNote } from "../services/composer/notes";
import { keepNote } from "../services/noteKeeper";
import {
  gardensFor,
  gardenFor,
  setGardenTheme,
  sharesFor,
  tendsNote,
  addShare,
  dropShares,
  removeSelf,
  removeShare,
} from "../services/gardens";

// Shared gardens API (account-scoped via the /api/v1/* userId gate).
//
//   GET    /api/v1/gardens                         → every garden I belong to
//   PATCH  /api/v1/gardens/:id                     → set its web theme (any gardener)
//   POST   /api/v1/gardens/notes                   → 201 { note }: a note written by hand, in my own garden,
//                                                    { title?, text, with?: [member ids] } — shared from the start
//   GET    /api/v1/gardens/note/:owner/:slug/access → who tends a note
//   POST   /api/v1/gardens/note/:owner/:slug/share  → share wider (any tender)
//   POST   /api/v1/gardens/note/:owner/:slug/leave  → remove yourself — never others

const gardens = new Hono();

const SLUG_RE = /^[a-z0-9-]+$/;

gardens.get("/", (c) => {
  const memberId = c.get("userId") as string;
  // Guests have no garden — the section simply doesn't exist for them.
  if (isGuest(memberId)) return c.json({ gardens: [] });
  // `can_write`: this server takes a note written by hand (POST /notes).
  return c.json({ gardens: gardensFor(memberId), can_write: true });
});

/** Longer than any note written by hand; short of what would stall the index. */
const NOTE_MAX = 200_000;

gardens.post("/notes", async (c) => {
  const memberId = c.get("userId") as string;
  if (isGuest(memberId)) return c.json({ error: "Forbidden" }, 403);
  const body = (await c.req.json().catch(() => null)) as { title?: unknown; text?: unknown; with?: unknown } | null;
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
  const note = await keepNote(memberId, title, text);
  if (!note) return c.json({ error: "write_failed" }, 502);
  // A note of that name may have left its audience behind.
  dropShares(memberId, note.id);
  for (const id of others) addShare(memberId, note.id, id);
  return c.json({ note: { ...note, owner_id: memberId } }, 201);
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

  const shared = new Set(sharesFor(ownerId, slug));
  const members = listUsers()
    .filter((u) => u.role !== "guest")
    .map((u) => ({
      member_id: u.id,
      username: u.username,
      display_name: u.display_name,
      avatar_color: u.avatar_color,
      avatar_url: u.avatar_url,
      tends: u.id === ownerId || shared.has(u.id),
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
  if (!getNote(ownerId, slug)) return c.json({ error: "Note not found" }, 404);

  const body = (await c.req.json().catch(() => ({}))) as { member_id?: string };
  const target = getUser(body.member_id ?? "");
  if (!target || target.role === "guest") return c.json({ error: "Unknown member" }, 400);
  addShare(ownerId, slug, target.id);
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
