import { extname } from "path";

const MIME: Record<string, string> = {
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".heic": "image/heic",
};

/**
 * A library file as a response. The name is a member's, so it goes in the
 * header encoded; and only what cannot run in a page is given its own type —
 * an SVG or an HTML file another member dropped in is bytes to download.
 */
export function fileResponse(f: { name: string; kind: string; path: string }, download = false): Response {
  const mime = MIME[extname(f.name).toLowerCase()] ?? (f.kind === "text" ? "text/plain; charset=utf-8" : "application/octet-stream");
  const plain = f.name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(f.name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return new Response(Bun.file(f.path), {
    headers: {
      "Content-Type": mime,
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${plain}"; filename*=UTF-8''${encoded}`,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-cache",
    },
  });
}
