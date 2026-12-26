/**
 * What a document says, taken out of the file: PDF, Word, Excel, PowerPoint,
 * OpenDocument, plain text, and the pictures of a scan or a photo.
 *
 * Files come from anywhere and their parsers are large, so this runs in a
 * process of its own (`extract` starts it, the end of this file is it): one
 * that hangs or runs out of memory costs that file its reading and nothing
 * else. It imports nothing of the server's.
 */
import { readFileSync, rmSync, mkdtempSync } from "node:fs";
import { extname, join } from "node:path";
import { tmpdir } from "node:os";
import { inflateRawSync } from "node:zlib";

export interface Extracted {
  text: string;
  /** Pages of a scan, or the one picture, as JPEG in base64: at most what was asked for. */
  pictures: string[];
  /** How many pages there are pictures of, read or not. */
  pages: number;
}

const MAX_BYTES = 60 * 1024 * 1024;
const MAX_INFLATED = 80 * 1024 * 1024;
const MAX_TEXT = 2_000_000;
const MAX_SIDE = 2000;
const TIMEOUT_MS = 120_000;

const TEXT = new Set(["md", "markdown", "txt", "text", "csv", "tsv", "json", "yaml", "yml", "log", "html", "htm", "xml", "eml", "ics", "vcf"]);
const PICTURE = new Set(["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp"]);
const OFFICE = new Set(["docx", "docm", "dotx", "xlsx", "xlsm", "pptx", "odt", "ods", "odp"]);
export const extensionOf = (name: string): string => extname(name).slice(1).toLowerCase();
export const isPicture = (name: string): boolean => PICTURE.has(extensionOf(name));
export const canExtract = (name: string): boolean => {
  const e = extensionOf(name);
  return e === "pdf" || e === "rtf" || TEXT.has(e) || PICTURE.has(e) || OFFICE.has(e);
};

/** A PDF's text set out as on the page, a line for a line: what `extract` gives
 *  follows the file, which may tell the labels of a table and then its amounts.
 *  Null for another kind of file, or when it could not be read. */
export const laidOut = async (path: string, name: string): Promise<string | null> =>
  extensionOf(name) === "pdf" ? (await inside(path, LAID_OUT, 0, 0))?.text ?? null : null;
const LAID_OUT = "pdf, laid out";

/** Null when the file could not be read at all. `pictures`: from which page, and how many. */
export async function extract(path: string, name: string, pictures: { from: number; most: number } = { from: 0, most: 0 }): Promise<Extracted | null> {
  return inside(path, extensionOf(name), pictures.from, pictures.most);
}
async function inside(path: string, what: string, from: number, most: number): Promise<Extracted | null> {
  const p = Bun.spawn([process.execPath, "run", import.meta.path, path, what, String(from), String(most)], {
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "" },
    stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: TIMEOUT_MS, killSignal: "SIGKILL",
  });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) return null;
  try { return JSON.parse(out) as Extracted; } catch { return null; }
}

// ── Zip: Word, Excel, PowerPoint and OpenDocument are archives of XML ───────

export function unzip(b: Buffer, wanted: (name: string) => boolean): Map<string, string> {
  const out = new Map<string, string>();
  let end = b.length - 22;
  while (end >= 0 && b.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error("not a zip");
  let at = b.readUInt32LE(end + 16), room = MAX_INFLATED;
  for (let n = b.readUInt16LE(end + 10); n > 0 && b.readUInt32LE(at) === 0x02014b50; n--) {
    const method = b.readUInt16LE(at + 10), packed = b.readUInt32LE(at + 20);
    const nameLen = b.readUInt16LE(at + 28), skip = b.readUInt16LE(at + 30) + b.readUInt16LE(at + 32), local = b.readUInt32LE(at + 42);
    const name = b.toString("utf8", at + 46, at + 46 + nameLen);
    at += 46 + nameLen + skip;
    if (!wanted(name)) continue;
    const from = local + 30 + b.readUInt16LE(local + 26) + b.readUInt16LE(local + 28);
    const raw = b.subarray(from, from + packed);
    const data = method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: room });
    if ((room -= data.length) <= 0) throw new Error("too large once unpacked");
    out.set(name, data.toString("utf8"));
  }
  return out;
}

