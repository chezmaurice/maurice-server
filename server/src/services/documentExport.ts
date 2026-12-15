// A conversation's document as a file to send: Word, PDF or Markdown
// (services/conversationDocuments.ts). A document is written in Markdown;
// whoever it is for — a funder, a landlord, a school — wants a file.
//
// One reading of the Markdown (marked's lexer) into a small tree of blocks and
// styled runs, then two writers. Done on the server so that every app, on
// every platform, hands over the same file. The PDF is set in Liberation Sans
// (OFL, server/assets/fonts/liberation), embedded: the standard PDF fonts know
// no character outside Western Europe. What neither format has a place for —
// raw HTML, pictures — is kept as its text.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { marked, type Token, type Tokens } from "marked";

// ── The tree ────────────────────────────────────────────────────

export interface Run { text: string; bold?: boolean; italic?: boolean; code?: boolean; strike?: boolean; link?: string }
export type Block =
  | { kind: "heading"; level: number; runs: Run[] }
  | { kind: "paragraph"; runs: Run[] }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "code"; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: Block[][] }
  | { kind: "table"; header: Run[][]; rows: Run[][][] }
  | { kind: "rule" };

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": " " };
const plain = (s: string) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (m) => ENTITIES[m] ?? m);

function inline(tokens: Token[] | undefined, style: Omit<Run, "text"> = {}): Run[] {
  const out: Run[] = [];
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "strong": out.push(...inline((t as Tokens.Strong).tokens, { ...style, bold: true })); break;
      case "em": out.push(...inline((t as Tokens.Em).tokens, { ...style, italic: true })); break;
      case "del": out.push(...inline((t as Tokens.Del).tokens, { ...style, strike: true })); break;
      case "codespan": out.push({ ...style, code: true, text: plain((t as Tokens.Codespan).text) }); break;
      case "br": out.push({ ...style, text: "\n" }); break;
      case "link": {
        const l = t as Tokens.Link;
        const inner = inline(l.tokens, { ...style, link: l.href });
        out.push(...(inner.length ? inner : [{ ...style, link: l.href, text: l.href }]));
        break;
      }
      case "image": out.push({ ...style, text: (t as Tokens.Image).text || "" }); break;
      case "text": {
        const x = t as Tokens.Text;
        if (x.tokens?.length) out.push(...inline(x.tokens, style));
        else out.push({ ...style, text: plain(x.text) });
        break;
      }
      case "escape": out.push({ ...style, text: plain((t as Tokens.Escape).text) }); break;
      default: {
        const raw = (t as { text?: string; raw?: string }).text ?? (t as { raw?: string }).raw ?? "";
        if (raw) out.push({ ...style, text: plain(raw.replace(/<[^>]+>/g, "")) });
      }
    }
  }
  return out.filter((r) => r.text !== "");
}

function blocks(tokens: Token[]): Block[] {
  const out: Block[] = [];
  for (const t of tokens) {
    switch (t.type) {
      case "heading": out.push({ kind: "heading", level: (t as Tokens.Heading).depth, runs: inline((t as Tokens.Heading).tokens) }); break;
      case "paragraph": out.push({ kind: "paragraph", runs: inline((t as Tokens.Paragraph).tokens) }); break;
      case "text": {
        const x = t as Tokens.Text;
        out.push({ kind: "paragraph", runs: x.tokens?.length ? inline(x.tokens) : [{ text: plain(x.text) }] });
        break;
      }
      case "blockquote": out.push({ kind: "quote", blocks: blocks((t as Tokens.Blockquote).tokens) }); break;
      case "code": out.push({ kind: "code", text: (t as Tokens.Code).text }); break;
      case "hr": out.push({ kind: "rule" }); break;
      case "list": {
        const l = t as Tokens.List;
        out.push({
          kind: "list", ordered: !!l.ordered, start: typeof l.start === "number" ? l.start : 1,
          items: l.items.map((i) => {
            const inner = blocks(i.tokens);
            if (i.task) {
              const box: Run = { text: i.checked ? "☑ " : "☐ " };
              const first = inner[0];
              if (first?.kind === "paragraph") first.runs.unshift(box);
              else inner.unshift({ kind: "paragraph", runs: [box] });
            }
            return inner;
          }),
        });
        break;
      }
      case "table": {
        const tb = t as Tokens.Table;
        out.push({ kind: "table", header: tb.header.map((c) => inline(c.tokens)), rows: tb.rows.map((r) => r.map((c) => inline(c.tokens))) });
        break;
      }
      case "html": {
        const text = plain((t as Tokens.HTML).text.replace(/<[^>]+>/g, "")).trim();
        if (text) out.push({ kind: "paragraph", runs: [{ text }] });
        break;
      }
      default: break; // space, def
    }
  }
  return out;
}

