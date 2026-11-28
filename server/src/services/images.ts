import { extname, join, resolve, sep } from "path";
import { mkdirSync, writeFileSync, readFileSync } from "fs";
import sharp from "sharp";
import db, { dataDir } from "../db";
import { staysInside } from "../../lib/pathInside";

const imagesDir = join(dataDir, "images");
mkdirSync(imagesDir, { recursive: true });

export { imagesDir };

// A filename pulled from a message's `![](/api/images/<name>)` markdown is member
// controlled: the capture group is `(.+?)`, so it can hold `/` and `..`. Every
// read out of imagesDir must go through this — return the absolute path only when
// it is a plain filename that resolves to a direct child of imagesDir, else null.
// (The HTTP route /api/images/:filename already does the equivalent inline; this
// is the same guard for the internal callers that reach the directory directly.)
export function resolveImagePath(filename: string): string | null {
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("\0")) {
    return null;
  }
  const abs = resolve(imagesDir, filename);
  const root = resolve(imagesDir);
  if (abs !== join(root, filename) || !abs.startsWith(root + sep) || !staysInside(root, abs)) return null;
  return abs;
}

/** What `/api/images/<name>` may answer with: a picture this server wrote — it
 *  only ever writes `.png` and `.jpg` here — and nothing else that might sit in
 *  the folder. The route asks for no session, so the folder's kind of content
 *  is the whole of its guard. Null for anything else. */
export function servableImage(filename: string): { path: string; mime: string } | null {
  const ext = extname(filename).toLowerCase();
  const mime = ext === ".png" ? "image/png" : ext === ".jpg" || ext === ".jpeg" ? "image/jpeg" : null;
  const path = mime ? resolveImagePath(filename) : null;
  return mime && path ? { path, mime } : null;
}

// ── Who may read a conversation's picture ────────────────────────
//
// A picture sent or generated in a conversation is named in a message of it
// (`![…](/api/images/<name>)`). It belongs to that conversation: whoever takes
// part in one that names it may read it, and nobody else — someone who left
// included. A picture no message names is nobody's.

/** `members`: the route asks who is calling and answers a participant only.
 *  Anything else — the default while the apps still load pictures without
 *  saying who they are — leaves an anonymous request served, and holds a
 *  request that does say who is calling to the same rule as `members`. */
export function picturesForMembersOnly(): boolean {
  return (process.env.MAURICE_CONVERSATION_PICTURES ?? "").trim().toLowerCase() === "members";
}

/** Pictures a turn has just made and told its conversation about, before the
 *  message that names them is stored: for that short while the announcement
 *  stands in for the message. Kept in the process — a turn does not outlive it. */
const announced = new Map<string, { conversationId: string; until: number }>();
const ANNOUNCED_FOR_MS = 10 * 60 * 1000;

/** A turn of this conversation made this picture and is about to name it. */
export function announcePicture(filename: string, conversationId: string): void {
  const now = Date.now();
  for (const [name, a] of announced) if (a.until <= now) announced.delete(name);
  if (resolveImagePath(filename)) announced.set(filename, { conversationId, until: now + ANNOUNCED_FOR_MS });
}

function announcedTo(filename: string, memberId: string): boolean {
  const a = announced.get(filename);
  if (!a || a.until <= Date.now()) return false;
  return !!db.query(`SELECT 1 FROM conversation_participants WHERE conversation_id = ? AND member_id = ?`).get(a.conversationId, memberId);
}

