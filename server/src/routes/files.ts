import { Hono, type Context } from "hono";
import {
  libraryView, createFolder, updateFolder, deleteFolder, saveFile, updateFile, deleteFile, openFile,
  replaceContent, listVersions, restoreVersion, listTrash, restoreItem, emptyTrash, shareItem, unshareItem,
  QuotaExceeded, DiskRefused, LibraryUnavailable, type Replaced,
} from "../services/files";
import { listBatches, undoBatch } from "../services/fileBatches";
import { attachmentFolder, attachmentsView, isAttachment, noteAttachment } from "../services/attachments";
import { ownersSeenBy, upToDate } from "../services/libraryWatch";
import { drawWaiting, invoicesOf, setAccounting } from "../services/documents/invoices";
import { forgetClosed, readingState, readWaiting, setReading } from "../services/documents/reading";
import { fileResponse } from "../services/fileResponse";
import { getUser, guestCanReach } from "../services/users";

// A member's library and what is shared of it (docs/files.md).
const files = new Hono();

// Every route needs a signed-in member; what they may do with an item is
// decided in services/files.ts.
files.use("*", async (c, next) => {
  if (!c.get("userId")) return c.json({ error: "Unauthorized" }, 401);
  return next();
});

files.onError((e, c) => {
  if (e instanceof QuotaExceeded) return c.json({ error: "Your files are full", code: "quota_exceeded", used_bytes: e.used, quota_bytes: e.quota }, 413);
  if (e instanceof LibraryUnavailable) return c.json({ error: "The library's folder is not available", code: "library_unavailable" }, 503);
  if (e instanceof DiskRefused) return c.json({ error: "The disk refused the change", code: "disk_refused", reason: e.reason }, 409);
  throw e;
});

const missing = (c: Context) => c.json({ error: "Not found" }, 404);
const versionOf = (raw: string | undefined): number | undefined => (raw !== undefined && /^\d{1,9}$/.test(raw) ? Number(raw) : undefined);

// GET /api/files — the whole library: { folders, files, summary, shares, shared }.
// It carries an ETag: a client that mirrors the library asks again with
// If-None-Match and gets a 304 while nothing it sees has changed.
files.get("/", async (c) => {
  await upToDate(ownersSeenBy(c.get("userId")));
  const body = JSON.stringify({ ...libraryView(c.get("userId")), attachments: attachmentsView(c.get("userId")) });
  const etag = `"${Bun.hash(body).toString(36)}"`;
  const headers = { ETag: etag, "Cache-Control": "private, no-cache" };
  if (c.req.header("If-None-Match") === etag) return c.body(null, 304, headers);
  return c.body(body, 200, { ...headers, "Content-Type": "application/json" });
});