/** A Markdown text as blocks. A title that the text does not open with is put
 *  ahead of it, so that the file carries the document's name. */
export function parseDocument(title: string, markdown: string): Block[] {
  const body = blocks(marked.lexer(markdown, { gfm: true }));
  const first = body[0];
  const opens = first?.kind === "heading" && first.level === 1;
  return title.trim() && !opens ? [{ kind: "heading", level: 0, runs: [{ text: title.trim() }] }, ...body] : body;
}

/** A file name for the title: letters, digits and dashes, in any alphabet. */
export function fileName(title: string, ext: string): string {
  const base = title.normalize("NFC").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "document";
  return `${base}.${ext}`;
}

// ── Word ────────────────────────────────────────────────────────

export async function toDocx(title: string, markdown: string): Promise<Uint8Array> {
  const d = await import("docx");
  const tree = parseDocument(title, markdown);
  const FONT = "Calibri";

  const runs = (rs: Run[], base: { italics?: boolean; color?: string } = {}): any[] =>
    rs.flatMap((r): any[] => {
      const parts = r.text.split("\n");
      const made = parts.map((text, i) => new d.TextRun({
        text, break: i > 0 ? 1 : undefined,
        bold: r.bold, italics: r.italic || base.italics, strike: r.strike,
        font: r.code ? "Consolas" : undefined,
        color: r.link ? "1F4E79" : base.color, underline: r.link ? {} : undefined,
      }));
      return r.link && /^(https?:|mailto:)/i.test(r.link) ? [new d.ExternalHyperlink({ link: r.link, children: made })] : made;
    });

  const HEADINGS = [d.HeadingLevel.TITLE, d.HeadingLevel.HEADING_1, d.HeadingLevel.HEADING_2, d.HeadingLevel.HEADING_3, d.HeadingLevel.HEADING_4, d.HeadingLevel.HEADING_5, d.HeadingLevel.HEADING_6];
  const numbered: string[] = [];
  const thin = { style: d.BorderStyle.SINGLE, size: 4, color: "BBBBBB" };

  const write = (bs: Block[], depth: number, indent: number, quoted: boolean): any[] => {
    const out: any[] = [];
    for (const b of bs) {
      const left = indent ? { left: indent } : undefined;
      switch (b.kind) {
        case "heading":
          out.push(new d.Paragraph({ heading: HEADINGS[Math.min(b.level, 6)], children: runs(b.runs), indent: left }));
          break;
        case "paragraph":
          out.push(new d.Paragraph({
            children: runs(b.runs, quoted ? { italics: true, color: "555555" } : {}), indent: left, spacing: { after: 160, line: 300 },
            border: quoted ? { left: { style: d.BorderStyle.SINGLE, size: 12, color: "BBBBBB", space: 8 } } : undefined,
          }));
          break;
        case "quote": out.push(...write(b.blocks, depth, indent + 360, true)); break;
        case "code":
          for (const line of b.text.split("\n")) {
            out.push(new d.Paragraph({
              children: [new d.TextRun({ text: line, font: "Consolas", size: 19 })], indent: left,
              shading: { type: d.ShadingType.CLEAR, color: "auto", fill: "F3F3F3" }, spacing: { after: 0 },
            }));
          }
          out.push(new d.Paragraph({ children: [], spacing: { after: 80 } }));
          break;
        case "rule":
          out.push(new d.Paragraph({ children: [], border: { bottom: { style: d.BorderStyle.SINGLE, size: 6, color: "999999", space: 1 } }, spacing: { after: 200 } }));
          break;
        case "list": {
          // Each ordered list counts on its own: a reference of its own.
          const ref = b.ordered ? `ordered-${numbered.length}` : "bullets";
          if (b.ordered) numbered.push(ref);
          for (const item of b.items) {
            let led = false;
            for (const inner of item) {
              if (inner.kind === "paragraph" && !led) {
                led = true;
                out.push(new d.Paragraph({ children: runs(inner.runs), numbering: { reference: ref, level: Math.min(depth, 5) }, spacing: { after: 60, line: 300 } }));
              } else if (inner.kind === "list") {
                out.push(...write([inner], depth + 1, indent, quoted));
              } else {
                out.push(...write([inner], depth, indent + 360 * (depth + 2), quoted));
              }
            }
          }
          out.push(new d.Paragraph({ children: [], spacing: { after: 60 } }));
          break;
        }
        case "table": {
          const cell = (rs: Run[], head: boolean) => new d.TableCell({
            children: [new d.Paragraph({ children: runs(head ? rs.map((r) => ({ ...r, bold: true })) : rs) })],
            margins: { top: 60, bottom: 60, left: 100, right: 100 },
            shading: head ? { type: d.ShadingType.CLEAR, color: "auto", fill: "F0F0F0" } : undefined,
          });
          out.push(new d.Table({
            width: { size: 100, type: d.WidthType.PERCENTAGE },
            borders: { top: thin, bottom: thin, left: thin, right: thin, insideHorizontal: thin, insideVertical: thin },
            rows: [
              new d.TableRow({ tableHeader: true, children: b.header.map((c) => cell(c, true)) }),
              ...b.rows.map((r) => new d.TableRow({ children: b.header.map((_, i) => cell(r[i] ?? [], false)) })),
            ],
          }));
          out.push(new d.Paragraph({ children: [], spacing: { after: 120 } }));
          break;
        }
      }
    }
    return out;
  };

  const children = write(tree, 0, 0, false);
  const levels = (ordered: boolean) => Array.from({ length: 6 }, (_, level) => ({
    level,
    format: ordered ? (level % 2 ? d.LevelFormat.LOWER_LETTER : d.LevelFormat.DECIMAL) : d.LevelFormat.BULLET,
    text: ordered ? `%${level + 1}.` : ["•", "–", "•", "–", "•", "–"][level]!,
    alignment: d.AlignmentType.LEFT,
    style: { paragraph: { indent: { left: 360 * (level + 2), hanging: 360 } } },
  }));
  const doc = new d.Document({
    title: title || undefined,
    creator: "Maurice",
    styles: {
      default: {
        document: { run: { font: FONT, size: 22 } },
        title: { run: { font: FONT, size: 40, bold: true }, paragraph: { spacing: { after: 240 } } },
        heading1: { run: { font: FONT, size: 32, bold: true }, paragraph: { spacing: { before: 320, after: 160 } } },
        heading2: { run: { font: FONT, size: 27, bold: true }, paragraph: { spacing: { before: 280, after: 120 } } },
        heading3: { run: { font: FONT, size: 24, bold: true }, paragraph: { spacing: { before: 240, after: 100 } } },
        heading4: { run: { font: FONT, size: 22, bold: true }, paragraph: { spacing: { before: 200, after: 80 } } },
      },
    },
    numbering: { config: [{ reference: "bullets", levels: levels(false) }, ...numbered.map((reference) => ({ reference, levels: levels(true) }))] },
    sections: [{ properties: { page: { margin: { top: 1300, bottom: 1300, left: 1300, right: 1300 } } }, children }],
  });
  return new Uint8Array(await d.Packer.toBuffer(doc));
}

