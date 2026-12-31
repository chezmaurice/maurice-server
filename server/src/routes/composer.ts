import { Hono } from "hono";
import db from "../db";
import { scanFiches } from "../services/composer/fiches";
import { noteTypes, scanNotes, resolveSubtree } from "../services/composer/notes";
import { searchBooks, bookCoverage, libraryRootFor, listChapters } from "../services/composer/calibre";
import { weighItems, validateItems } from "../services/composer/weights";
import { bindAttachments } from "../services/attachments";
import { getSpec, saveSpec, refreshSpec, resolveToText, canCompose } from "../services/composer/specs";
import { openFile } from "../services/files";
import { fileResponse } from "../services/fileResponse";
import { listTable, putOnTable, takeOffTable, addToCarnet, carnetState, tableFiles } from "../services/composer/roomTable";
import { offerContextEntries } from "../services/entrySuggestions";
import { searchFiles, resolveFolderItem } from "../services/composer/files";
import { searchConversations, SNIPPET_OPEN, SNIPPET_CLOSE } from "../services/conversationSearch";
import { conversationContext, ensureSummary, SUMMARY_THRESHOLD } from "../services/composer/conversationSummary";

// Context composer API (account-scoped via the /api/v1/* userId gate).
// B1: unified omnibox search across notes, books, and conversations.

const composer = new Hono();

function matchScore(ql: string, ...fields: (string | null | undefined)[]): number {
  if (!ql) return 50; // empty query → everything, recency/title order
  let best = 0;
  for (const f of fields) {
    const s = (f ?? "").toLowerCase();
    if (!s) continue;
    if (s === ql) best = Math.max(best, 100);
    else if (s.startsWith(ql)) best = Math.max(best, 80);
    else if (s.includes(ql)) best = Math.max(best, 60);
  }
  return best;
}

/** SQLite's `datetime('now')` is UTC without a zone marker; the clients want
 *  a real ISO-8601 instant. Anything already carrying a zone passes through. */