// ── the trash (before the /:id routes) ───────────────────────────
files.get("/trash", (c) => c.json({ trash: listTrash(c.get("userId")) }));
files.delete("/trash", (c) => c.json({ removed: emptyTrash(c.get("userId")) }));
files.delete("/trash/:id", (c) => (emptyTrash(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : missing(c)));
files.post("/trash/:id/restore", (c) => (restoreItem(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : missing(c)));

// ── what Maurice arranged, and undoing it ─────────────────────────
files.get("/arrangements", (c) => c.json({ arrangements: listBatches(c.get("userId")) }));
files.post("/arrangements/:id/undo", (c) => {
  const r = undoBatch(c.get("userId"), c.req.param("id"));
  return r ? c.json(r) : missing(c);
});

// ── folders ──────────────────────────────────────────────────────
files.post("/folder", async (c) => {
  const { parent_id, name } = await c.req.json().catch(() => ({}));
  if (!name) return c.json({ error: "name required" }, 400);
  const made = createFolder(c.get("userId"), parent_id ?? null, String(name));
  return made ? c.json(made) : missing(c);
});
files.patch("/folder/:id", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const patch: { name?: string; parent_id?: string | null } = {};
  if ("name" in body) patch.name = String(body.name);
  if ("parent_id" in body) patch.parent_id = body.parent_id ?? null;
  const f = updateFolder(c.get("userId"), c.req.param("id"), patch);
  return f ? c.json(f) : missing(c);
});
// PUT { private }: Maurice knows the names in it and reads nothing of it. Its owner's to say.
files.put("/folder/:id/private", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { private?: unknown };
  if (typeof body.private !== "boolean") return c.json({ error: "private: true or false" }, 400);
  const f = setPrivate(c.get("userId"), c.req.param("id"), body.private);
  if (!f) return missing(c);
  if (body.private) forgetClosed(c.get("userId")); else void readWaiting();
  return c.json(f);
});
// Accounts are kept in this folder: the figures of the invoices below it are
// drawn and checked (services/documents/invoices.ts). Its owner's to turn on.
files.put("/folder/:id/accounting", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { on?: unknown };
  if (typeof body.on !== "boolean") return c.json({ error: "on: true or false" }, 400);
  const did = setAccounting(c.get("userId"), c.req.param("id"), body.on);
  if (did === "missing") return missing(c);
  if (did === "reading_off") return c.json({ error: "Maurice does not read this library", code: "reading_off" }, 409);
  if (body.on) void drawWaiting();
  return c.json({ on: body.on });
});
files.get("/folder/:id/invoices", (c) => {
  const v = invoicesOf(c.get("userId"), c.req.param("id"));
  return v ? c.json(v) : missing(c);
});
files.delete("/folder/:id", (c) => (deleteFolder(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : missing(c)));

// ── upload (multipart) — filed at birth into folder_id (null = root) ──
files.post("/upload", async (c) => {
  const form = await c.req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return c.json({ error: "file required" }, 400);
  // For a conversation, not filed in the library: it goes apart, and to the
  // conversation's folder once it is put in one.
  const attached = isAttachment(form, c.req.header("User-Agent"));
  const folderId = attached ? attachmentFolder(c.get("userId")) : (form.get("folder_id") as string | null) || null;
  const name = (form.get("name") as string | null) || file.name || "file";
  const saved = saveFile(c.get("userId"), folderId, name, Buffer.from(await file.arrayBuffer()));
  if (saved && attached) noteAttachment(c.get("userId"), saved.id);
  return saved ? c.json(saved) : missing(c);
});

// ── sharing: a folder or a file, by its owner ────────────────────
// With a guest too, when the two may reach each other (services/users.ts).
files.post("/:id/share", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { member_id?: string };
  const target = getUser(String(body.member_id ?? ""));
  if (!target || !guestCanReach(c.get("userId"), target.id)) return c.json({ error: "Unknown member" }, 400);
  return shareItem(c.get("userId"), c.req.param("id"), target.id) ? c.json({ ok: true }) : missing(c);
});
// The owner takes someone out, or a member takes themselves out.
files.post("/:id/unshare", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { member_id?: string };
  return unshareItem(c.get("userId"), c.req.param("id"), String(body.member_id ?? "")) ? c.json({ ok: true }) : missing(c);
});

// ── content and its versions ─────────────────────────────────────
const replaced = (c: Context, r: Replaced) =>
  r.ok ? c.json(r.file)
  : r.error === "changed" ? c.json({ error: "The file changed meanwhile", code: "changed", file: r.file }, 409)
  : missing(c);

// The body is the file itself. `?base=<version>`: refused with the present
// state when the file has moved on since that version.
files.put("/:id/content", async (c) => {
  const raw = c.req.query("base");
  const base = versionOf(raw);
  if (raw !== undefined && base === undefined) return c.json({ error: "Bad base" }, 400);
  return replaced(c, replaceContent(c.get("userId"), c.req.param("id"), Buffer.from(await c.req.arrayBuffer()), base));
});
files.get("/:id/versions", (c) => {
  const versions = listVersions(c.get("userId"), c.req.param("id"));
  return versions ? c.json({ versions }) : missing(c);
});
files.post("/:id/versions/:version/restore", (c) => {
  const version = versionOf(c.req.param("version"));
  return version === undefined ? missing(c) : replaced(c, restoreVersion(c.get("userId"), c.req.param("id"), version));
});

// ── files: rename / move / delete / raw ──────────────────────────
files.patch("/:id", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const patch: { name?: string; folder_id?: string | null } = {};
  if ("name" in body) patch.name = String(body.name);
  if ("folder_id" in body) patch.folder_id = body.folder_id ?? null;
  const f = updateFile(c.get("userId"), c.req.param("id"), patch);
  return f ? c.json(f) : missing(c);
});
files.delete("/:id", (c) => (deleteFile(c.get("userId"), c.req.param("id")) ? c.json({ ok: true }) : missing(c)));

// Raw bytes, for whoever may see the file. `?version=` for a former content,
// `?download=1` to be offered it as a file.
files.get("/:id/raw", (c) => {
  const f = openFile(c.get("userId"), c.req.param("id"), versionOf(c.req.query("version")));
  return f ? fileResponse(f, c.req.query("download") === "1") : missing(c);
});

export default files;