// ── PDF ─────────────────────────────────────────────────────────

const FONT_DIR = resolve(import.meta.dir, "../../assets/fonts/liberation");
const fontBytes = new Map<string, Uint8Array>();
function fontFile(name: string): Uint8Array {
  let b = fontBytes.get(name);
  if (!b) { b = new Uint8Array(readFileSync(resolve(FONT_DIR, name))); fontBytes.set(name, b); }
  return b;
}

export async function toPdf(title: string, markdown: string): Promise<Uint8Array> {
  const { PDFDocument, rgb } = await import("pdf-lib");
  const fontkit = (await import("@pdf-lib/fontkit")).default;
  const tree = parseDocument(title, markdown);

  const pdf = await PDFDocument.create();
  pdf.registerFontkit(fontkit);
  if (title.trim()) pdf.setTitle(title.trim());
  pdf.setCreator("Maurice");
  const embed = (f: string) => pdf.embedFont(fontFile(f), { subset: true });
  const F = {
    regular: await embed("LiberationSans-Regular.ttf"),
    bold: await embed("LiberationSans-Bold.ttf"),
    italic: await embed("LiberationSans-Italic.ttf"),
    boldItalic: await embed("LiberationSans-BoldItalic.ttf"),
    mono: await embed("LiberationMono-Regular.ttf"),
  };
  type Font = typeof F.regular;
  const fontOf = (r: Run, bold = false, italic = false): Font =>
    r.code ? F.mono : (r.bold || bold) && (r.italic || italic) ? F.boldItalic : r.bold || bold ? F.bold : r.italic || italic ? F.italic : F.regular;
  // A character the font has no glyph for would be drawn as an empty box.
  const known = new Map<Font, Set<number>>();
  const fit = (font: Font, text: string): string => {
    let set = known.get(font);
    if (!set) { set = new Set(font.getCharacterSet()); known.set(font, set); }
    let out = "";
    // The boxes of a task list are not in the font: said in brackets instead.
    for (const ch of text.replace(/\t/g, "    ").replace(/☑/g, "[x]").replace(/☐/g, "[ ]")) if (set.has(ch.codePointAt(0)!)) out += ch;
    return out;
  };

  const W = 595.28, H = 841.89, M = 64, BOTTOM = 70;
  const INK = rgb(0.1, 0.1, 0.1), GREY = rgb(0.4, 0.4, 0.4), LINK = rgb(0.12, 0.3, 0.47), RULE = rgb(0.75, 0.75, 0.75), SHADE = rgb(0.955, 0.955, 0.955);
  let page = pdf.addPage([W, H]);
  let y = H - M;
  const room = (needed: number) => { if (y - needed < BOTTOM) { page = pdf.addPage([W, H]); y = H - M; } };

  type Piece = { text: string; font: Font; size: number; width: number; color: ReturnType<typeof rgb>; strike?: boolean; underline?: boolean; space: boolean };
  type Style = { size: number; bold?: boolean; italic?: boolean; color?: ReturnType<typeof rgb> };

  /** Break runs into lines no wider than `width`. */
  const wrap = (rs: Run[], width: number, st: Style): Piece[][] => {
    const lines: Piece[][] = [[]];
    let used = 0;
    const put = (p: Piece) => {
      if (p.space) {
        if (!lines[lines.length - 1]!.length) return; // no space at the start of a line
        lines[lines.length - 1]!.push(p); used += p.width; return;
      }
      if (used + p.width > width && lines[lines.length - 1]!.some((q) => !q.space)) {
        const line = lines[lines.length - 1]!;
        while (line.length && line[line.length - 1]!.space) line.pop();
        lines.push([]); used = 0;
      }
      lines[lines.length - 1]!.push(p); used += p.width;
    };
    for (const r of rs) {
      const font = fontOf(r, st.bold, st.italic);
      const size = r.code ? st.size * 0.92 : st.size;
      const color = r.link ? LINK : st.color ?? INK;
      const segments = r.text.split("\n");
      segments.forEach((segment, i) => {
        if (i > 0) { lines.push([]); used = 0; }
        for (const part of fit(font, segment).split(/( +)/)) {
          if (!part) continue;
          const space = part.trim() === "";
          let word = space ? " " : part;
          // A word wider than the line is cut: a long address, a path.
          while (!space && font.widthOfTextAtSize(word, size) > width && word.length > 1) {
            let n = word.length - 1;
            while (n > 1 && font.widthOfTextAtSize(word.slice(0, n), size) > width) n--;
            put({ text: word.slice(0, n), font, size, width: font.widthOfTextAtSize(word.slice(0, n), size), color, strike: r.strike, underline: !!r.link, space: false });
            word = word.slice(n);
          }
          put({ text: word, font, size, width: font.widthOfTextAtSize(word, size), color, strike: r.strike, underline: !!r.link, space });
        }
      });
    }
    return lines;
  };

  const drawLines = (lines: Piece[][], x: number, st: Style, leading = 1.42): void => {
    const step = st.size * leading;
    for (const line of lines) {
      room(step);
      y -= step;
      let cx = x;
      for (const p of line) {
        if (!p.space) {
          page.drawText(p.text, { x: cx, y, size: p.size, font: p.font, color: p.color });
          if (p.strike) page.drawLine({ start: { x: cx, y: y + p.size * 0.3 }, end: { x: cx + p.width, y: y + p.size * 0.3 }, thickness: 0.6, color: p.color });
          if (p.underline) page.drawLine({ start: { x: cx, y: y - 1.5 }, end: { x: cx + p.width, y: y - 1.5 }, thickness: 0.5, color: p.color });
        }
        cx += p.width;
      }
    }
  };

  const HEAD = [22, 18, 15, 13, 11.5, 11, 11];
  const BODY = 11;

  const draw = (bs: Block[], x: number, quoted: boolean): void => {
    const width = W - M - x;
    for (const b of bs) {
      switch (b.kind) {
        case "heading": {
          const size = HEAD[Math.min(b.level, 6)]!;
          const lines = wrap(b.runs, width, { size, bold: true });
          y -= b.level <= 1 ? 10 : 8;
          // A heading is not left alone at the foot of a page.
          room(lines.length * size * 1.3 + BODY * 3);
          drawLines(lines, x, { size, bold: true }, 1.3);
          y -= 5;
          break;
        }
        case "paragraph":
          drawLines(wrap(b.runs, width, { size: BODY, italic: quoted, color: quoted ? GREY : INK }), x, { size: BODY });
          y -= 7;
          break;
        case "quote": {
          const top = y, first = page;
          draw(b.blocks, x + 16, true);
          // The bar beside it, where the quote stayed on one page.
          if (page === first) page.drawLine({ start: { x: x + 4, y: top - 3 }, end: { x: x + 4, y: y + 6 }, thickness: 2, color: RULE });
          break;
        }
        case "code": {
          const size = 9.5, step = size * 1.4;
          y -= 2;
          for (const raw of b.text.split("\n")) {
            for (const line of wrap([{ text: raw || " ", code: true }], width - 12, { size: size / 0.92 })) {
              room(step);
              y -= step;
              page.drawRectangle({ x, y: y - 3.5, width, height: step, color: SHADE });
              let cx = x + 6;
              for (const p of line) { if (!p.space) page.drawText(p.text, { x: cx, y, size, font: F.mono, color: INK }); cx += F.mono.widthOfTextAtSize(p.text, size); }
            }
          }
          y -= 10;
          break;
        }
        case "rule":
          room(16);
          y -= 8;
          page.drawLine({ start: { x, y }, end: { x: W - M, y }, thickness: 0.7, color: RULE });
          y -= 8;
          break;
        case "list":
          b.items.forEach((item, n) => {
            const mark = b.ordered ? `${b.start + n}.` : "•";
            const gutter = b.ordered ? Math.max(18, F.regular.widthOfTextAtSize(`${b.start + b.items.length - 1}.`, BODY) + 6) : 14;
            let led = false;
            for (const inner of item) {
              if (!led && inner.kind === "paragraph") {
                led = true;
                const lines = wrap(inner.runs, width - gutter, { size: BODY });
                room(BODY * 1.42);
                page.drawText(mark, { x, y: y - BODY * 1.42, size: BODY, font: F.regular, color: INK });
                drawLines(lines, x + gutter, { size: BODY });
                y -= 3;
              } else {
                draw([inner], x + gutter, quoted);
              }
            }
          });
          y -= 5;
          break;
        case "table": {
          const cols = Math.max(1, b.header.length);
          const colW = width / cols, pad = 5, size = 10, step = size * 1.35;
          const row = (cells: Run[][], head: boolean) => {
            const wrapped = Array.from({ length: cols }, (_, i) => wrap(cells[i] ?? [], colW - pad * 2, { size, bold: head }));
            const height = Math.max(1, ...wrapped.map((l) => l.length)) * step + pad * 2;
            room(height);
            const top = y;
            if (head) page.drawRectangle({ x, y: top - height, width, height, color: SHADE });
            wrapped.forEach((lines, i) => {
              let ly = top - pad;
              for (const line of lines) {
                ly -= step;
                let cx = x + i * colW + pad;
                for (const p of line) { if (!p.space) page.drawText(p.text, { x: cx, y: ly + 3, size: p.size, font: p.font, color: p.color }); cx += p.width; }
              }
            });
            for (let i = 0; i <= cols; i++) page.drawLine({ start: { x: x + i * colW, y: top }, end: { x: x + i * colW, y: top - height }, thickness: 0.5, color: RULE });
            page.drawLine({ start: { x, y: top }, end: { x: x + width, y: top }, thickness: 0.5, color: RULE });
            page.drawLine({ start: { x, y: top - height }, end: { x: x + width, y: top - height }, thickness: 0.5, color: RULE });
            y = top - height;
          };
          y -= 4;
          row(b.header, true);
          for (const r of b.rows) row(r, false);
          y -= 12;
          break;
        }
      }
    }
  };

  draw(tree, M, false);

  // Page numbers, once the count is known; a single page carries none.
  const pages = pdf.getPages();
  if (pages.length > 1) {
    pages.forEach((p, i) => {
      const label = `${i + 1} / ${pages.length}`;
      p.drawText(label, { x: (W - F.regular.widthOfTextAtSize(label, 9)) / 2, y: 36, size: 9, font: F.regular, color: GREY });
    });
  }
  return await pdf.save();
}

export type ExportFormat = "docx" | "pdf" | "md";

export const EXPORT_TYPES: Record<ExportFormat, string> = {
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pdf: "application/pdf",
  md: "text/markdown; charset=utf-8",
};

export async function exportDocument(format: ExportFormat, title: string, markdown: string): Promise<Uint8Array> {
  if (format === "docx") return toDocx(title, markdown);
  if (format === "pdf") return toPdf(title, markdown);
  const opens = /^\s*#\s/.test(markdown);
  return new TextEncoder().encode(title.trim() && !opens ? `# ${title.trim()}\n\n${markdown}` : markdown);
}
