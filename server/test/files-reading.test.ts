// A member's documents read once: found by what they are, handed over, and
// closed to Maurice where the member says so.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { Document, Packer, Paragraph, Table, TableCell, TableRow } from "docx";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { deflateRawSync } from "node:zlib";

process.env.MAURICE_DATA_DIR ||= mkdtempSync(path.join(tmpdir(), "maurice-reading-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const { extract } = await import("../src/services/documents/extract");
const R = await import("../src/services/documents/reading");
const { runFileTool } = await import("../src/services/fileTools");
const { setConsent } = await import("../src/services/aiConsent");
const { AncillaryError, ancillaryModel } = await import("../src/services/ancillary");
const { getModel } = await import("../src/services/models");

const ADA = "fr-ada", BEN = "fr-ben";
const PROVIDER = getModel(ancillaryModel("file_reading"))!.provider;
const wipe = () => { for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
let sent: any[] = [];
const says = (card: any, page = "INVOICE 42\nWater, 88,20 euros") => R.setReadingModel(async (r) => {
  sent.push(r);
  const text = r.prompt.startsWith("Transcribe") ? page : typeof card === "function" ? card(r) : JSON.stringify(card);
  return { text, model: "m", provider: "p", stop: "end", usage: null };
});
const STATUTES = { type: "statuts", title: "Statuts de Duval SRL", about: "Acte constitutif de la société.", parties: ["Duval SRL"], date: "2019-03-12", keywords: ["constitution", "notaire"] };
beforeEach(() => {
  wipe(); sent = []; says(STATUTES);
  for (const id of [ADA, BEN]) { db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]); setConsent(id, "accepted", [PROVIDER]); }
});
afterAll(() => { R.setReadingModel(null); wipe(); });

const b = (s: string) => Buffer.from(s);
const tool = (who: string, name: string, input: any) => runFileTool(name, input, { memberId: who, provider: "ollama", alone: true });
const on = async (who = ADA) => { R.setReading(who, true); await R.readWaiting(); await R.readWaiting(); };
const zip = (files: Record<string, string>): Buffer => {
  const parts: Buffer[] = [], dir: Buffer[] = []; let at = 0;
  for (const [name, body] of Object.entries(files)) {
    const data = deflateRawSync(b(body)), n = b(name), h = Buffer.alloc(30), c = Buffer.alloc(46);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(data.length, 18); h.writeUInt32LE(body.length, 22); h.writeUInt16LE(n.length, 26);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(data.length, 20); c.writeUInt32LE(body.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    parts.push(h, n, data); dir.push(c, n); at += 30 + n.length + data.length;
  }
  const d = Buffer.concat(dir), e = Buffer.alloc(22), k = Object.keys(files).length;
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(k, 8); e.writeUInt16LE(k, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, e]);
};
const picture = () => sharp({ create: { width: 900, height: 1200, channels: 3, background: "#eee" } }).jpeg().toBuffer();
const scan = async (pages: number) => { const d = await PDFDocument.create(), im = await d.embedJpg(await picture()); for (let i = 0; i < pages; i++) d.addPage([450, 600]).drawImage(im, { x: 0, y: 0, width: 450, height: 600 }); return Buffer.from(await d.save()); };

describe("what a file says", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "extract-"));
  const from = async (name: string, data: Buffer, p?: any) => { const f = path.join(dir, name); fs.writeFileSync(f, data); return extract(f, name, p); };

  test("Word, with its tables", async () => {
    const doc = new Document({ sections: [{ children: [new Paragraph("Article 1 — Dénomination"), new Table({ rows: [new TableRow({ children: ["Associé", "Parts"].map((t) => new TableCell({ children: [new Paragraph(t)] })) })] })] }] });
    const t = (await from("s.docx", await Packer.toBuffer(doc)))!.text;
    expect(t).toContain("Article 1 — Dénomination");
    expect(t).toContain("Associé | Parts");
  });

  test("Excel: names, numbers, and dates as dates", async () => {
    const t = (await from("s.xlsx", zip({
      "xl/workbook.xml": `<workbook><sheets><sheet name="Dépenses &amp; co" sheetId="1"/></sheets></workbook>`,
      "xl/sharedStrings.xml": `<sst><si><t>Loyer</t></si></sst>`,
      "xl/styles.xml": `<styleSheet><numFmts><numFmt numFmtId="170" formatCode="dd/mm/yyyy"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="170"/></cellXfs></styleSheet>`,
      "xl/worksheets/sheet1.xml": `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" s="1"><v>46000</v></c><c r="C1"><v>950.5</v></c></row></sheetData></worksheet>`,
    })))!.text;
    expect(t).toBe("## Dépenses & co\n\nLoyer | 2025-12-09 | 950.5");
  });

  test("a scan gives its pages as pictures, from the one asked for", async () => {
    const r = (await from("scan.pdf", await scan(5), { from: 3, most: 3 }))!;
    expect([r.text, r.pages, r.pictures.length]).toEqual(["", 5, 2]);
    expect(r.pictures.every((p) => p.length > 100)).toBe(true);
  });

  test("a page scanned in strips is put back together, in order", async () => {
    const d = await PDFDocument.create(), p = d.addPage([600, 800]);
    for (const [i, c] of ["#ff0000", "#00ff00", "#0000ff", "#000000"].entries()) {
      p.drawImage(await d.embedJpg(await sharp({ create: { width: 1200, height: 400, channels: 3, background: c } }).jpeg().toBuffer()), { x: 0, y: 600 - i * 200, width: 600, height: 200 });
    }
    const [jpg] = (await from("strips.pdf", Buffer.from(await d.save()), { from: 0, most: 1 }))!.pictures;
    const { data, info } = await sharp(Buffer.from(jpg!, "base64")).raw().toBuffer({ resolveWithObject: true });
    const at = (y: number) => { const o = (Math.floor(info.height * y) * info.width + 50) * info.channels; return [...data.subarray(o, o + 3)].map((v) => Math.round(v / 255)).join(""); };
    expect([0.1, 0.35, 0.6, 0.9].map(at)).toEqual(["100", "010", "001", "000"]);
  });

  test("a damaged file, or one that unpacks without end, is null", async () => {
    expect(await from("x.pdf", b("not a pdf"))).toBeNull();
    expect(await from("x.docx", b("not a zip"))).toBeNull();
    expect(await from("bomb.docx", zip({ "word/document.xml": "a".repeat(90 * 1024 * 1024) }))).toBeNull();
  });
});

