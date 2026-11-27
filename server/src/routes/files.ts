import { Hono } from "hono";
import { extname } from "path";
import {
  listLibrary, createFolder, updateFolder, deleteFolder,
  saveFile, updateFile, deleteFile, readFile, QuotaExceeded,
} from "../services/files";

const files = new Hono();

// Every route needs an authenticated owner.
files.use("*", async (c, next) => {
  if (!c.get("userId")) return c.json({ error: "Unauthorized" }, 401);
  return next();
});

// GET /api/files — the whole library (flat folders + files + summary).
files.get("/", (c) => c.json(listLibrary(c.get("userId"))));

// ── folders ──────────────────────────────────────────────────────
files.post("/folder", async (c) => {
  const { parent_id, name } = await c.req.json().catch(() => ({}));
  if (!name) return c.json({ error: "name required" }, 400);
  const made = createFolder(c.get("userId"), parent_id ?? null, String(name));
  return made ? c.json(made) : c.json({ error: "Not found" }, 404);
});
files.patch("/folder/:id", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const patch: { name?: string; parent_id?: string | null } = {};
  if ("name" in body) patch.name = String(body.name);
  if ("parent_id" in body) patch.parent_id = body.parent_id ?? null;
  const f = updateFolder(c.get("userId"), c.req.param("id"), patch);
  return f ? c.json(f) : c.json({ error: "Not found" }, 404);
});
files.delete("/folder/:id", (c) => {
  deleteFolder(c.get("userId"), c.req.param("id"));
  return c.json({ ok: true });
});

// ── upload (multipart) — filed at birth into folder_id (null = root) ──
files.post("/upload", async (c) => {
  const form = await c.req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) return c.json({ error: "file required" }, 400);
  const folderId = (form.get("folder_id") as string | null) || null;
  const name = (form.get("name") as string | null) || file.name || "file";
  const buffer = Buffer.from(await file.arrayBuffer());
  try {
    const saved = saveFile(c.get("userId"), folderId, name, buffer);
    return saved ? c.json(saved) : c.json({ error: "Not found" }, 404);
  } catch (e) {
    if (e instanceof QuotaExceeded) return c.json({ error: "Your files are full", code: "quota_exceeded", used_bytes: e.used, quota_bytes: e.quota }, 413);
    throw e;
  }
});

// ── files: rename / move / delete / raw ──────────────────────────
files.patch("/:id", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const patch: { name?: string; folder_id?: string | null } = {};
  if ("name" in body) patch.name = String(body.name);
  if ("folder_id" in body) patch.folder_id = body.folder_id ?? null;
  const f = updateFile(c.get("userId"), c.req.param("id"), patch);
  return f ? c.json(f) : c.json({ error: "Not found" }, 404);
});
files.delete("/:id", (c) => {
  deleteFile(c.get("userId"), c.req.param("id"));
  return c.json({ ok: true });
});

// Raw bytes (owner only) — for previewing / attaching.
files.get("/:id/raw", (c) => {
  const f = readFile(c.get("userId"), c.req.param("id"));
  if (!f) return c.json({ error: "Not found" }, 404);
  const ext = extname(f.name).toLowerCase();
  const mime = ext === ".pdf" ? "application/pdf"
    : ext === ".png" ? "image/png"
    : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg"
    : f.kind === "text" ? "text/plain; charset=utf-8"
    : "application/octet-stream";
  return new Response(f.buffer, {
    headers: { "Content-Type": mime, "Content-Disposition": `inline; filename="${f.name}"` },
  });
});

export default files;