function isoUtc(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const hasZone = /[Zz]|[+-]\d{2}:?\d{2}$/.test(raw);
  const d = new Date(raw.replace(" ", "T") + (hasZone ? "" : "Z"));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

interface SearchResult {
  type: "note" | "book" | "conversation" | "file" | "folder" | "fiche" | "notetype";
  id: string | number;
  title: string;
  sub: string;
  badges: Record<string, unknown>;
  score: number;
  /** When the thing was last touched, ISO-8601 — what a "recent first" sort in
   *  the picker orders on. Null when the source has no date to give. */
  updated_at: string | null;
}

// GET /api/v1/composer/search?q=…  → ranked results across the three types.
composer.get("/search", (c) => {
  const memberId = c.get("userId") as string;
  if (!memberId) return c.json({ error: "Authentication required" }, 401);
  const q = (c.req.query("q") || "").trim();
  const ql = q.toLowerCase();
  const limit = Math.min(Number(c.req.query("limit")) || 40, 100);
  const out: SearchResult[] = [];

  // ── Every text of a type, for a client that knows of them (?types=1) ──
  if (c.req.query("types") === "1") for (const t of noteTypes(memberId)) {
    const score = matchScore(ql, t.type);
    if (score) out.push({ type: "notetype", id: t.type, title: t.type, sub: "", badges: { count: t.count }, score: score + 5, updated_at: null });
  }

  // ── Notes (orphans/unparented are first-class — every note is searchable) ──
  for (const n of scanNotes(memberId).values()) {
    const score = matchScore(ql, n.title, n.slug);
    if (!score) continue;
    out.push({
      type: "note",
      id: n.slug,
      title: n.title,
      sub: n.isMoc ? "MOC · fans out" : "note · leaf",
      badges: { moc: n.isMoc, archived: n.isArchived, encrypted: n.isEncrypted },
      score,
      updated_at: n.updatedAt,
    });
  }

  // ── Fiches (the garden's working face: a subject plus what was written
  //    on it). Their fragments ride along with the item, so they are not
  //    searchable on their own — you reach a fragment through its fiche. ──
  for (const f of scanFiches(memberId).values()) {
    const score = matchScore(ql, f.title, f.slug);
    if (!score) continue;
    out.push({
      type: "fiche",
      id: f.id,
      title: f.title,
      sub: f.fragments
        ? `${f.collection} · ${f.fragments} fragment${f.fragments === 1 ? "" : "s"}`
        : `${f.collection} · fiche`,
      badges: { collection: f.collection, fragments: f.fragments },
      score,
      updated_at: f.updatedAt || null,
    });
  }

  // ── Books (the account's Calibre library) ──
  const root = libraryRootFor(memberId);
  for (const b of searchBooks(memberId, q, 30)) {
    const score = matchScore(ql, b.title, b.authors[0]);
    if (!score) continue;
    const cov = root ? bookCoverage(root, b.path) : { chaptersExtracted: 0, chaptersWithSummary: 0 };
    out.push({
      type: "book",
      id: b.id,
      title: b.title,
      sub: b.authors.join(", "),
      badges: {
        author: b.authors[0] ?? null,
        coverage: cov.chaptersExtracted
          ? `${cov.chaptersWithSummary}/${cov.chaptersExtracted}`
          : null,
      },
      score,
      updated_at: b.added,
    });
  }

  // ── Conversations (rooms the member participates in) ──
  // Matched on title here; on message content through the full-text index,
  // ranked under a title match so what you remember by name comes first.
  const convRows = db
    .query(
      `SELECT c.id, c.title, c.updated_at
       FROM conversations c
       JOIN conversation_participants p
         ON p.conversation_id = c.id AND p.member_id = ?
       GROUP BY c.id
       ORDER BY c.updated_at DESC
       LIMIT 300`,
    )
    .all(memberId) as Array<{ id: string; title: string | null; updated_at: string }>;
  const seenConvos = new Set<string>();
  for (const r of convRows) {
    const title = r.title || "Untitled conversation";
    const score = matchScore(ql, title);
    if (!score) continue;
    seenConvos.add(r.id);
    const date = (r.updated_at || "").slice(0, 10);
    out.push({
      type: "conversation",
      id: r.id,
      title,
      sub: `conversation · ${date}`,
      badges: { date },
      score,
      updated_at: isoUtc(r.updated_at),
    });
  }
  if (ql) {
    for (const h of searchConversations(memberId, q, { limit: 30 })) {
      if (seenConvos.has(h.conversation.id) || !h.message_id) continue;
      seenConvos.add(h.conversation.id);
      const snippet = h.snippet.split(SNIPPET_OPEN).join("").split(SNIPPET_CLOSE).join("");
      out.push({
        type: "conversation",
        id: h.conversation.id,
        title: h.conversation.title || "Untitled conversation",
        sub: `conversation · ${snippet}`,
        badges: { date: (h.conversation.updated_at || "").slice(0, 10), hits: h.hits },
        score: 55,
        updated_at: isoUtc(h.conversation.updated_at),
      });
    }
  }

  // ── Library files + folders (the member's per-user file library) ──
  for (const h of searchFiles(memberId, ql)) {
    const score = matchScore(ql, h.title);
    if (!score) continue;
    out.push({
      type: h.type,
      id: h.id,
      title: h.title,
      sub: h.sub,
      badges: { kind: h.kind ?? null },
      score,
      updated_at: isoUtc(h.updatedAt),
    });
  }

  out.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
  return c.json({ q, results: out.slice(0, limit) });
});

// GET /api/v1/composer/folders/:id/resolve?recurse=&exclude=
// Descendant tree (subfolders + files) with per-file include/exclude, text token
// weight, and binary attachments flagged n/a. Mirrors notes/:id/resolve; drives
// the folder tray card's "include contents" preview.
composer.get("/folders/:id/resolve", (c) => {
  const memberId = c.get("userId") as string;
  if (!memberId) return c.json({ error: "Authentication required" }, 401);
  const recurseParam = c.req.query("recurse");
  const res = resolveFolderItem(memberId, {
    id: c.req.param("id"),
    recurse: recurseParam == null ? undefined : recurseParam === "true",
    exclude: (c.req.query("exclude") || "").split(",").map((s) => s.trim()).filter(Boolean),
  });
  if (!res) return c.json({ error: "Folder not found" }, 404);
  return c.json(res);
});

// GET /api/v1/composer/notes/:id/resolve
//   ?recurse=true|false        (default: the note's own moc flag)
//   &include_archived=true     (default false — archived withheld + counted)
//   &exclude=slugA,slugB       (drop these nodes and their subtrees)
// Returns the flat resolved set + counts AND the nested tree preview (same data,
// two zoom levels) so the UI can show "+9 notes" collapsed or the outline open.
composer.get("/notes/:id/resolve", (c) => {
  const memberId = c.get("userId") as string;
  if (!memberId) return c.json({ error: "Authentication required" }, 401);
  const recurseParam = c.req.query("recurse");
  const res = resolveSubtree(memberId, c.req.param("id"), {
    recurse: recurseParam == null ? undefined : recurseParam === "true",
    includeArchived: c.req.query("include_archived") === "true",
    excluded: (c.req.query("exclude") || "").split(",").map((s) => s.trim()).filter(Boolean),
  });
  if (!res) return c.json({ error: "Note not found" }, 404);
  return c.json(res);
});

// GET /api/v1/composer/books/:id/chapters
// Classified chapter list (front_matter | body | back_matter; front/back hidden),
// per-chapter summary availability + summary/full token weights, and book-level
// coverage over the visible (body) chapters. Drives the section list, the Up-to
// slider (over visible), and Select mode.
composer.get("/books/:id/chapters", (c) => {
  const memberId = c.get("userId") as string;
  if (!memberId) return c.json({ error: "Authentication required" }, 401);
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.json({ error: "Invalid book id" }, 400);
  const res = listChapters(memberId, id);
  if (!res) return c.json({ error: "No library connected, or book not found" }, 404);
  return c.json(res);
});

// POST /api/v1/composer/weigh  { items: [...] }
// Per-item weight + count and the running context total against the 200k window
// (with tier + over-budget flag). Powers the chip readouts and the total — the
// "two numbers always agree" guarantee. Rejects mismatched options (e.g. a
// conversation that carries recurse/representation).
composer.post("/weigh", async (c) => {
  const memberId = c.get("userId") as string;
  if (!memberId) return c.json({ error: "Authentication required" }, 401);
  const body = await c.req.json().catch(() => ({}));
  const items = Array.isArray(body.items) ? body.items : [];
  const errs = validateItems(items);
  if (errs.length) return c.json({ error: "invalid items", details: errs }, 400);
  return c.json(weighItems(memberId, items));
});

// GET /api/v1/composer/conversations/:id/summary?wait=1
// State of a conversation's summary as the composer would load it. With
// `wait`, blocks until a generation in flight has landed (or failed), so a
// client that saw "pending" from /weigh can come back for the real weight.
composer.get("/conversations/:id/summary", async (c) => {
  const memberId = c.get("userId") as string;
  const id = c.req.param("id");
  if (!canCompose(memberId, id)) return c.json({ error: "Forbidden" }, 403);
  if (c.req.query("wait")) await ensureSummary(id);
  const { text: _text, ...ctx } = conversationContext(id);
  return c.json({ ...ctx, threshold: SUMMARY_THRESHOLD });
});

// ── Context spec: persistence (snapshot) + resolution (text payload) ──

// GET the stored spec (frozen snapshots) for a conversation.
composer.get("/context/:cid", (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  return c.json(getSpec(memberId, cid));
});

/** What came as an attachment goes to this conversation's folder, before its
 *  place is written down with the item. Never in the way of the save. */
function fileAttachments(memberId: string, cid: string, items: any[]): void {
  try {
    bindAttachments(memberId, cid, items);
  } catch (err) {
    console.warn(`[attachments] not filed (${(err as Error).message})`);
  }
}

// PUT the spec — validates, freezes each item's resolved set at save time,
// persists, returns the budget. Snapshot semantics: this is when scope is fixed.
composer.put("/context/:cid", async (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  const body = await c.req.json().catch(() => ({}));
  const items = Array.isArray(body.items) ? body.items : [];
  fileAttachments(memberId, cid, items);
  const res = saveSpec(memberId, cid, items);
  if ("errors" in res) return c.json({ error: "invalid items", details: res.errors }, 400);
  // A fiche loaded here is offered behind the Carnet mark: whether the
  // conversation is about it is the member's to say (entrySuggestions.ts).
  try {
    offerContextEntries(memberId, cid);
  } catch (err) {
    console.warn(`[suggest] context offer failed (${(err as Error).message})`);
  }
  return c.json(res);
});

// Explicit refresh — re-resolve every item against the current garden/library.
composer.post("/context/:cid/refresh", (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  return c.json(refreshSpec(memberId, cid));
});

// Resolve the spec to the actual text payload Maurice loads (from the frozen
// snapshots). Reports per-item weight + total against the budget; never truncates.
composer.get("/context/:cid/resolve", (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  return c.json(resolveToText(memberId, cid));
});

// ── A room's table (services/composer/roomTable.ts) ──
// GET    /context/:cid/table           { table: [{ key, item, title, added_by: { id, display_name, avatar_color }, added_at }] }
// POST   /context/:cid/table           { item } → 201 { entry, table }: put on the table, read in the caller's
//                                       notes; moved out of the caller's own context if it was there.
//                                       400 not_for_the_table / invalid items; 403
//                                       not_everyone_here: a conversation someone in it is not in the room.
// DELETE /context/:cid/table/:key      → { table }: for whoever put it there or opened the room;
//                                       403 not_yours, 404 when it is not there.
// GET    /context/:cid/table/:key/carnet → { in_carnet: { ref, web_path } | null, can_add }: whether the
//                                       caller has this entry in their Carnet, and where (ref is Carnet's id).
// POST   /context/:cid/table/:key/carnet → 201 { in_carnet }: added — the entry shared with the caller, an
//                                       article moreover copied; 409 already, 422 not_an_entry.
// Table entries carry `entry: { collection, locale, slug, image } | null` for the thread's card.
// `key` is `<type>:<id>`, URL-encoded.

composer.get("/context/:cid/table", (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  return c.json({ table: listTable(cid) });
});

composer.post("/context/:cid/table", async (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  const body = await c.req.json().catch(() => ({}));
  fileAttachments(memberId, cid, [body?.item]);
  const res = putOnTable(cid, memberId, body?.item);
  if (!res.ok) return c.json({ error: res.error, details: res.details }, res.status);
  return c.json({ entry: res.entry, table: listTable(cid) }, 201);
});

composer.delete("/context/:cid/table/:key", (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  const done = takeOffTable(cid, memberId, decodeURIComponent(c.req.param("key")));
  if (done === "not_found") return c.json({ error: "Not found" }, 404);
  if (done === "forbidden") return c.json({ error: "not_yours" }, 403);
  return c.json({ table: listTable(cid) });
});

// GET /context/:cid/table/:key/files → { files: [{ id, name, kind, size_bytes, path }] }: what a file or a
//                                       folder on the table holds, for anyone in the room.
// GET /context/:cid/table/:key/files/:id/raw → the file itself (`?download=1` to be offered it as one).
composer.get("/context/:cid/table/:key/files", (c) => {
  const cid = c.req.param("cid");
  if (!canCompose(c.get("userId") as string, cid)) return c.json({ error: "Forbidden" }, 403);
  const t = tableFiles(cid, decodeURIComponent(c.req.param("key")));
  return t ? c.json({ files: t.files }) : c.json({ error: "Not found" }, 404);
});

composer.get("/context/:cid/table/:key/files/:id/raw", (c) => {
  const cid = c.req.param("cid");
  if (!canCompose(c.get("userId") as string, cid)) return c.json({ error: "Forbidden" }, 403);
  const t = tableFiles(cid, decodeURIComponent(c.req.param("key")));
  const id = c.req.param("id");
  const f = t?.files.some((x) => x.id === id) ? openFile(t.owner, id) : null;
  return f ? fileResponse(f, c.req.query("download") === "1") : c.json({ error: "Not found" }, 404);
});

composer.get("/context/:cid/table/:key/carnet", (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  const state = carnetState(cid, memberId, decodeURIComponent(c.req.param("key")));
  if (state === "not_found") return c.json({ error: "Not found" }, 404);
  return c.json(state);
});

composer.post("/context/:cid/table/:key/carnet", (c) => {
  const memberId = c.get("userId") as string;
  const cid = c.req.param("cid");
  if (!canCompose(memberId, cid)) return c.json({ error: "Forbidden" }, 403);
  const done = addToCarnet(cid, memberId, decodeURIComponent(c.req.param("key")));
  if (!done.ok) return c.json({ error: done.error }, done.status);
  return c.json({ in_carnet: done.carnet }, 201);
});

export default composer;