describe("reading the library", () => {
  test("nothing is read until the member turns it on, and it is all forgotten when they turn it off", async () => {
    lib.saveFile(ADA, null, "scan0042.txt", b("Les soussignés constituent une société"));
    await R.readWaiting();
    expect(sent.length).toBe(0);
    await on();
    expect(R.readingState(ADA)).toMatchObject({ on: true, read: 1, waiting: 0, paused: null });
    const n = sent.length;
    await R.readWaiting();
    expect(sent.length).toBe(n);
    R.setReading(ADA, false);
    expect(db.query(`SELECT count(*) AS n FROM file_readings`).get()).toEqual({ n: 0 });
    expect(db.query(`SELECT count(*) AS n FROM file_readings_fts WHERE file_readings_fts MATCH 'duval'`).get()).toEqual({ n: 0 });
  });

  test("the documents read in a day are as many as the household sets, the others wait for tomorrow", async () => {
    for (const n of [1, 2, 3]) lib.saveFile(ADA, null, `n${n}.txt`, b(`Note ${n}`));
    process.env.MAURICE_FILES_READ_A_DAY = "2";
    try {
      await on();
      expect(R.readingState(ADA)).toMatchObject({ read: 2, waiting: 1, paused: "tomorrow" });
      process.env.MAURICE_FILES_READ_A_DAY = "10000";
      await R.readWaiting();
      expect(R.readingState(ADA)).toMatchObject({ read: 3, waiting: 0, paused: null });
    } finally { delete process.env.MAURICE_FILES_READ_A_DAY; }
  });

  test("a kind of the fixed list is named the same way in the member's language, and the period is kept", async () => {
    const p = R.parseCard(JSON.stringify({ ...STATUTES, kind: "payslip", type: "bulletin de salaire", period: "2025-03", date: null }), "fr")!;
    expect([p.kind, p.type, p.period, p.date]).toEqual(["payslip", "fiche de paie", "2025-03", null]);
    const other = R.parseCard(JSON.stringify({ ...STATUTES, kind: "constructor", period: "last spring" }), "fr")!;
    expect([other.kind, other.type, other.period]).toEqual(["", "statuts", null]);
    lib.saveFile(ADA, null, "a.txt", b("x"));
    says({ ...STATUTES, kind: "invoice", type: "bill", date: null, period: "2025-Q1" });
    await on();
    expect((await tool(ADA, "browse_files", {})).text).toMatch(/→ (invoice|facture) · Statuts de Duval SRL · covers 2025-Q1/);
  });

  test("a card of an earlier reader is written anew from the text kept, and stays if that fails", async () => {
    const f = lib.saveFile(ADA, null, "scan.pdf", await scan(5))!;
    says(STATUTES, "INVOICE 42, issued to someone, water, 88,20 euros");
    await on();
    const older = () => db.run(`UPDATE file_readings SET reader = 1, read_at = datetime('now', '-2 hours')`);
    const pictures = sent.filter((r) => r.images).length;
    older(); says("not a card");
    await R.readWaiting();
    expect(R.readingOf(f.id)!.title).toBe("Statuts de Duval SRL");
    older(); says({ ...STATUTES, kind: "invoice", title: "Eau" });
    await R.readWaiting();
    expect(R.readingOf(f.id)).toMatchObject({ kind: "invoice", title: "Eau", pages: 5, pages_read: 3 });
    expect(R.readingOf(f.id)!.text).toContain("INVOICE 42");
    expect(sent.filter((r) => r.images).length).toBe(pictures);
    const n = sent.length;
    await R.readWaiting();
    expect(sent.length).toBe(n);
  });

  test("a folder's list says what each document read is, but not in a closed folder nor once its content has changed", async () => {
    const box = lib.createFolder(ADA, null, "Vrac")!.id, shut = lib.createFolder(ADA, null, "Santé")!.id;
    const f = lib.saveFile(ADA, box, "scan0042.txt", b("Les soussignés constituent une société"))!;
    lib.saveFile(ADA, shut, "scan0043.txt", b("Autre chose"));
    expect((await tool(ADA, "browse_files", {})).text).not.toContain("→");
    await on();
    const line = async (input: any, name: string) => (await tool(ADA, "browse_files", input)).text.split("\n").find((l) => l.includes(name))!;
    expect(await line({ folder_id: box }, "scan0042")).toEndWith(" → statuts · Statuts de Duval SRL · 2019-03-12");
    expect(await line({}, "scan0043")).toContain("→");
    lib.setPrivate(ADA, shut, true);
    expect(await line({}, "scan0042")).toContain("→");
    expect(await line({}, "scan0043")).not.toContain("→");
    db.run(`UPDATE files SET version = version + 1 WHERE id = ?`, [f.id]);
    expect(await line({}, "scan0042")).not.toContain("→");
  });

  test("a document is found by what it is, whatever its name, and handed over", async () => {
    const f = lib.saveFile(ADA, lib.createFolder(ADA, null, "Vrac")!.id, "scan0042.txt", b("Les soussignés constituent une société"))!;
    lib.saveFile(ADA, null, "note.txt", b("rien"));
    says((r: any) => JSON.stringify(r.prompt.includes("scan0042") ? STATUTES : { type: "note", title: "Note", about: "", parties: [], date: null, keywords: [] }));
    await on();
    const r = await tool(ADA, "browse_files", { query: "les statuts de la société Duval" });
    expect(r.text).toContain("scan0042.txt");
    expect(r.text).toContain("Statuts de Duval SRL · 2019-03-12");
    expect(r.text).not.toContain("note.txt");
    expect((await tool(ADA, "browse_files", { query: "soussignes" })).text).toContain("scan0042.txt");
    const s = await tool(ADA, "show_file", { file_ids: [f.id, "no-such"] });
    expect(s.data).toEqual({ card: "files", files: [{ id: f.id, name: "scan0042.txt", kind: "text", size_bytes: f.size_bytes, folder: "Vrac" }] });
    expect((await tool(BEN, "show_file", { file_ids: [f.id] })).isError).toBe(true);
    expect((await tool(BEN, "browse_files", { query: "statuts" })).text).not.toContain("scan0042");
  });

  test("a private folder: names only, at any depth, and what was kept is forgotten", async () => {
    const health = lib.createFolder(ADA, null, "Santé")!, deep = lib.createFolder(ADA, health.id, "2026")!, open = lib.createFolder(ADA, null, "Ouvert")!;
    const f = lib.saveFile(ADA, deep.id, "analyse.txt", b("cholestérol"))!;
    await on();
    expect(R.readingOf(f.id)).not.toBeNull();
    lib.setPrivate(ADA, health.id, true);
    // Closed at once, before anything is swept.
    expect((await tool(ADA, "browse_files", { query: "cholestérol" })).text).toBe("Nothing found.");
    R.forgetClosed(ADA);
    expect(R.readingOf(f.id)).toBeNull();
    const n = sent.length;
    await R.readWaiting();
    expect(sent.length).toBe(n);
    const named = await tool(ADA, "browse_files", { query: "analyse" });
    expect(named.text).toContain("analyse.txt");
    expect(named.text).not.toContain("Duval");
    const read = await tool(ADA, "read_file", { file_id: f.id });
    expect(read.text).toContain("private");
    expect(read.text).not.toContain("cholestérol");
    // He does not take it out himself, one by one or all together.
    expect((await tool(ADA, "arrange_files", { steps: [{ do: "move", id: f.id, to: open.id }] })).text).toContain("not moved");
    await tool(ADA, "arrange_files", { steps: [{ do: "move_all", in: health.id, deep: true, to: open.id }] });
    await tool(ADA, "arrange_files", { steps: [{ do: "move", id: deep.id, to: open.id }] });
    expect(lib.itemNow(ADA, "file", f.id)!.up).toBe(deep.id);
    expect(lib.itemNow(ADA, "folder", deep.id)!.up).toBe(health.id);
    expect(lib.setPrivate(BEN, health.id, false)).toBeNull();
    lib.setPrivate(ADA, health.id, false);
    await R.readWaiting();
    expect(R.readingOf(f.id)).not.toBeNull();
  });

  test("marked private while it is being read: nothing is kept", async () => {
    const d = lib.createFolder(ADA, null, "D")!, f = lib.saveFile(ADA, d.id, "a.txt", b("x"))!;
    says(() => { lib.setPrivate(ADA, d.id, true); return JSON.stringify(STATUTES); });
    await on();
    expect(db.query(`SELECT 1 FROM file_readings WHERE file_id = ?`).get(f.id)).toBeNull();
  });

  test("read again when the content changes, and not when it moves", async () => {
    const f = lib.saveFile(ADA, null, "a.txt", b("one"))!;
    await on();
    const n = sent.length;
    lib.updateFile(ADA, f.id, { name: "b.txt", folder_id: lib.createFolder(ADA, null, "D")!.id });
    await R.readWaiting();
    expect(sent.length).toBe(n);
    lib.replaceContent(ADA, f.id, b("two"));
    expect(R.readingOf(f.id)).toBeNull();
    await R.readWaiting();
    expect(R.readingOf(f.id)!.text).toBe("two");
  });

  test("what another added is read only on their own yes to the provider", async () => {
    const d = lib.createFolder(ADA, null, "Compta")!;
    lib.shareItem(ADA, d.id, BEN);
    const f = lib.saveFile(BEN, d.id, "bill.txt", b("120"))!;
    setConsent(BEN, "declined", []);
    await on();
    expect(R.readingOf(f.id)).toBeNull();
    setConsent(BEN, "accepted", [PROVIDER]);
    await R.readWaiting();
    expect(R.readingOf(f.id)).not.toBeNull();
    // Whoever it is shared with finds it as well.
    expect((await tool(BEN, "browse_files", { query: "duval" })).text).toContain("bill.txt");
  });

  test("no turning on without the member's yes to the provider", () => {
    setConsent(ADA, "declined", []);
    expect(R.setReading(ADA, true)).toBe("consent");
    expect(R.readingOn(ADA)).toBe(false);
  });

  test("a long scan: its first pages for the card, the rest when it is opened, once", async () => {
    const f = lib.saveFile(ADA, null, "scan.pdf", await scan(5))!;
    await on();
    expect(sent.filter((r) => r.images).length).toBe(3);
    const r = await tool(ADA, "read_file", { file_id: f.id });
    expect(r.text).toContain("## Page 5");
    expect(r.text.match(/## Page/g)!.length).toBe(5);
    expect(sent.filter((x) => x.images).length).toBe(5);
    await tool(ADA, "read_file", { file_id: f.id });
    expect(sent.filter((x) => x.images).length).toBe(5);
  });

  test("a photo without a word on it is told from the picture; an answer that is no card is a failure tried again later", async () => {
    const f = lib.saveFile(ADA, null, "IMG_1.jpg", await picture())!;
    says("no json here", "[no text]");
    await on();
    expect(sent.at(-1).images.length).toBe(1);
    expect(db.query(`SELECT status, tries FROM file_readings WHERE file_id = ?`).get(f.id)).toEqual({ status: "failed", tries: 1 });
    const n = sent.length;
    await R.readWaiting();
    expect(sent.length).toBe(n);
    db.run(`UPDATE file_readings SET read_at = datetime('now', '-2 hours')`);
    says(STATUTES, "[no text]");
    await R.readWaiting();
    expect(R.readingOf(f.id)!.title).toBe("Statuts de Duval SRL");
  });

  test("a provider that wants to be paid is no document's failure: the reading waits, says so, and goes on by itself", async () => {
    for (const n of [1, 2, 3, 4, 5]) lib.saveFile(ADA, null, `${n}.txt`, b(`INVOICE ${n}, forty characters of text at the very least`));
    let asked = 0;
    R.setReadingModel(async () => { asked++; throw new AncillaryError("The model provider says the household's credits have run out.", 402, "out_of_credits"); });
    await on();
    expect(asked).toBeLessThanOrEqual(4);
    expect(db.query(`SELECT count(*) AS n FROM file_readings`).get()).toEqual({ n: 0 });
    expect(R.readingState(ADA)).toMatchObject({ waiting: 5, unread: 0, paused: "credits" });
    says(STATUTES);
    await R.readWaiting();
    expect(R.readingState(ADA)).toMatchObject({ read: 5, waiting: 0, paused: null });
  });

  test("work that costs too much is suspended, says so, and an admin lets it go on", async () => {
    const G = await import("../src/services/spendGuard");
    lib.saveFile(ADA, null, "a.txt", b("INVOICE 1, forty characters of text at the very least"));
    says(STATUTES);
    for (let i = 0; i < 3; i++) G.countAside("file_reading", 1);
    try {
      await on();
      expect(R.readingState(ADA)).toMatchObject({ read: 0, waiting: 1, unread: 0, paused: "spending" });
      R.goOn(); await R.readWaiting();
      expect(R.readingState(ADA)).toMatchObject({ read: 1, waiting: 0, paused: null });
    } finally { G.lift("file_reading"); }
  });

  test("a page the model only loops on is told unreadable, not kept", async () => {
    lib.saveFile(ADA, null, "a.txt", b("INVOICE 1, forty characters of text at the very least"));
    R.setReadingModel(async () => ({ text: "610000 | 1 997,97 ".repeat(50), model: "m", provider: "p", stop: "max_tokens", usage: null }));
    await on();
    expect(R.readingState(ADA)).toMatchObject({ read: 0, unread: 1 });
  });
});
