// A conversation's documents, for the people in it
// (services/conversationDocuments.ts). Mounted beside the conversations
// router, under /api/conversations. Every route answers 404 to someone who is
// not in the conversation, as if it did not exist.
//
// GET    /:id/documents                      { documents: [Document] }
// POST   /:id/documents                      { title, content? } → 201 { document }: one written by hand
//                                             (or pasted in); 409 too_many, 413 too_long
// GET    /:id/documents/:doc                 { document }
// PUT    /:id/documents/:doc                 { title?, content?, base_version } → { document }: a change by hand.
//                                             409 { error: "stale", document } when it moved since base_version;
//                                             423 { error: "being_edited", document } while someone else holds it
// DELETE /:id/documents/:doc                 → { ok }: for whoever made it or opened the conversation
// POST   /:id/documents/:doc/editing         → { document }: take it for editing by hand, or keep holding it
//                                             (every minute or so while the editor is open); 423 being_edited
// DELETE /:id/documents/:doc/editing         → { ok }: hand it back without saving
// GET    /:id/documents/:doc/versions        { versions: [{ version, title, chars, author, via, created_at }] }
// GET    /:id/documents/:doc/versions/:n     { version, title, content }
// POST   /:id/documents/:doc/versions/:n/restore { base_version } → { document }
// GET    /:id/documents/:doc/export?format=docx|pdf|md → the file
// POST   /:id/documents/:doc/keep            → 201 { note: { id, locale, title } }: a copy in the caller's own notes
//
// Document: { id, conversation_id, title, content, version, chars, created_by, created_at, updated_by,
//             updated_via: "maurice" | "member", updated_at, editing: { by, until } | null }
//
// A member who has not agreed to the provider their turns here run on writes
// nothing by hand: 403 { error: "ai_consent", provider: { id, name } }. What is
// in a document is read by the model on every turn, whoever asks.

import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { getConversation } from "../services/conversations";
import { providerInfo } from "../services/aiConsent";
import { providerBarringHandWriting } from "../services/claude";
import { memberLocale } from "../services/domainBriefs";
import {
  createDocument, deleteDocument, getDocument, getVersion, listDocuments, listVersions,
  releaseEditing, restoreVersion, saveDocument, takeEditing,
  type ConversationDocument, type Outcome,
} from "../services/conversationDocuments";
import { EXPORT_TYPES, exportDocument, fileName, type ExportFormat } from "../services/documentExport";

const documents = new Hono();

documents.use("/*", requireAuth);

const STATUS: Record<string, 400 | 403 | 404 | 409 | 413 | 423> = {
  not_found: 404, forbidden: 403, read_only: 403, too_many: 409, too_long: 413, empty: 400, stale: 409, being_edited: 423,
};

function refused(c: any, o: { error: string; document?: ConversationDocument }) {
  return c.json({ error: o.error, ...(o.document ? { document: o.document } : {}) }, STATUS[o.error] ?? 400);
}

/** The conversation, when the caller is in it. */
function mine(c: any): { id: string } | null {
  return getConversation(c.req.param("id"), c.get("userId"));
}

/** The provider that keeps this member from writing by hand, as a response. */
function barred(c: any, conversationId: string) {
  const provider = providerBarringHandWriting(c.get("userId"), conversationId);
  if (!provider) return null;
  const info = providerInfo(provider);
  return c.json({ error: "ai_consent", provider: { id: info.id, name: info.name } }, 403);
}

const baseOf = (body: any): number | null =>
  typeof body?.base_version === "number" && Number.isInteger(body.base_version) ? body.base_version : null;

documents.get("/:id/documents", (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  return c.json({ documents: listDocuments(convo.id) });
});

documents.post("/:id/documents", async (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  const no = barred(c, convo.id);
  if (no) return no;
  const body = await c.req.json().catch(() => ({}));
  if (typeof body?.title !== "string" || !body.title.trim()) return c.json({ error: "title_required" }, 400);
  const made = createDocument(convo.id, c.get("userId"), { title: body.title, content: body?.content }, "member");
  if (!made.ok) return refused(c, made);
  return c.json({ document: made.value }, 201);
});

documents.get("/:id/documents/:doc", (c) => {
  const convo = mine(c);
  const doc = convo && getDocument(convo.id, c.req.param("doc"));
  if (!doc) return c.json({ error: "Not found" }, 404);
  return c.json({ document: doc });
});

documents.put("/:id/documents/:doc", async (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  const no = barred(c, convo.id);
  if (no) return no;
  const body = await c.req.json().catch(() => ({}));
  const base = baseOf(body);
  // A person's editor may have been open for a while: it says what it started from.
  if (base == null) return c.json({ error: "base_version_required" }, 400);
  const saved = saveDocument(convo.id, c.req.param("doc"), c.get("userId"), {
    title: typeof body?.title === "string" ? body.title : undefined,
    content: typeof body?.content === "string" ? body.content : undefined,
    base,
  }, "member");
  if (saved.ok) return c.json({ document: saved.value });
  // Saved as it already was: not a failure, the document is handed back.
  if (saved.error === "nothing_changed") return c.json({ document: saved.document });
  return refused(c, saved);
});