export function mayReadPicture(filename: string, memberId: string | null | undefined): boolean {
  if (!memberId || !resolveImagePath(filename)) return false;
  if (announcedTo(filename, memberId)) return true;
  const named = `%/api/images/${filename.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  return !!db
    .query(
      `SELECT 1 FROM messages m
         JOIN conversation_participants p ON p.conversation_id = m.conversation_id
        WHERE p.member_id = ? AND m.content LIKE ? ESCAPE '\\' LIMIT 1`,
    )
    .get(memberId, named);
}

// ── Upload sizing ───────────────────────────────────────────────
//
// Claude reads an image as a grid of 28x28-pixel patches and bills
// ceil(w/28) * ceil(h/28) visual tokens for it. Each model tier caps that:
// 1568 tokens at 1568px on the long edge (Sonnet 4.6, Haiku 4.5), 4784 at
// 2576px on the high-resolution tier (Opus 4.8 and later). Anything larger is
// downscaled by the API before it is read.
//
// So a 12-megapixel phone photo buys nothing on the standard tier — the API was
// going to shrink it to about this size regardless — while on the high-res tier
// it costs three times as much for detail that matters to dense documents and
// screenshots, not to the holiday photos this actually carries. Sizing to the
// standard tier's ceiling at upload is therefore free on two of the three models
// and cuts the third by ~3x. It also shrinks every later turn: an image sits in
// the conversation prefix and is re-sent whole on every request.
//
const PATCH = 28;
const MAX_LONG_EDGE = 1568;
const MAX_TOKENS = 1568;

/** Visual tokens an image of this size costs. */
function visualTokens(width: number, height: number): number {
  return Math.ceil(width / PATCH) * Math.ceil(height / PATCH);
}

/** Longest edge and token count both inside the tier ceiling, aspect preserved.
 *  Never enlarges: a small image is left exactly as it is.
 *
 *  A pixel budget alone isn't enough — each side is rounded *up* to a whole
 *  patch, so 1280x960 is 1.23 megapixels yet still bills 46x35 = 1610 tokens,
 *  over the cap. Step down until the rounded-up grid actually fits. */
function targetSize(width: number, height: number): { width: number; height: number } | null {
  let scale = Math.min(1, MAX_LONG_EDGE / Math.max(width, height));
  let w = Math.round(width * scale);
  let h = Math.round(height * scale);
  while (visualTokens(w, h) > MAX_TOKENS && scale > 0.05) {
    scale *= 0.98;
    w = Math.round(width * scale);
    h = Math.round(height * scale);
  }
  if (w >= width && h >= height) return null; // already inside the budget
  return { width: w, height: h };
}

export async function saveUploadedImage(dataUri: string): Promise<{ filename: string }> {
  // Parse data URI: data:image/jpeg;base64,/9j/4AAQ...
  const match = dataUri.match(/^data:image\/(\w+);base64,(.+)$/s);
  if (!match) {
    throw new Error("Invalid image data URI");
  }
  const ext = match[1] === "png" ? "png" : "jpg";
  const buffer = Buffer.from(match[2]!, "base64");
  const filename = `${crypto.randomUUID()}.${ext}`;
  const path = join(imagesDir, filename);

  try {
    const { width, height, orientation } = await sharp(buffer, { failOn: "none" }).metadata();
    // A phone holds a portrait photo as landscape pixels plus an EXIF tag saying
    // "turn this a quarter". Measure the image as it will be *displayed*, or a
    // portrait shot gets the landscape target and comes out the wrong shape.
    const turned = (orientation ?? 1) >= 5;
    const dw = turned ? height : width;
    const dh = turned ? width : height;
    const target = dw && dh ? targetSize(dw, dh) : null;
    if (!target) {
      writeFileSync(path, buffer); // small enough already — keep the bytes as sent
      return { filename };
    }
    // .rotate() before resizing bakes that quarter-turn into the pixels and drops
    // the now-meaningless tag. Without it sharp resizes the sideways buffer and
    // writes no orientation at all — the photo was upright before the upload and
    // lies on its side afterwards, both in the app and to the model.
    const image = sharp(buffer, { failOn: "none" }).rotate();
    // PNG stays PNG. A PNG upload is usually a screenshot or a document, where
    // JPEG's ringing around glyphs is exactly the artifact the vision guidance
    // warns about; re-encoding one to JPEG would trade legible text for a few
    // kilobytes. Photos are JPEG at quality 85 — one pass, since repeated lossy
    // passes compound.
    const resized = await (ext === "png"
      ? image.resize(target).png({ compressionLevel: 9 })
      : image.resize(target).jpeg({ quality: 85 })
    ).toBuffer();
    // The full-resolution upload is kept beside the served copy. Shrinking is
    // the point, but it is the user's photo: discarding the only high-resolution
    // version to save a few megabytes is not ours to do silently.
    writeFileSync(join(imagesDir, `${filename}.orig`), buffer);
    writeFileSync(path, resized);
  } catch {
    // Unreadable or exotic format — store what was sent rather than lose it.
    writeFileSync(path, buffer);
  }
  return { filename };
}

export async function generateImage(
  prompt: string,
  falApiKey: string
): Promise<{ filename: string; localPath: string }> {
  // Submit request to FAL flux/schnell (synchronous endpoint)
  const response = await fetch(
    "https://fal.run/fal-ai/flux/schnell",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Key ${falApiKey}`,
      },
      body: JSON.stringify({
        prompt,
        image_size: "square_hd",
        num_images: 1,
      }),
    }
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`FAL API error ${response.status}: ${body}`);
  }

  const result = await response.json() as any;

  // FAL returns { images: [{ url, width, height, content_type }] }
  const imageUrl: string = result.images?.[0]?.url;
  if (!imageUrl) {
    throw new Error(`FAL returned no image URL. Response: ${JSON.stringify(result)}`);
  }

  // Download the image
  const imageResponse = await fetch(imageUrl);
  if (!imageResponse.ok) {
    throw new Error(`Failed to download image: ${imageResponse.status}`);
  }

  const buffer = await imageResponse.arrayBuffer();
  const filename = `${crypto.randomUUID()}.png`;
  const localPath = join(imagesDir, filename);
  writeFileSync(localPath, Buffer.from(buffer));

  return { filename, localPath };
}