const unescape = (s: string) => s.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
  const named: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  if (named[e.toLowerCase()]) return named[e.toLowerCase()]!;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : Number(e.slice(1));
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
});
const tidy = (s: string) => s.replace(/[ \t ]+/g, " ").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim();
const strip = (xml: string) => unescape(xml.replace(/<[^>]*>/g, ""));

const word = (xml: string) => tidy(strip(xml.replace(/<w:instrText\b[\s\S]*?<\/w:instrText>|<w:del\b[\s\S]*?<\/w:del>/g, "")
  .replace(/<w:tab\/>/g, "\t").replace(/<w:br\b[^>]*>/g, "\n").replace(/<\/w:p>\s*(?=<\/w:tc>)/g, "").replace(/<\/w:tc>/g, " | ").replace(/<\/w:(p|tr)>/g, "\n")));
const slides = (xml: string) => tidy(strip(xml.replace(/<\/a:p>/g, "\n")));
const openDocument = (xml: string) => tidy(strip(xml.replace(/<\/table:table-cell>/g, " | ").replace(/<text:(tab|s)\b[^>]*>/g, " ").replace(/<\/(text:p|text:h|table:table-row)>/g, "\n")));

const attr = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
const numbered = (names: Iterable<string>, re: RegExp) => [...names].filter((n) => re.test(n)).sort((a, b) => Number(re.exec(a)![1]) - Number(re.exec(b)![1]));

