// The figures of the invoices in the folders accounts are kept in: drawn only
// there, checked by the program, forgotten with the reading they come from.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";

process.env.MAURICE_DATA_DIR ||= mkdtempSync(path.join(tmpdir(), "maurice-invoices-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const R = await import("../src/services/documents/reading");
const I = await import("../src/services/documents/invoices");
const { setConsent } = await import("../src/services/aiConsent");
const { ancillaryModel } = await import("../src/services/ancillary");
const { getModel } = await import("../src/services/models");

const ADA = "fi-ada", BEN = "fi-ben", PROVIDER = getModel(ancillaryModel("file_reading"))!.provider;
const wipe = () => { for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
const TEXT = "Nord Info SRL — BE 0123.456.789\nFacture 2026/0142 du 14/11/2026\nBase 1.240,00 €  TVA 21 % 260,40 €\nTotal 1.500,40 €\nBE68 5390 0754 7034";
const BILL = { supplier: "Nord Info SRL", supplier_vat: "BE 0123.456.789", customer: "Atelier", number: "2026/0142", date: "2026-11-14", due: "2026-12-14", currency: "EUR", net: "1240.00", vat: "260.40", total: "1500.40", vat_lines: [{ rate: 21, base: "1240.00", vat: "260.40" }], iban: "BE68 5390 0754 7034", reference: "" };
let drawn = 0, kind = "invoice", bill: any = BILL;
beforeEach(() => {
  wipe(); drawn = 0; kind = "invoice"; bill = BILL;
  R.setReadingModel(async (r) => {
    const figures = r.system?.startsWith("You take the figures");
    if (figures) drawn++;
    const text = figures ? (typeof bill === "function" ? bill() : JSON.stringify(bill)) : JSON.stringify({ kind, type: "x", title: "T", about: "", parties: [], date: null, period: null, keywords: [] });
    return { text, model: "m", provider: "p", stop: "end", usage: null };
  });
  for (const id of [ADA, BEN]) { db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]); setConsent(id, "accepted", [PROVIDER]); }
});
afterAll(() => { R.setReadingModel(null); wipe(); });
const b = (s: string) => Buffer.from(s);
const passes = async () => { await R.readWaiting(); await R.readWaiting(); await I.drawWaiting(); await I.drawWaiting(); };
const problems = (change: object, k = "invoice", text = TEXT) => I.problemsOf(I.parseFigures(JSON.stringify({ ...BILL, ...change }))![0]!, text, k);

describe("what the program makes sure of", () => {
  test("a sound invoice has no problem", () => expect(problems({})).toEqual([]));
  test("sums that do not hold, and amounts the document does not say", () => {
    expect(problems({ total: "1500.00" })).toEqual(["sum:total", "not_in_text:total"]);
    expect(problems({ vat_lines: [{ rate: 6, base: "1240.00", vat: "260.40" }] })).toEqual(["sum:rate"]);
    expect(problems({ vat_lines: [{ rate: 21, base: "240.00", vat: "50.40" }] })).toEqual(["sum:net", "sum:vat"]);
  });
  test("what is missing is told; a receipt may lack a number and its VAT", () => {
    expect(problems({ number: "", net: null, vat: null, vat_lines: [] })).toEqual(["missing:number", "missing:net", "missing:vat"]);
    expect(problems({ number: "", net: null, vat: null, vat_lines: [] }, "receipt")).toEqual([]);
    expect(problems({ date: "2026-02-31" })).toEqual(["missing:date"]);
    expect(problems({ total: "about 1500" })).toEqual(["missing:total"]);
  });
  test("taxes beside the net and the VAT are counted apart", () => {
    const flight = TEXT.replace("1.500,40", "1.550,40") + "\nAutres taxes 50,00";
    expect(problems({ total: "1550.40", other: "50.00" }, "invoice", flight)).toEqual([]);
    expect(problems({ total: "1550.40" }, "invoice", flight)).toEqual(["sum:total"]);
  });
  test("a tax that is no VAT, and a date read the wrong way round", () => {
    expect(problems({ net: "1000.00", vat: "500.40", vat_lines: [] }, "invoice", TEXT + " 1000,00 500,40")).toEqual(["vat_too_high"]);
    const us = "Nord Info SRL 2026/0142 1.240,00 260,40 1.500,40 BE68 5390 0754 7034\nDate 03/01/26, 01/23/26";
    expect(problems({ date: "2026-01-03" }, "invoice", us)).toEqual(["date_order"]);
    expect(problems({ date: "2026-03-01" }, "invoice", us)).toEqual([]);
    expect(problems({ date: "2026-01-03" }, "invoice", us.replace(", 01/23/26", ""))).toEqual([]);
  });
  test("invoices of one file whose dates do not follow their numbers", () => {
    const of = (number: string, date: string) => I.parseFigures(JSON.stringify({ ...BILL, number, date }))![0]!;
    const text = "Nord Info SRL 1.240,00 260,40 1.500,40 201707 05/03/17 201706 28 April 2017 201705 02/04/17";
    expect(I.allProblems([of("201707", "2017-03-05"), of("201706", "2017-04-28")], text, "invoice").map((p) => p!.includes("date_order"))).toEqual([true, false]);
    expect(I.allProblems([of("201707", "2017-05-03"), of("201706", "2017-04-28")], text, "invoice").map((p) => p!.includes("date_order"))).toEqual([false, false]);
  });
  test("a PDF is set out as on its page", async () => {
    const { PDFDocument } = await import("pdf-lib");
    const { laidOut } = await import("../src/services/documents/extract");
    const pdf = await PDFDocument.create(), page = pdf.addPage([300, 300]), size = 10;
    // Written as some programs do: the labels, then the amounts out of order.
    [["Total HT", 20, 200], ["Total TVA", 20, 180], ["Autres taxes", 20, 160], ["566.00", 200, 200], ["329.95", 200, 160], ["0.00", 200, 180]]
      .forEach(([s, x, y]) => page.drawText(s as string, { x: x as number, y: y as number, size }));
    const at = path.join(mkdtempSync(path.join(tmpdir(), "maurice-laid-")), "a.pdf");
    fs.writeFileSync(at, await pdf.save());
    expect(await laidOut(at, "a.pdf")).toBe("Total HT  |  566.00\nTotal TVA  |  0.00\nAutres taxes  |  329.95");
  });
  test("an account number that is wrong or not on the document", () => {
    expect(problems({ iban: "BE68 5390 0754 7035" })).toEqual(["iban"]);
    expect(problems({ iban: "GB82 WEST 1234 5698 7654 32" })).toEqual(["iban"]);
  });
  test("amounts are recognised however they are written, and not inside another", () => {
    for (const t of ["1.240,00", "1,240.00", "1 240,00 €", "1240", "1240.00", "1'240.00", "1240,-", "1.240,0"]) expect([t, I.amountIn(`x ${t} y`, 124000)]).toEqual([t, true]);
    for (const t of ["11.240,00", "1.240,05", "12400", "31240"]) expect([t, I.amountIn(`x ${t} y`, 124000)]).toEqual([t, false]);
    expect(I.amountIn("total 88,2", 8820)).toBe(true);
    expect(I.amountIn("total 88,25", 8820)).toBe(false);
  });
});

describe("in the folders accounts are kept in", () => {
  test("nothing is drawn until the owner turns it on, and only below that folder", async () => {
    const box = lib.createFolder(ADA, null, "Compta")!.id, deep = lib.createFolder(ADA, box, "2026")!.id;
    const f = lib.saveFile(ADA, deep, "a.txt", b(TEXT))!;
    lib.saveFile(ADA, null, "ailleurs.txt", b(TEXT));
    expect(I.setAccounting(ADA, box, true)).toBe("reading_off");
    R.setReading(ADA, true); await passes();
    expect(drawn).toBe(0);
    expect(I.invoicesOf(ADA, box)).toEqual({ on: false, waiting: 0, invoices: [] });
    expect(I.setAccounting(BEN, box, true)).toBe("missing");
    expect(I.invoicesOf(BEN, box)).toBeNull();
    expect(I.setAccounting(ADA, box, true)).toBe("ok");
    await passes();
    expect(drawn).toBe(1);
    expect(I.invoicesOf(ADA, box)).toMatchObject({ on: true, waiting: 0, invoices: [{ file_id: f.id, name: "a.txt", kind: "invoice", total: 150040, vat: 26040, problems: [] }] });
    // Off: forgotten.
    I.setAccounting(ADA, box, false);
    expect(db.query(`SELECT count(*) AS n FROM file_invoices`).get()).toEqual({ n: 0 });
  });

  test("other documents are left alone", async () => {
    kind = "payslip";
    const box = lib.createFolder(ADA, null, "Compta")!.id;
    lib.saveFile(ADA, box, "a.txt", b(TEXT));
    R.setReading(ADA, true); I.setAccounting(ADA, box, true); await passes();
    expect(drawn).toBe(0);
  });

  test("drawn again when the content changes; forgotten when moved out, closed, or reading is turned off", async () => {
    const box = lib.createFolder(ADA, null, "Compta")!.id, out = lib.createFolder(ADA, null, "Autre")!.id;
    const f = lib.saveFile(ADA, box, "a.txt", b(TEXT))!;
    const kept = () => (db.query(`SELECT count(*) AS n FROM file_invoices`).get() as { n: number }).n;
    R.setReading(ADA, true); I.setAccounting(ADA, box, true); await passes();
    lib.replaceContent(ADA, f.id, b(TEXT + "\nduplicata"));
    expect(I.invoicesOf(ADA, box)!.invoices).toEqual([]);
    await passes();
    expect([drawn, I.invoicesOf(ADA, box)!.invoices.length]).toEqual([2, 1]);
    lib.updateFile(ADA, f.id, { folder_id: out }); await passes();
    expect(kept()).toBe(0);
    lib.updateFile(ADA, f.id, { folder_id: box }); await passes();
    expect(kept()).toBe(1);
    lib.setPrivate(ADA, box, true); R.forgetClosed(ADA);
    expect(kept()).toBe(0);
    lib.setPrivate(ADA, box, false); await passes();
    expect(kept()).toBe(1);
    R.setReading(ADA, false);
    expect(kept()).toBe(0);
  });

  test("a file that holds several invoices gives them all, each with its own problems", async () => {
    const box = lib.createFolder(ADA, null, "Compta")!.id;
    lib.saveFile(ADA, box, "a.txt", b(TEXT));
    bill = { invoices: [BILL, { ...BILL, number: "2026/0143", total: "99.00" }] };
    R.setReading(ADA, true); I.setAccounting(ADA, box, true); await passes();
    expect(I.invoicesOf(ADA, box)!.invoices.map((i) => [i.number, i.place, i.among, i.problems])).toEqual([
      ["2026/0142", 1, 2, []], ["2026/0143", 2, 2, ["sum:total", "not_in_text:total", "not_in_text:number"]]]);
  });

  test("a supplier that is suddenly paid on another account", async () => {
    const box = lib.createFolder(ADA, null, "Compta")!.id;
    lib.saveFile(ADA, box, "a.txt", b(TEXT));
    bill = { invoices: [1, 2, 3, 4].map((n) => ({ ...BILL, number: `N${n}`, iban: n === 4 ? "GB82 WEST 1234 5698 7654 32" : BILL.iban })) };
    R.setReading(ADA, true); I.setAccounting(ADA, box, true); await passes();
    expect(I.invoicesOf(ADA, box)!.invoices.map((i) => i.problems.includes("other_account"))).toEqual([false, false, false, true]);
  });

  test("the same invoice twice is told, and an answer that is no figures is not made up", async () => {
    const box = lib.createFolder(ADA, null, "Compta")!.id;
    lib.saveFile(ADA, box, "a.txt", b(TEXT)); lib.saveFile(ADA, box, "b.txt", b(TEXT + " "));
    R.setReading(ADA, true); I.setAccounting(ADA, box, true); await passes();
    expect(I.invoicesOf(ADA, box)!.invoices.map((i) => i.problems)).toEqual([["duplicate"], ["duplicate"]]);
    bill = { invoices: [] };
    lib.saveFile(ADA, lib.createFolder(ADA, box, "Ter")!.id, "d.txt", b(TEXT + "  ")); await passes();
    expect(I.invoicesOf(ADA, box)!.invoices.filter((i) => i.problems.includes("no_figures"))).toHaveLength(1);
    bill = () => "sorry";
    const other = lib.createFolder(ADA, box, "Bis")!.id;
    lib.saveFile(ADA, other, "c.txt", b(TEXT)); await passes();
    expect(I.invoicesOf(ADA, other)!.invoices).toMatchObject([{ name: "c.txt", problems: ["unread"] }]);
    expect(I.invoicesOf(ADA, other)!.invoices[0]!.total).toBeUndefined();
  });

  test("what another member added waits for their own yes to the provider", async () => {
    const box = lib.createFolder(ADA, null, "Compta")!.id;
    lib.shareItem(ADA, box, BEN);
    lib.saveFile(BEN, box, "a.txt", b(TEXT));
    R.setReading(ADA, true); await passes();
    setConsent(BEN, "declined", []);
    I.setAccounting(ADA, box, true); await passes();
    expect(drawn).toBe(0);
    setConsent(BEN, "accepted", [PROVIDER]); await passes();
    expect(drawn).toBe(1);
  });
});