export async function editImage(
  imageDataUri: string,
  prompt: string,
  falApiKey: string
): Promise<{ filename: string }> {
  const response = await fetch(
    "https://fal.run/openai/gpt-image-2/edit",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Key ${falApiKey}`,
      },
      body: JSON.stringify({
        image_urls: [imageDataUri],
        prompt,
        quality: "low",
        output_format: "png",
        image_size: "auto",
      }),
    }
  );

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`FAL edit API error ${response.status}: ${body}`);
  }

  const result = (await response.json()) as any;

  const imageUrl: string = result.images?.[0]?.url;
  if (!imageUrl) {
    throw new Error(
      `FAL edit returned no image URL. Response: ${JSON.stringify(result)}`
    );
  }

  const imageResponse = await fetch(imageUrl);
  if (!imageResponse.ok) {
    throw new Error(`Failed to download edited image: ${imageResponse.status}`);
  }

  const buffer = await imageResponse.arrayBuffer();
  const filename = `${crypto.randomUUID()}.png`;
  writeFileSync(join(imagesDir, filename), Buffer.from(buffer));

  return { filename };
}

export function loadImageAsDataUri(filename: string): string {
  const filePath = resolveImagePath(filename);
  if (!filePath) throw new Error("Invalid image filename");
  const data = readFileSync(filePath).toString("base64");
  const mediaType = filename.endsWith(".png") ? "image/png" : "image/jpeg";
  return `data:${mediaType};base64,${data}`;
}

const RASTER = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/**
 * Headers for a body served from the household's own origin that somebody
 * else may have written: a member's image, an image relayed from the web.
 * A bitmap is only ever a picture. Anything else — an SVG above all, which
 * is a document that can carry script — is served sandboxed: opened in a tab
 * it runs nothing and reaches nothing with the reader's session, while an
 * <img> that shows it is unaffected.
 */
export function inertHeaders(contentType: string): Record<string, string> {
  const type = contentType.split(";")[0]!.trim().toLowerCase();
  const headers: Record<string, string> = { "Content-Type": contentType, "X-Content-Type-Options": "nosniff" };
  if (!RASTER.has(type)) headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'";
  return headers;
}