/** Each sheet as rows of cells; a date cell as a date, not the number Excel keeps. */
function sheets(z: Map<string, string>): string {
  const strings = [...(z.get("xl/sharedStrings.xml") ?? "").matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => strip(m[1]!.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "")));
  const styles = z.get("xl/styles.xml") ?? "";
  const custom = new Map([...styles.matchAll(/<numFmt\b[^>]*>/g)].map((m) => [attr(m[0], "numFmtId"), attr(m[0], "formatCode") ?? ""]));
  const isDate = [...(/<cellXfs\b[\s\S]*?<\/cellXfs>/.exec(styles)?.[0] ?? "").matchAll(/<xf\b[^>]*>/g)].map((m) => {
    const id = attr(m[0], "numFmtId") ?? "0", n = Number(id);
    return (n >= 14 && n <= 22) || /[dy]/i.test((custom.get(id) ?? "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, ""));
  });
  const epoch = /date1904="(1|true)"/.test(z.get("xl/workbook.xml") ?? "") ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const names = [...(z.get("xl/workbook.xml") ?? "").matchAll(/<sheet\b[^>]*>/g)].map((m) => unescape(attr(m[0], "name") ?? ""));
  return numbered(z.keys(), /^xl\/worksheets\/sheet(\d+)\.xml$/).map((file, i) => {
    const rows = [...z.get(file)!.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
      [...r[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)].map((c) => {
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(c[2] ?? "")?.[1], type = attr(c[1]!, "t");
        if (type === "s") return strings[Number(v)] ?? "";
        if (type === "inlineStr") return strip(c[2] ?? "");
        if (v !== undefined && !type && isDate[Number(attr(c[1]!, "s") ?? 0)] && Number(v) > 0 && Number(v) < 3_000_000) {
          return new Date(epoch + Math.round(Number(v) * 86400) * 1000).toISOString().replace("T00:00:00.000Z", "").replace(/:\d\d\.000Z$/, "").replace("T", " ");
        }
        return unescape(v ?? "");
      }).join(" | ").replace(/( \| )+$/, "")).filter((r) => r.trim());
    return rows.length ? `## ${names[i] ?? `Sheet ${i + 1}`}\n\n${rows.join("\n")}` : "";
  }).filter(Boolean).join("\n\n");
}

function office(b: Buffer, ext: string): string {
  if (ext.startsWith("od")) return openDocument([...unzip(b, (n) => n === "content.xml").values()][0] ?? "");
  if (ext.startsWith("xls")) return sheets(unzip(b, (n) => /^xl\/(sharedStrings|styles|workbook|worksheets\/sheet\d+)\.xml$/.test(n)));
  if (ext === "pptx") {
    const z = unzip(b, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
    return numbered(z.keys(), /slide(\d+)\.xml$/).map((n, i) => `## Slide ${i + 1}\n\n${slides(z.get(n)!)}`).join("\n\n");
  }
  const z = unzip(b, (n) => /^word\/(document|footnotes|header\d+|footer\d+)\.xml$/.test(n));
  return tidy([...z].sort(([a], [c]) => Number(c === "word/document.xml") - Number(a === "word/document.xml")).map(([, xml]) => word(xml)).join("\n\n"));
}

const rtf = (s: string) => tidy(s
  .replace(/\{\\\*?\\?(fonttbl|colortbl|stylesheet|info|pict|expandedcolortbl)[^{}]*(\{[^{}]*\}[^{}]*)*\}/g, "")
  .replace(/\\u(-?\d+)\s?\??/g, (_, n) => String.fromCharCode((Number(n) + 65536) % 65536))
  .replace(/\\'([0-9a-f]{2})/gi, (_, h) => new TextDecoder("windows-1252").decode(Uint8Array.of(parseInt(h, 16))))
  .replace(/\\(par|line|row)\b ?/g, "\n").replace(/\\(tab|cell)\b ?/g, " ").replace(/\\[a-z]+-?\d* ?/gi, "").replace(/\\\r?\n/g, "\n").replace(/[{}]/g, ""));

// ── Pictures ────────────────────────────────────────────────────

async function jpeg(input: any): Promise<string> {
  const sharp = (await import("sharp")).default;
  return (await sharp(input, { limitInputPixels: 120_000_000 }).rotate()
    .resize(MAX_SIDE, MAX_SIDE, { fit: "inside", withoutEnlargement: true }).flatten({ background: "#fff" }).jpeg({ quality: 80 }).toBuffer()).toString("base64");
}

async function photo(path: string): Promise<string> {
  try { return await jpeg(path); } catch (e) {
    // The Mac reads what an iPhone writes (HEIC); the image library may not.
    if (process.platform !== "darwin") throw e;
    const dir = mkdtempSync(join(tmpdir(), "maurice-pic-"));
    try {
      const out = join(dir, "p.jpg");
      if (Bun.spawnSync(["/usr/bin/sips", "-s", "format", "jpeg", path, "--out", out]).exitCode !== 0) throw e;
      return await jpeg(out);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

/** A scanned page as one picture. Scanners cut a page into strips, or lay the
 *  ink over a background: everything on it is put back in its place. */
async function page(doc: any, n: number, images: { data: Uint8Array; width: number; height: number; bounds: { x: number; y: number; width: number; height: number } }[]): Promise<string> {
  const sharp = (await import("sharp")).default;
  const box = (im: (typeof images)[number]) => [im.bounds.x, im.bounds.y, im.bounds.x + im.bounds.width, im.bounds.y + im.bounds.height];
  const real = images.filter((im) => im.width > 1 && im.height > 1 && box(im)[2]! > box(im)[0]! && box(im)[3]! > box(im)[1]!);
  if (!real.some((im) => im.width * im.height > 40_000)) return "";
  const at = real.map(box), left = Math.min(...at.map((b) => b[0]!)), top = Math.max(...at.map((b) => b[3]!));
  const width = Math.max(...at.map((b) => b[2]!)) - left, height = top - Math.min(...at.map((b) => b[1]!));
  const scale = MAX_SIDE / Math.max(width, height);
  const layers = await Promise.all(real.slice(0, 200).map(async (im, i) => {
    const b = at[i]!, w = Math.max(1, Math.round((b[2]! - b[0]!) * scale)), h = Math.max(1, Math.round((b[3]! - b[1]!) * scale));
    return {
      input: await sharp(im.data, { raw: { width: im.width, height: im.height, channels: 4 }, limitInputPixels: 120_000_000 }).resize(w, h, { fit: "fill" }).png({ compressionLevel: 1 }).toBuffer(),
      left: Math.round((b[0]! - left) * scale), top: Math.round((top - b[3]!) * scale),
    };
  }));
  const W = Math.round(width * scale) + 1, H = Math.round(height * scale) + 1;
  const whole = await sharp({ create: { width: W, height: H, channels: 3, background: "#fff" } }).composite(layers).png({ compressionLevel: 1 }).toBuffer();
  const turned = ((await doc.getPage(n)).rotate ?? 0) as number;
  return (await sharp(whole).rotate(turned).jpeg({ quality: 80 }).toBuffer()).toString("base64");
}

async function pdf(b: Buffer, from: number, most: number): Promise<Extracted> {
  const { extractImages, extractText, getDocumentProxy } = await import("unpdf");
  const doc = await getDocumentProxy(new Uint8Array(b));
  const pages = (await extractText(doc, { mergePages: false })).text as string[];
  const text = pages.map((t, i) => (pages.length > 1 && t.trim() ? `## Page ${i + 1}\n\n${t}` : t).replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n\n");
  // A scan: next to no text for its number of pages.
  if (text.replace(/## Page \d+/g, "").replace(/\s/g, "").length >= 20 * Math.min(pages.length, 10)) return { text, pictures: [], pages: 0 };
  const pictures: string[] = [];
  for (let n = from + 1; n <= pages.length && pictures.length < most; n++) {
    pictures.push(await page(doc, n, await extractImages(doc, n).catch(() => [])).catch(() => ""));
  }
  return { text, pictures, pages: pages.length };
}

/** Each piece of text where it stands: what is at one height makes a line, from left to right. */
async function lines(b: Buffer): Promise<string> {
  const { getDocumentProxy } = await import("unpdf");
  const doc = await getDocumentProxy(new Uint8Array(b)), out: string[] = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const sheet = await doc.getPage(n), v = sheet.getViewport({ scale: 1 }).transform as number[];
    const pieces = ((await sheet.getTextContent()).items as any[]).filter((i) => typeof i.str === "string" && i.str.trim()).map((i) => {
      const [a, c, , , e, f] = i.transform as number[];
      return { s: i.str as string, x: v[0]! * e! + v[2]! * f! + v[4]!, y: v[1]! * e! + v[3]! * f! + v[5]!, w: i.width as number, h: (i.height as number) || Math.hypot(a!, c!) || 8 };
    }).sort((p, q) => p.y - q.y || p.x - q.x);
    const rows: (typeof pieces)[] = [];
    for (const p of pieces) {
      const row = rows.at(-1);
      if (row && Math.abs(row[0]!.y - p.y) < Math.min(row[0]!.h, p.h) * 0.5) row.push(p); else rows.push([p]);
    }
    const text = rows.map((row) => {
      let line = "", end = 0;
      for (const p of row.sort((q, r) => q.x - r.x)) {
        const gap = p.x - end;
        line += (!line || gap < p.h * 0.15 ? "" : gap < p.h * 1.5 ? " " : "  |  ") + p.s.trim();
        end = p.x + p.w;
      }
      return line;
    }).join("\n");
    if (text) out.push(doc.numPages > 1 ? `## Page ${n}\n\n${text}` : text);
  }
  return out.join("\n\n");
}

async function run(path: string, ext: string, from: number, most: number): Promise<Extracted> {
  if (Bun.file(path).size > MAX_BYTES) throw new Error("too large");
  if (PICTURE.has(ext)) return { text: "", pictures: most && from === 0 ? [await photo(path)] : [], pages: 1 };
  const b = readFileSync(path);
  if (ext === LAID_OUT) return { text: await lines(b), pictures: [], pages: 0 };
  if (ext === "pdf") return pdf(b, from, most);
  const text = OFFICE.has(ext) ? office(b, ext) : ext === "rtf" ? rtf(b.toString("latin1"))
    : ext === "html" || ext === "htm" ? tidy(strip(b.toString("utf8").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "").replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, "\n"))) : b.toString("utf8");
  return { text, pictures: [], pages: 0 };
}

if (import.meta.main) {
  const [path, ext, from, most] = process.argv.slice(2);
  const r = await run(path!, ext!, Number(from), Number(most));
  await Bun.write(Bun.stdout, JSON.stringify({ ...r, text: r.text.slice(0, MAX_TEXT) }));
  process.exit(0);
}
