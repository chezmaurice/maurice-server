/** An electronic invoice (UBL, what Peppol carries): its figures as its issuer
 *  wrote them, and the PDF it may hold for people to look at. */
import { cents } from "./statements";

export interface Ubl {
  credit: boolean; number: string; date: string; due: string | null;
  supplier: string; customer: string; total: number; payable: number; currency: string;
  iban: string; reference: string;
  /** The invoice a credit note is about. */
  about: string;
}

const plain = (s: string) => s.replace(/<[^>]*>/g, "").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const tag = (xml: string, name: string): string => new RegExp(`<(?:[\\w-]+:)?${name}\\b[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`).exec(xml)?.[1] ?? "";
const EMBEDDED = /<(?:[\w-]+:)?EmbeddedDocumentBinaryObject\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?EmbeddedDocumentBinaryObject>/g;

export function readUbl(xml: string): Ubl | null {
  const x = xml.replace(EMBEDDED, ""), root = /<(?:[\w-]+:)?(Invoice|CreditNote)[\s>]/.exec(x);
  if (!root) return null;
  const name = (party: string) => plain(tag(tag(party, "PartyName"), "Name") || tag(tag(party, "PartyLegalEntity"), "RegistrationName"));
  const totals = tag(x, "LegalMonetaryTotal"), means = tag(x, "PaymentMeans");
  const payable = cents(plain(tag(totals, "PayableAmount"))), total = cents(plain(tag(totals, "TaxInclusiveAmount"))) ?? payable;
  const date = plain(tag(x, "IssueDate")).slice(0, 10);
  // The document's own number comes before any other ID it holds.
  const number = plain(tag(x.slice(root.index), "ID"));
  if (total === null || !/^\d{4}-\d\d-\d\d$/.test(date) || !number) return null;
  return {
    credit: root[1] === "CreditNote", number, date, due: plain(tag(x, "DueDate") || tag(means, "PaymentDueDate")).slice(0, 10) || null,
    supplier: name(tag(x, "AccountingSupplierParty")), customer: name(tag(x, "AccountingCustomerParty")),
    total, payable: payable ?? total, currency: plain(tag(x, "DocumentCurrencyCode")) || "EUR",
    iban: plain(tag(tag(means, "PayeeFinancialAccount"), "ID")).replace(/\s/g, "").toUpperCase(), reference: plain(tag(means, "PaymentID")),
    about: plain(tag(tag(x, "InvoiceDocumentReference"), "ID")),
  };
}

/** The PDF inside, or null. */
export function pdfInside(xml: string): Buffer | null {
  for (const m of xml.matchAll(EMBEDDED)) {
    const b = Buffer.from(m[2]!.replace(/\s/g, ""), "base64");
    if (b.subarray(0, 5).toString("latin1") === "%PDF-") return b;
  }
  return null;
}