documents.delete("/:id/documents/:doc", (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  const gone = deleteDocument(convo.id, c.req.param("doc"), c.get("userId"));
  if (!gone.ok) return refused(c, gone);
  return c.json({ ok: true });
});

documents.post("/:id/documents/:doc/editing", (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  const no = barred(c, convo.id);
  if (no) return no;
  const taken = takeEditing(convo.id, c.req.param("doc"), c.get("userId"));
  if (!taken.ok) return refused(c, taken);
  return c.json({ document: taken.value });
});

documents.delete("/:id/documents/:doc/editing", (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  releaseEditing(convo.id, c.req.param("doc"), c.get("userId"));
  return c.json({ ok: true });
});

documents.get("/:id/documents/:doc/versions", (c) => {
  const convo = mine(c);
  const versions = convo && listVersions(convo.id, c.req.param("doc"));
  if (!versions) return c.json({ error: "Not found" }, 404);
  return c.json({ versions });
});

documents.get("/:id/documents/:doc/versions/:n", (c) => {
  const convo = mine(c);
  const v = convo && getVersion(convo.id, c.req.param("doc"), Number(c.req.param("n")));
  if (!v) return c.json({ error: "Not found" }, 404);
  return c.json(v);
});

documents.post("/:id/documents/:doc/versions/:n/restore", async (c) => {
  const convo = mine(c);
  if (!convo) return c.json({ error: "Not found" }, 404);
  const no = barred(c, convo.id);
  if (no) return no;
  const body = await c.req.json().catch(() => ({}));
  const back: Outcome<ConversationDocument> = restoreVersion(convo.id, c.req.param("doc"), c.get("userId"), Number(c.req.param("n")), baseOf(body));
  if (back.ok) return c.json({ document: back.value });
  if (back.error === "nothing_changed") return c.json({ document: back.document });
  return refused(c, back);
});

documents.get("/:id/documents/:doc/export", async (c) => {
  const convo = mine(c);
  const doc = convo && getDocument(convo.id, c.req.param("doc"));
  if (!doc) return c.json({ error: "Not found" }, 404);
  const format = (c.req.query("format") || "docx") as ExportFormat;
  if (!(format in EXPORT_TYPES)) return c.json({ error: "unknown_format", formats: Object.keys(EXPORT_TYPES) }, 400);
  let bytes: Uint8Array;
  try {
    bytes = await exportDocument(format, doc.title, doc.content);
  } catch (err) {
    console.error(`[documents] export to ${format} failed (document ${doc.id}):`, (err as Error)?.message);
    return c.json({ error: "export_failed" }, 500);
  }
  const name = fileName(doc.title, format);
  return new Response(bytes, {
    headers: {
      "Content-Type": EXPORT_TYPES[format],
      "Content-Length": String(bytes.byteLength),
      // The name in both forms: plain ASCII for old clients, the real one beside it.
      "Content-Disposition": `attachment; filename="${name.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      "Cache-Control": "no-store",
    },
  });
});

// ── A copy in one's own notes ───────────────────────────────────
//
// Through the garden tool, as the member: it is what writes a note, commits it
// and has it indexed. The note is the document as it reads now; it does not
// follow the document afterwards.

type Keeper = (memberId: string, note: { id: string; title: string; locale: string; body: string }) => Promise<{ ok: boolean; exists?: boolean; error?: string }>;

async function viaGardenTool(memberId: string, note: { id: string; title: string; locale: string; body: string }) {
  const { McpSession } = await import("../services/mcpClient");
  const session = await McpSession.open(memberId);
  const { text, isError } = await session.callTool("garden__create_note", note);
  if (!isError && !text.startsWith("Error")) return { ok: true };
  return { ok: false, exists: /already exists/i.test(text), error: text };
}

let keeper: Keeper = viaGardenTool;
/** Tests replace the garden tool. */
export function setDocumentKeeper(fn: Keeper | null): void {
  keeper = fn ?? viaGardenTool;
}

const slug = (title: string) =>
  title.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "document";

documents.post("/:id/documents/:doc/keep", async (c) => {
  const convo = mine(c);
  const doc = convo && getDocument(convo.id, c.req.param("doc"));
  if (!doc) return c.json({ error: "Not found" }, 404);
  const memberId = c.get("userId") as string;
  const locale = memberLocale(memberId) === "fr" ? "fr" : "en";
  const base = slug(doc.title);
  try {
    // A note of that name may be there already — an earlier copy: the next free name.
    for (let n = 1; n <= 20; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      const kept = await keeper(memberId, { id, title: doc.title || "Document", locale, body: doc.content });
      if (kept.ok) return c.json({ note: { id, locale, title: doc.title || "Document" } }, 201);
      if (!kept.exists) {
        console.error(`[documents] keeping ${doc.id} in notes failed:`, kept.error);
        return c.json({ error: "keep_failed" }, 502);
      }
    }
    return c.json({ error: "keep_failed" }, 502);
  } catch (err) {
    console.error(`[documents] keeping ${doc.id} in notes failed:`, (err as Error)?.message);
    return c.json({ error: "keep_failed" }, 502);
  }
});

export default documents;
