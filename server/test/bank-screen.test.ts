// The movements of the statements in a project's folder, each with the
// document it answers to. Every name and figure here is invented.
import { afterAll, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

process.env.MAURICE_DATA_DIR ||= fs.mkdtempSync(path.join(tmpdir(), "maurice-bank-"));
const db = (await import("../src/db")).default;
const lib = await import("../src/services/files");
const disk = await import("../src/services/libraryDisk");
const P = await import("../src/services/projects");
const G = await import("../src/services/projectFiles");
const { bankOf } = await import("../src/services/bankScreen");
const { parseStatement, cents } = await import("../src/services/documents/statements");
const { readUbl, pdfInside } = await import("../src/services/documents/ubl");
const projects = (await import("../src/routes/projects")).default;
const library = (await import("../src/routes/files")).default;
const { requireAuth } = await import("../src/middleware/auth");
const { Hono } = await import("hono");
const files = new Hono().use("*", requireAuth).route("/", library) as unknown as typeof library;
const { createSession } = await import("../src/services/auth");

const ADA = "bk-ada", BEN = "bk-ben";
const wipe = () => { for (const id of [ADA, BEN]) { const l = disk.libraryOf(id); if (l) fs.rmSync(l.root, { recursive: true, force: true }); disk.forgetRoot(id); db.run(`DELETE FROM users WHERE id = ?`, [id]); } };
afterAll(wipe);

const HEAD = "Nº de séquence;Date d'exécution;Date valeur;Montant;Devise du compte;Numéro de compte;Type de transaction;Contrepartie;Nom de la contrepartie;Communication;Détails;Statut;Motif du refus";
let seq = 0;
const line = (date: string, amount: string, party: string, note = "", o: { iban?: string; type?: string; details?: string; status?: string } = {}) =>
  [`2026-${String(++seq).padStart(5, "0")}`, date, date, amount, "EUR", "BE00", o.type ?? "Virement en euros", o.iban ?? "", party, note, o.details ?? "", o.status ?? "Accepté", ""].join(";");
const ubl = (o: { n: string; date: string; from: string; total: string; ref?: string; credit?: boolean; pdf?: boolean }) =>
  `<?xml version="1.0"?><${o.credit ? "CreditNote" : "Invoice"} xmlns:cbc="x" xmlns:cac="y"><cbc:ID>${o.n}</cbc:ID><cbc:IssueDate>${o.date}</cbc:IssueDate><cbc:DocumentCurrencyCode>EUR</cbc:DocumentCurrencyCode>`
  + (o.pdf ? `<cac:AdditionalDocumentReference><cbc:ID>x</cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="application/pdf">${Buffer.from("%PDF-1.4 seen").toString("base64")}</cbc:EmbeddedDocumentBinaryObject></cac:Attachment></cac:AdditionalDocumentReference>` : "")
  + `<cac:AccountingSupplierParty><cac:Party><cac:PartyName><cbc:Name>${o.from}</cbc:Name></cac:PartyName></cac:Party></cac:AccountingSupplierParty><cac:AccountingCustomerParty><cac:Party><cac:PartyName><cbc:Name>Quillfeather Studio</cbc:Name></cac:PartyName></cac:Party></cac:AccountingCustomerParty>`
  + `<cac:PaymentMeans><cbc:PaymentID>${o.ref ?? ""}</cbc:PaymentID></cac:PaymentMeans><cac:LegalMonetaryTotal><cbc:TaxInclusiveAmount currencyID="EUR">${o.total}</cbc:TaxInclusiveAmount><cbc:PayableAmount currencyID="EUR">${o.total}</cbc:PayableAmount></cac:LegalMonetaryTotal></${o.credit ? "CreditNote" : "Invoice"}>`;
const CARD = `Référence client 777
Période de transactions Du 20/12/2025 au 19/01/2026
TOTAL -61,00 €
Vue détaillée
28/12 29/12 BRIGHTLAMP.IO OSLO NO -21,00 USD
1 EUR = 1,05 USD
-20,00 €
10/01 11/01 WOBBLE TOYS GENT BE -41,00 €
Sous-total QUILLFEATHER ADA -61,00 €`;

let project = "", folder = "";
const names = new Map<string, string>();
beforeAll(() => {
  wipe();
  for (const id of [ADA, BEN]) db.run(`INSERT INTO users (id, username, display_name, role) VALUES (?, ?, ?, 'standard')`, [id, id, id]);
  db.run(`INSERT INTO user_preferences (user_id, locale) VALUES (?, 'fr')`, [ADA]);
  project = (P.createProject(ADA, { name: "Accounts" }) as { id: string }).id;
  G.setProjectFolder(ADA, project, "new");
  folder = P.getProject(project, ADA)!.folder!.id;
});
const put = (name: string, text: string, kind: string, date: string | null = null, parties = "") => {
  const f = lib.saveFile(ADA, folder, name, Buffer.from(text))!;
  db.run(`INSERT INTO file_readings (file_id, version, status, reader, type, title, kind, date, parties, text, read_at) VALUES (?, ?, 'read', 3, ?, ?, ?, ?, ?, ?, datetime('now'))`, [f.id, f.version, kind, name, kind, date, parties, text]);
  names.set(f.id, name);
  return f.id;
};
const ask = async (r: typeof projects, url: string, who = ADA) => r.request(url, { headers: { Authorization: `Bearer ${createSession(who).token}` } });

test("figures, statements and electronic invoices are read as they are written", () => {
  expect([cents("-1.880,36"), cents("1,234.50"), cents("12"), cents("-0,5"), cents("abc")]).toEqual([-188036, 123450, 1200, -50, null]);
  const c = parseStatement(CARD)!;
  expect(c).toMatchObject({ kind: "card", total: -6100, holder: "QUILLFEATHER ADA", adds_up: true });
  expect(c.lines.map((l) => [l.date, l.amount, l.foreign])).toEqual([["2025-12-28", -2000, { amount: 2100, currency: "USD" }], ["2026-01-10", -4100, null]]);
  expect(parseStatement(CARD.replace("-41,00 €\nSous", "-40,00 €\nSous"))!.adds_up).toBe(false);
  expect(parseStatement("A letter from the bank")).toBeNull();
  const xml = ubl({ n: "N1", date: "2026-01-02", from: "Plume &amp; Co", total: "10.50", pdf: true });
  expect(readUbl(xml)).toMatchObject({ credit: false, number: "N1", supplier: "Plume & Co", customer: "Quillfeather Studio", total: 1050 });
  expect(pdfInside(xml)!.toString()).toBe("%PDF-1.4 seen");
  expect(pdfInside(ubl({ n: "N1", date: "2026-01-02", from: "P", total: "1.00" }))).toBeNull();
});

test("no statement, no screen", async () => {
  put("a note.txt", "nothing", "invoice");
  expect(((await (await ask(projects, `/${project}`)).json()) as any).screens).toEqual([]);
  expect((await ask(projects, `/${project}/screens/bank`)).status).toBe(404);
});

test("each movement finds its document, or says what is missing", () => {
  const rows = [
    line("05/02/2026", "-120,00", "Plumbline Water", "+++111/2222/33333+++"),
    line("06/02/2026", "-50,00", "Hexagon Net", "+++444/5555/66666+++"),
    line("07/02/2026", "-30,00", "Marigold Books", "thanks"),
    line("08/02/2026", "-30,00", "Marigold Books", "again"),
    line("09/02/2026", "-75,00", "Someone Unnamed"),
    line("10/02/2026", "-90,00", "Plumbline Water", "+++777/8888/99999+++"),
    line("11/02/2026", "-9,99", "PayPal Europe", "10/PAYPAL"),
    line("12/02/2026", "-500,00", "QUILLFEATHER ADA"),
    line("25/01/2026", "-61,00", "", "", { type: "Paiement par carte de crédit" }),
    line("26/02/2026", "-15,00", "", "", { type: "Paiement par carte de crédit" }),
    line("13/02/2026", "-200,00", "", "", { type: "Remboursement crédit" }),
    line("14/02/2026", "-1,00", "Refused", "", { status: "Refusé" }),
  ];
  put("january.csv", [HEAD, ...rows].join("\n"), "bank_statement");
  put("again.csv", [HEAD, ...rows.slice(0, 3)].join("\n"), "bank_statement");
  put("card.pdf.txt", CARD, "bank_statement");
  put("paypal.csv", `"Date","Time","TimeZone","Name","Type","Status","Currency","Total","Transaction ID","Item Title"\n"09/02/2026","1","x","Tinfoil Hats","Payment","Completed","EUR","-9,99","T1","hat"`, "bank_statement");
  put("water.xml", ubl({ n: "W1", date: "2026-01-20", from: "Plumbline Water", total: "120.00", ref: "111222233333", pdf: true }), "invoice", "2026-01-20");
  put("net.xml", ubl({ n: "H1", date: "2026-01-20", from: "Hexagon Net", total: "60.00", ref: "444555566666" }), "invoice", "2026-01-20");
  put("net-credit.xml", ubl({ n: "H2", date: "2026-01-25", from: "Hexagon Net", total: "10.00", credit: true }), "credit_note", "2026-01-25");
  put("books.txt", "Invoice number MB-0001\nMarigold Books\nTotal due 30,00 €", "invoice", "2026-02-06", "Marigold Books");
  put("books receipt.txt", "Receipt for invoice number MB-0001\nMarigold Books\nTotal due 30,00 €", "receipt", "2026-02-07", "Marigold Books");
  put("alone.txt", "Invoice number ZZ-0001\nZephyr\nTotal due 75,00 €", "invoice", "2026-02-08", "Zephyr");
  put("water2.xml", ubl({ n: "W2", date: "2026-02-01", from: "Plumbline Water", total: "95.00", ref: "777888899999" }), "invoice", "2026-02-01");
  put("lamp.txt", "Invoice number BL-0009\nBrightlamp\nTotal due $21.00", "invoice", "2025-12-28", "Brightlamp");
  put("unpaid.xml", ubl({ n: "U1", date: "2026-02-10", from: "Late Bloomers", total: "44.00" }), "invoice", "2026-02-10");

  const b = bankOf(ADA, folder)!;
  const got = Object.fromEntries(b.rows.map((r) => [`${r.date} ${r.party || r.why} ${r.amount}`, [r.state, r.why, r.papers.map((p) => names.get(p.id)).sort().join("+")]]));
  expect(got).toEqual({
    "2026-02-05 Plumbline Water -12000": ["matched", "reference", "water.xml"],
    "2026-02-06 Hexagon Net -5000": ["matched", "credited", "net-credit.xml+net.xml"],
    "2026-02-07 Marigold Books -3000": ["matched", "party", expect.stringMatching(/^books/)],
    // The receipt is the same purchase: the second payment has nothing.
    "2026-02-08 Marigold Books -3000": ["missing", "", ""],
    "2026-02-09 Someone Unnamed -7500": ["proposed", "amount_only", "alone.txt"],
    "2026-02-10 Plumbline Water -9000": ["proposed", "gap", "water2.xml"],
    "2026-02-11 Tinfoil Hats -999": ["missing", "", ""],
    "2026-02-12 QUILLFEATHER ADA -50000": ["none", "own", ""],
    "2026-01-25 Paiement par carte de crédit -6100": ["none", "card", ""],
    "2026-02-26 Paiement par carte de crédit -1500": ["missing", "no_statement", ""],
    "2026-02-13 Remboursement crédit -20000": ["none", "loan", ""],
    "2025-12-28 BRIGHTLAMP.IO OSLO NO -2000": ["matched", "party", "lamp.txt"],
    "2026-01-10 WOBBLE TOYS GENT BE -4100": ["missing", "", ""],
  });
  expect(b.rows.find((r) => r.party === "Tinfoil Hats")!.paypal).toBe(true);
  expect(b.rows.find((r) => r.why === "gap")!.gap).toBe(-500);
  expect(b.unpaid.map((u) => names.get(u.id))).toEqual(["unpaid.xml"]);
});

test("the page is the owner's, holds no way out, and a name cannot run in it", async () => {
  put("odd.csv", [HEAD, line("20/02/2026", "-3,00", "</script><script>alert(1)</script>")].join("\n"), "bank_statement");
  const p = (await (await ask(projects, `/${project}`)).json()) as any;
  expect(p.screens).toEqual([{ id: "bank", title: "Mouvements bancaires" }]);
  const r = await ask(projects, `/${project}/screens/bank?bg=101010&ink=red;}x`), html = await r.text();
  expect(r.status).toBe(200);
  expect(r.headers.get("content-security-policy")).toStartWith("default-src 'none'");
  expect(html).toContain("--bg:#101010;--ink:#262320");
  expect(html).not.toContain("<script>alert");
  expect(html).not.toMatch(/https?:\/\//);
  expect((await ask(projects, `/${project}/screens/other`)).status).toBe(404);
  expect((await ask(projects, `/${project}/screens/bank`, BEN)).status).toBe(404);
});

test("an electronic invoice is shown by the PDF it holds", async () => {
  const id = (name: string) => [...names].find(([, n]) => n === name)![0];
  const pdf = await ask(files, `/${id("water.xml")}/raw?as=pdf&download=1`);
  expect(pdf.headers.get("content-type")).toBe("application/pdf");
  expect(pdf.headers.get("content-disposition")).toContain('filename="water.pdf"');
  expect(await pdf.text()).toBe("%PDF-1.4 seen");
  // Without one, the file itself.
  expect(await (await ask(files, `/${id("net.xml")}/raw?as=pdf`)).text()).toContain("<Invoice");
  expect((await ask(files, `/${id("water.xml")}/raw?as=pdf`, BEN)).status).toBe(404);
});
